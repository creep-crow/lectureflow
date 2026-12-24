import { parseRetryAfterMs } from "./retry-after";

export { parseRetryAfterMs };

type KeySlot = {
  key: string;
  active: boolean;
  uses: number;
  cooldown: number;
  failures: number;
};
type ReleaseOutcome = "success" | "retryable" | "fatal";
type Lease = {
  slot: KeySlot;
  release: (outcome: ReleaseOutcome, cooldownOverrideMs?: number) => void;
};
type Waiting = {
  exclude: Set<string>;
  deadline: number;
  resolve: (lease: Lease) => void;
  reject: (error: Error) => void;
};

export class TranslationKeyPoolError extends Error {
  readonly status: number;
  readonly retryable: boolean;
  readonly retryAt?: number;
  readonly retryAfterMs?: number;
  readonly disposed?: boolean;
  constructor(
    message: string,
    meta: {
      status?: number;
      retryable: boolean;
      retryAt?: number;
      retryAfterMs?: number;
      disposed?: boolean;
    },
  ) {
    super(message);
    this.name = "TranslationKeyPoolError";
    this.status = meta.status ?? 429;
    this.retryable = meta.retryable;
    this.retryAt = meta.retryAt;
    this.retryAfterMs = meta.retryAfterMs;
    this.disposed = meta.disposed;
  }
}

export type TranslationKeyPoolOptions = {
  initialCooldownMs?: number;
  maxCooldownMs?: number;
  maxWaitMs?: number;
  maxAttempts?: number;
  backoffBaseMs?: number;
  backoffMaxMs?: number;
  retryAfterMaxMs?: number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  now?: () => number;
};

const COOLDOWN_ERROR_MESSAGE =
  "可用翻译密钥暂时不足，请稍后重试或检查密钥额度。";
