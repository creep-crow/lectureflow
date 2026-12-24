export function parseRetryAfterMs(
  error: unknown,
  now: number,
): number | undefined {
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
