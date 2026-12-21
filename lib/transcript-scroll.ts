export const BOTTOM_FOLLOW_THRESHOLD = 32;

export type ScrollMetrics = {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
};

/**
 * Returns true when the scroll viewport is within `threshold` pixels of the bottom
 * (or when the content does not overflow the container).
 */
export function isNearBottom(
  metrics: ScrollMetrics,
  threshold = BOTTOM_FOLLOW_THRESHOLD,
): boolean {
  const distanceFromBottom =
    metrics.scrollHeight - metrics.scrollTop - metrics.clientHeight;
  return distanceFromBottom <= threshold;
}