/** Browser-local pool: one in-flight request per key, bounded parallelism, least-used idle key. */
export class TranslationKeyPool {
  private slots: KeySlot[];
  private waiting: Waiting[] = [];
  private active = 0;
  private cursor = 0;
  private wakeTimer?: ReturnType<typeof setTimeout>;
  private wakeAt = 0;
  private disposed = false;
  private readonly initialCooldownMs: number;
  private readonly maxCooldownMs: number;
  private readonly maxWaitMs: number;
  private readonly maxAttempts: number;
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
    cooldownMs = 30000,
    options: TranslationKeyPoolOptions = {},
  ) {
    const unique = [...new Set(keys.map((k) => k.trim()).filter(Boolean))];
    this.slots = (unique.length ? unique : [""]).map((key) => ({
      key,
      active: false,
      uses: 0,
      cooldown: 0,
      failures: 0,
    }));
    this.concurrency = Math.min(
      this.slots.length,
      Math.max(1, Math.min(6, Math.floor(concurrency) || 1)),
    );
    this.maxCooldownMs = Math.max(0, options.maxCooldownMs ?? cooldownMs);
    this.initialCooldownMs = Math.min(
      this.maxCooldownMs,
      Math.max(
        0,
        options.initialCooldownMs ?? Math.min(2_000, this.maxCooldownMs),
      ),
    );
    this.maxWaitMs = Math.max(0, options.maxWaitMs ?? 6_000);
    this.maxAttempts = Math.max(1, Math.floor(options.maxAttempts ?? 3));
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
  private clearWakeTimer() {
    if (this.wakeTimer !== undefined) {
      clearTimeout(this.wakeTimer);
      this.wakeTimer = undefined;
      this.wakeAt = 0;
    }
  }
  private scheduleWake(targetAt: number) {
    if (this.disposed) {
      this.clearWakeTimer();
      return;
    }
    if (this.wakeTimer !== undefined && this.wakeAt <= targetAt) return;
    this.clearWakeTimer();
    const delay = Math.max(0, targetAt - this.now());
    this.wakeAt = targetAt;
    this.wakeTimer = setTimeout(() => {
      this.wakeTimer = undefined;
      this.wakeAt = 0;
      this.drain();
    }, delay);
  }
  private hasIdleCandidate(exclude: Set<string>): boolean {
    const currentTime = this.now();
    return this.slots.some(
      (s) => !exclude.has(s.key) && !s.active && s.cooldown <= currentTime,
    );
  }
  private earliestCooldownFor(exclude?: Set<string>): number | undefined {
    let earliest = Infinity;
    for (const slot of this.slots) {
      if (exclude?.has(slot.key)) continue;
      if (slot.cooldown > 0 && slot.cooldown < earliest) {
        earliest = slot.cooldown;
      }
    }
    return earliest < Infinity ? earliest : undefined;
  }
  nextAvailableAt(): number {
    const currentTime = this.now();
    if (this.slots.some((s) => s.active || s.cooldown <= currentTime)) {
      return 0;
    }
    return this.earliestCooldownFor() ?? 0;
  }
  private drain() {
    let nextWakeAt = Infinity;
    for (let i = 0; i < this.waiting.length;) {
      const waiter = this.waiting[i];
      const currentTime = this.now();
      if (this.disposed) {
        this.waiting.splice(i, 1);
        const retryAt = this.earliestCooldownFor(waiter.exclude) ?? currentTime;
        waiter.reject(
          new TranslationKeyPoolError(COOLDOWN_ERROR_MESSAGE, {
            status: 429,
            retryable: true,
            retryAt,
            retryAfterMs: Math.max(0, retryAt - currentTime),
            disposed: true,
          }),
        );
        continue;
      }
      const candidates = this.slots.filter((s) => !waiter.exclude.has(s.key));
      if (!candidates.length) {
        this.waiting.splice(i, 1);
        const retryAt = this.earliestCooldownFor() ?? currentTime;
        waiter.reject(
          new TranslationKeyPoolError(COOLDOWN_ERROR_MESSAGE, {
            status: 429,
            retryable: true,
            retryAt,
            retryAfterMs: Math.max(0, retryAt - currentTime),
          }),
        );
        continue;
      }
      if (candidates.every((s) => !s.active && s.cooldown > currentTime)) {
        const earliestCooldown = Math.min(...candidates.map((s) => s.cooldown));
        if (
          earliestCooldown > waiter.deadline ||
          currentTime >= waiter.deadline
        ) {
          this.waiting.splice(i, 1);
          waiter.reject(
            new TranslationKeyPoolError(COOLDOWN_ERROR_MESSAGE, {
              status: 429,
              retryable: true,
              retryAt: earliestCooldown,
              retryAfterMs: Math.max(0, earliestCooldown - currentTime),
            }),
          );
          continue;
        }
        if (earliestCooldown < nextWakeAt) {
          nextWakeAt = earliestCooldown;
        }
        i++;
        continue;
      }
      const idle = candidates.filter(
        (s) => !s.active && s.cooldown <= currentTime,
      );
      if (this.active >= this.concurrency) {
        i++;
        continue;
      }
      if (!idle.length) {
        const cooling = candidates.filter(
          (s) => !s.active && s.cooldown > currentTime,
        );
        if (cooling.length > 0) {
          const soonest = Math.min(...cooling.map((s) => s.cooldown));
          if (currentTime >= waiter.deadline) {
            this.waiting.splice(i, 1);
            waiter.reject(
              new TranslationKeyPoolError(COOLDOWN_ERROR_MESSAGE, {
                status: 429,
                retryable: true,
                retryAt: soonest,
                retryAfterMs: Math.max(0, soonest - currentTime),
              }),
            );
            continue;
          }
          nextWakeAt = Math.min(nextWakeAt, Math.min(soonest, waiter.deadline));
        }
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
        release: (outcome, cooldownOverrideMs) => {
          slot.active = false;
          this.active--;
          if (outcome === "success") {
            slot.failures = 0;
            slot.cooldown = 0;
          } else if (outcome === "retryable") {
            slot.failures++;
            const duration =
              cooldownOverrideMs !== undefined
                ? Math.min(this.maxCooldownMs, Math.max(0, cooldownOverrideMs))
                : Math.min(
                    this.maxCooldownMs,
                    this.initialCooldownMs * 2 ** (slot.failures - 1),
                  );
            slot.cooldown = duration > 0 ? this.now() + duration : 0;
          }
          this.drain();
        },
      });
    }
    if (nextWakeAt < Infinity) {
      this.scheduleWake(nextWakeAt);
    } else {
      this.clearWakeTimer();
    }
  }
  private acquire(exclude: Set<string>, deadline: number) {
    if (this.disposed) {
      const currentTime = this.now();
      const retryAt = this.earliestCooldownFor(exclude) ?? currentTime;
      return Promise.reject(
        new TranslationKeyPoolError(COOLDOWN_ERROR_MESSAGE, {
          status: 429,
          retryable: true,
          retryAt,
          retryAfterMs: Math.max(0, retryAt - currentTime),
          disposed: true,
        }),
      );
    }
    return new Promise<Lease>((resolve, reject) => {
      this.waiting.push({ exclude, deadline, resolve, reject });
      this.drain();
    });
  }
  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.clearWakeTimer();
    this.drain();
  }
  async run<T>(operation: (key: string) => Promise<T>): Promise<T> {
    const tried = new Set<string>();
    const requestDeadline = this.now() + this.maxWaitMs;
    let last: unknown;
    for (let attempt = 0; attempt < this.maxAttempts; attempt++) {
      if (attempt > 0 && (this.disposed || this.now() > requestDeadline)) {
        break;
      }
      const exclude = tried.size < this.slots.length ? tried : new Set<string>();
      let lease: Lease;
      try {
        lease = await this.acquire(exclude, requestDeadline);
      } catch (e) {
        if (
          last &&
          typeof last === "object" &&
          e instanceof TranslationKeyPoolError &&
          e.retryAt !== undefined
        ) {
          Object.assign(last, {
            retryAt: e.retryAt,
            retryAfterMs: e.retryAfterMs,
            retryable: true,
          });
        }
        throw last || e;
      }
      tried.add(lease.slot.key);
      try {
        const result = await operation(lease.slot.key);
        lease.release("success");
        return result;
      } catch (e) {
        const status = (e as { status?: number })?.status;
        const retryable =
          status === 0 ||
          status === 429 ||
          (typeof status === "number" && status >= 500);
        const retryAfterMs =
          retryable ? parseRetryAfterMs(e, this.now()) : undefined;
        lease.release(retryable ? "retryable" : "fatal", retryAfterMs);
        if (!retryable) throw e;
        last = e;
        if (attempt + 1 < this.maxAttempts) {
          const nextExclude =
            tried.size < this.slots.length ? tried : new Set<string>();
          if (this.hasIdleCandidate(nextExclude)) {
            const base = Math.min(
              this.backoffMaxMs,
              this.backoffBaseMs * 2 ** attempt,
            );
            const jittered = Math.round(base * (0.5 + 0.5 * this.random()));
            const delay =
              retryAfterMs !== undefined
                ? Math.max(
                    jittered,
                    Math.min(this.retryAfterMaxMs, retryAfterMs),
                  )
                : jittered;
            const currentTime = this.now();
            const remaining = requestDeadline - currentTime;
            const canFailoverToUntriedIdle =
              tried.size < this.slots.length &&
              this.hasIdleCandidate(nextExclude);
            let sleepDelay = delay;
            if (remaining < 0 || delay > remaining) {
              if (
                remaining >= 0 &&
                canFailoverToUntriedIdle &&
                jittered <= remaining
              ) {
                sleepDelay = jittered;
              } else {
                if (last && typeof last === "object" && !("retryAt" in last)) {
                  Object.assign(last, {
                    retryAt: currentTime + delay,
                    retryAfterMs: delay,
                    retryable: true,
                  });
                }
                break;
              }
            }
            if (sleepDelay > 0) {
              await this.sleep(sleepDelay);
              if (this.disposed || this.now() > requestDeadline) {
                break;
              }
            }
          }
        }
      }
    }
    if (last && typeof last === "object") {
      const nextRetryAt = this.nextAvailableAt();
      if (nextRetryAt > 0 && !("retryAt" in last)) {
        Object.assign(last, {
          retryAt: nextRetryAt,
          retryAfterMs: Math.max(0, nextRetryAt - this.now()),
          retryable: true,
        });
      }
    }
    throw last;
  }
}
