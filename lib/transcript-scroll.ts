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

export type FollowScrollDecision = {
  nextFollow: boolean;
  ignored: boolean;
};

/**
 * Resolves the next `follow` state when a scroll event fires on the transcript
 * viewport. Programmatic auto-scrolls and layout-shift-induced scroll events
 * (such as toggling the assistant panel, which changes viewport width/height
 * and can clamp `scrollTop` or shrink `scrollHeight`) must not accidentally
 * re-enable auto-follow while the user is scrolled away from the bottom.
 */
export function resolveFollowOnScroll({
  currentFollow,
  metrics,
  previousMetrics,
  ignoreProgrammatic = false,
  ignoreLayoutShift = false,
  threshold = BOTTOM_FOLLOW_THRESHOLD,
}: {
  currentFollow: boolean;
  metrics: ScrollMetrics;
  previousMetrics: ScrollMetrics | null;
  ignoreProgrammatic?: boolean;
  ignoreLayoutShift?: boolean;
  threshold?: number;
}): FollowScrollDecision {
  const nearBottom = isNearBottom(metrics, threshold);
  if (ignoreProgrammatic && nearBottom) {
    return { nextFollow: currentFollow, ignored: true };
  }
  if (ignoreLayoutShift) {
    return { nextFollow: currentFollow, ignored: true };
  }
  const geometryChanged =
    previousMetrics !== null &&
    (previousMetrics.scrollHeight !== metrics.scrollHeight ||
      previousMetrics.clientHeight !== metrics.clientHeight);
  if (
    geometryChanged &&
    !currentFollow &&
    metrics.scrollTop <= previousMetrics.scrollTop
  ) {
    return { nextFollow: false, ignored: true };
  }
  return { nextFollow: nearBottom, ignored: false };
}
