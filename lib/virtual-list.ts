export type VirtualRange = {
  startIndex: number;
  endIndex: number;
  topSpacer: number;
  bottomSpacer: number;
  totalHeight: number;
};

export const DEFAULT_OVERSCAN = 6;
export const DEFAULT_FALLBACK_COUNT = 24;

/**
 * Estimates the rendered pixel height of a transcript row before ResizeObserver
 * reports its exact height, accounting for text length, translation visibility,
 * and live vs. archive typography.
 */
export function estimateSegmentHeight(
  segment: { english: string; chinese: string },
  showTranslation: boolean,
  variant: "live" | "archive" = "live",
): number {
  const isArchive = variant === "archive";
  const englishCharsPerLine = isArchive ? 62 : 68;
  const englishLineHeight = isArchive ? 30 : 28;
  const englishLines = Math.max(
    1,
    Math.ceil((segment.english.length || 1) / englishCharsPerLine),
  );
  let height = (isArchive ? 36 : 34) + englishLines * englishLineHeight;
  if (showTranslation) {
    const chineseCharsPerLine = isArchive ? 34 : 44;
    const chineseLineHeight = isArchive ? 30 : 22;
    const chineseLen = segment.chinese.length || 12;
    const chineseLines = Math.max(1, Math.ceil(chineseLen / chineseCharsPerLine));
    height += (isArchive ? 14 : 8) + chineseLines * chineseLineHeight;
  }
  return height;
}

/**
 * Builds prefix-sum vertical offsets for `count` items.
 * `offsets[0] === 0` and `offsets[count] === totalHeight`.
 */
export function buildHeightOffsets(
  count: number,
  getHeight: (index: number) => number,
): Float64Array {
  const offsets = new Float64Array(count + 1);
  let acc = 0;
  for (let i = 0; i < count; i++) {
    offsets[i] = acc;
    const h = getHeight(i);
    acc += h > 0 ? h : 1;
  }
  offsets[count] = acc;
  return offsets;
}

/**
 * Binary searches `offsets` (length `count + 1`) for the largest index `i` in
 * `[0, count - 1]` with `offsets[i] <= targetPx`.
 */
export function findOffsetIndex(offsets: Float64Array, targetPx: number): number {
  const count = offsets.length - 1;
  if (count <= 0) return 0;
  if (targetPx <= 0) return 0;
  if (targetPx >= offsets[count]) return count - 1;
  let low = 0;
  let high = count - 1;
  while (low < high) {
    const mid = (low + high + 1) >>> 1;
    if (offsets[mid] <= targetPx) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  return low;
}

/**
 * Computes the visible item slice `[startIndex, endIndex]` (inclusive) and
 * top/bottom spacer heights for a virtualized list.
 */
export function computeVirtualRange({
  count,
  offsets,
  scrollTop,
  viewportHeight,
  overscan = DEFAULT_OVERSCAN,
  fallbackCount = DEFAULT_FALLBACK_COUNT,
}: {
  count: number;
  offsets: Float64Array;
  scrollTop: number;
  viewportHeight: number;
  overscan?: number;
  fallbackCount?: number;
}): VirtualRange {
  if (count <= 0) {
    return {
      startIndex: 0,
      endIndex: -1,
      topSpacer: 0,
      bottomSpacer: 0,
      totalHeight: 0,
    };
  }
  const totalHeight = offsets[count] || 0;
  if (viewportHeight <= 0) {
    const endIndex = Math.min(count - 1, Math.max(0, fallbackCount - 1));
    return {
      startIndex: 0,
      endIndex,
      topSpacer: 0,
      bottomSpacer: Math.max(0, totalHeight - offsets[endIndex + 1]),
      totalHeight,
    };
  }
  const clampedScroll = Math.max(0, Math.min(scrollTop, totalHeight));
  const rawStart = findOffsetIndex(offsets, clampedScroll);
  const rawEnd = findOffsetIndex(offsets, clampedScroll + viewportHeight);
  const startIndex = Math.max(0, rawStart - overscan);
  const endIndex = Math.min(count - 1, rawEnd + overscan);
  const topSpacer = offsets[startIndex];
  const bottomSpacer = Math.max(0, totalHeight - offsets[endIndex + 1]);
  return {
    startIndex,
    endIndex,
    topSpacer,
    bottomSpacer,
    totalHeight,
  };
}
