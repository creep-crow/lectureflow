type KeySlot = { key: string; active: boolean; uses: number; cooldown: number };
type Lease = {
  slot: KeySlot;
  release: (failed: boolean, cooldownOverrideMs?: number) => void;
};
type Waiting = {
  exclude: Set<string>;
  resolve: (lease: Lease) => void;
  reject: (error: Error) => void;
};

export type TranslationKeyPoolOptions = {
  backoffBaseMs?: number;
  backoffMaxMs?: number;
  retryAfterMaxMs?: number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  now?: () => number;
};

function parseRetryAfterMs(error: unknown, now: number): number | undefined {
  if (!error || typeof error !== "object") return undefined;
  const record = error as {
    retryAfterMs?: unknown;
    retryAfter?: unknown;
    headers?: Headers | Record<string, string | undefined>;
  };
  if (
    typeof record.retryAfterMs === "number" &&
    Number.isFinite(record.retryAfterMs) &&
    record.retryAfterMs >= 0
  )
    return record.retryAfterMs;
  let raw: unknown = record.retryAfter;
  if (raw === undefined && record.headers) {
    if (typeof (record.headers as Headers).get === "function") {
      raw = (record.headers as Headers).get("retry-after") ?? undefined;
    } else {
      for (const [k, v] of Object.entries(record.headers)) {
        if (k.toLowerCase() === "retry-after") {
          raw = v;
          break;
        }
      }
    }
  }
  if (typeof raw === "number" && Number.isFinite(raw) && raw >= 0)
    return Math.round(raw * 1000);
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    if (/^\d+(\.\d+)?$/.test(trimmed))
      return Math.round(Number(trimmed) * 1000);
    const parsed = Date.parse(trimmed);
    if (Number.isFinite(parsed)) return Math.max(0, parsed - now);
  }
  return undefined;
}

/** Browser-local pool: one in-flight request per key, bounded parallelism, least-used idle key. */
export class TranslationKeyPool {
  private slots: KeySlot[];
  private waiting: Waiting[] = [];
  private active = 0;
  private cursor = 0;
  private readonly backoffBaseMs: number;
  private readonly backoffMaxMs: number;
  private readonly retryAfterMaxMs: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly random: () => number;
  private readonly now: () => number;
  readonly concurrency: number;
  constructor(
    keys: string[],
    concurrency: number,
    private cooldownMs = 30000,
    options: TranslationKeyPoolOptions = {},
  ) {
    const unique = [...new Set(keys.map((k) => k.trim()).filter(Boolean))];
    this.slots = (unique.length ? unique : [""]).map((key) => ({
      key,
      active: false,
      uses: 0,
      cooldown: 0,
    }));
    this.concurrency = Math.min(
      this.slots.length,
      Math.max(1, Math.min(6, Math.floor(concurrency) || 1)),
    );
    this.backoffBaseMs = Math.max(0, options.backoffBaseMs ?? 150);
    this.backoffMaxMs = Math.max(
      this.backoffBaseMs,
      options.backoffMaxMs ?? 1_500,
    );
    this.retryAfterMaxMs = Math.max(
      this.backoffMaxMs,
      options.retryAfterMaxMs ?? 10_000,
    );
    this.sleep =
      options.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.random = options.random ?? (() => Math.random());
    this.now = options.now ?? (() => Date.now());
  }
  private hasCandidate(exclude: Set<string>): boolean {
    const currentTime = this.now();
    return this.slots.some(
      (s) => !exclude.has(s.key) && (s.active || s.cooldown <= currentTime),
    );
  }
  private drain() {
    for (let i = 0; i < this.waiting.length;) {
      const waiter = this.waiting[i];
      const currentTime = this.now();
      const candidates = this.slots.filter((s) => !waiter.exclude.has(s.key));
      if (
        !candidates.length ||
        candidates.every((s) => !s.active && s.cooldown > currentTime)
      ) {
        this.waiting.splice(i, 1);
        waiter.reject(
          new Error("可用翻译密钥暂时不足，请稍后重试或检查密钥额度。"),
        );
        continue;
      }
      const idle = candidates.filter(
        (s) => !s.active && s.cooldown <= currentTime,
      );
      if (this.active >= this.concurrency || !idle.length) {
        i++;
        continue;
      }
      idle.sort(
        (a, b) =>
          a.uses - b.uses ||
          ((this.slots.indexOf(a) - this.cursor + this.slots.length) %
            this.slots.length) -
            ((this.slots.indexOf(b) - this.cursor + this.slots.length) %
              this.slots.length),
      );
      const slot = idle[0];
      slot.active = true;
      slot.uses++;
      this.active++;
      this.cursor = (this.slots.indexOf(slot) + 1) % this.slots.length;
      this.waiting.splice(i, 1);
      waiter.resolve({
        slot,
        release: (failed, cooldownOverrideMs) => {
          slot.active = false;
          this.active--;
          if (failed) {
            const duration = Math.max(this.cooldownMs, cooldownOverrideMs ?? 0);
            slot.cooldown = this.now() + duration;
          }
          this.drain();
        },
      });
    }
  }
  private acquire(exclude: Set<string>) {
    return new Promise<Lease>((resolve, reject) => {
      this.waiting.push({ exclude, resolve, reject });
      this.drain();
    });
  }
  async run<T>(operation: (key: string) => Promise<T>): Promise<T> {
    const tried = new Set<string>();
    const maxAttempts = Math.min(3, this.slots.length);
    let last: unknown;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      let lease: Lease;
      try {
        lease = await this.acquire(tried);
      } catch (e) {
        throw last || e;
      }
      tried.add(lease.slot.key);
      try {
        const result = await operation(lease.slot.key);
        lease.release(false);
        return result;
      } catch (e) {
        const status = (e as { status?: number })?.status;
        const retryable =
          status === 0 ||
          status === 429 ||
          (typeof status === "number" && status >= 500);
        const retryAfterMs =
          status === 429 ? parseRetryAfterMs(e, this.now()) : undefined;
        lease.release(retryable, retryAfterMs);
        if (!retryable) throw e;
        last = e;
        if (attempt + 1 < maxAttempts && this.hasCandidate(tried)) {
          const base = Math.min(
            this.backoffMaxMs,
            this.backoffBaseMs * 2 ** attempt,
          );
          const jittered = Math.round(base * (0.5 + 0.5 * this.random()));
          const delay =
            retryAfterMs !== undefined
              ? Math.max(jittered, Math.min(this.retryAfterMaxMs, retryAfterMs))
              : jittered;
          if (delay > 0) await this.sleep(delay);
        }
      }
    }
    throw last;
  }
}
