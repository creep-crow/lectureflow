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

function clampHeight(height: number): number {
  return height > 0 ? height : 1;
}

/**
 * Incremental Fenwick tree (Binary Indexed Tree) storing per-row heights and
 * prefix-sum offsets with O(log N) point updates, offset lookups, and binary
 * lifting search, plus amortized O(1) tail appends.
 */
export class HeightFenwickTree {
  private _count = 0;
  private _capacity: number;
  private _heights: Float64Array;
  private _tree: Float64Array;

  constructor(initialCapacity = 64) {
    this._capacity = Math.max(16, initialCapacity);
    this._heights = new Float64Array(this._capacity);
    this._tree = new Float64Array(this._capacity + 1);
  }

  get length(): number {
    return this._count;
  }

  private ensureCapacity(needed: number, preserveExisting: boolean): void {
    if (needed <= this._capacity) return;
    let nextCap = this._capacity;
    while (nextCap < needed) {
      nextCap *= 2;
    }
    const nextHeights = new Float64Array(nextCap);
    const nextTree = new Float64Array(nextCap + 1);
    if (preserveExisting && this._count > 0) {
      nextHeights.set(this._heights.subarray(0, this._count));
      nextTree.set(this._tree.subarray(0, this._count + 1));
    }
    this._heights = nextHeights;
    this._tree = nextTree;
    this._capacity = nextCap;
  }

  /**
   * Rebuilds the tree in O(count) time for `count` rows.
   */
  reset(count: number, getHeight: (index: number) => number): void {
    const n = count > 0 ? count : 0;
    this.ensureCapacity(n, false);
    this._count = n;
    for (let i = 0; i < n; i++) {
      const h = clampHeight(getHeight(i));
      this._heights[i] = h;
      this._tree[i + 1] = h;
    }
    for (let i = 1; i <= n; i++) {
      const parent = i + (i & -i);
      if (parent <= n) {
        this._tree[parent] += this._tree[i];
      }
    }
  }

  /**
   * Updates row `index` height in O(log N) time.
   * Returns `true` if the clamped height changed, `false` otherwise.
   */
  update(index: number, height: number): boolean {
    if (index < 0 || index >= this._count) return false;
    const clamped = clampHeight(height);
    const prev = this._heights[index];
    const delta = clamped - prev;
    if (delta === 0) return false;
    this._heights[index] = clamped;
    for (let i = index + 1; i <= this._count; i += i & -i) {
      this._tree[i] += delta;
    }
    return true;
  }

  /**
   * Appends a new row at the tail in amortized O(1) (worst-case O(log N)) time.
   */
  append(height: number): void {
    const index = this._count;
    const nextCount = index + 1;
    this.ensureCapacity(nextCount, true);
    const clamped = clampHeight(height);
    this._heights[index] = clamped;
    this._count = nextCount;
    const lower = nextCount - (nextCount & -nextCount);
    let sum = clamped;
    for (let j = nextCount - 1; j > lower; j -= j & -j) {
      sum += this._tree[j];
    }
    this._tree[nextCount] = sum;
  }

  /**
   * Returns the stored clamped height for `index` in O(1) time (0 if out of range).
   */
  getHeight(index: number): number {
    if (index < 0 || index >= this._count) return 0;
    return this._heights[index];
  }

  /**
   * Returns the prefix-sum vertical offset for `index` in O(log N) time.
   * Matches `offsets[index]` from `buildHeightOffsets`.
   */
  getOffset(index: number): number {
    if (index <= 0 || this._count <= 0) return 0;
    let i = index > this._count ? this._count : index;
    let sum = 0;
    while (i > 0) {
      sum += this._tree[i];
      i -= i & -i;
    }
    return sum;
  }

  /**
   * Returns the total height of all rows (`getOffset(length)`).
   */
  totalHeight(): number {
    if (this._count <= 0) return 0;
    return this.getOffset(this._count);
  }

  /**
   * Binary-lifts through the Fenwick tree in O(log N) time to find the largest
   * index `i` in `[0, length - 1]` with `getOffset(i) <= targetPx`.
   */
  findOffsetIndex(targetPx: number): number {
    const count = this._count;
    if (count <= 0) return 0;
    if (targetPx <= 0) return 0;
    const total = this.totalHeight();
    if (targetPx >= total) return count - 1;
    let pos = 0;
    let acc = 0;
    let bit = 1 << (31 - Math.clz32(count));
    while (bit > 0) {
      const next = pos + bit;
      if (next < count && acc + this._tree[next] <= targetPx) {
        acc += this._tree[next];
        pos = next;
      }
      bit >>>= 1;
    }
    return pos;
  }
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
    acc += clampHeight(getHeight(i));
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
  offsets: Float64Array | HeightFenwickTree;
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
  const isFenwick = offsets instanceof HeightFenwickTree;
  const totalHeight = isFenwick ? offsets.getOffset(count) : offsets[count] || 0;
  if (viewportHeight <= 0) {
    const endIndex = Math.min(count - 1, Math.max(0, fallbackCount - 1));
    const endOffset = isFenwick
      ? offsets.getOffset(endIndex + 1)
      : offsets[endIndex + 1];
    return {
      startIndex: 0,
      endIndex,
      topSpacer: 0,
      bottomSpacer: Math.max(0, totalHeight - endOffset),
      totalHeight,
    };
  }
  const clampedScroll = Math.max(0, Math.min(scrollTop, totalHeight));
  const rawStart = isFenwick
    ? offsets.findOffsetIndex(clampedScroll)
    : findOffsetIndex(offsets, clampedScroll);
  const rawEnd = isFenwick
    ? offsets.findOffsetIndex(clampedScroll + viewportHeight)
    : findOffsetIndex(offsets, clampedScroll + viewportHeight);
  const startIndex = Math.max(0, rawStart - overscan);
  const endIndex = Math.min(count - 1, rawEnd + overscan);
  const topSpacer = isFenwick
    ? offsets.getOffset(startIndex)
    : offsets[startIndex];
  const bottomOffset = isFenwick
    ? offsets.getOffset(endIndex + 1)
    : offsets[endIndex + 1];
  const bottomSpacer = Math.max(0, totalHeight - bottomOffset);
  return {
    startIndex,
    endIndex,
    topSpacer,
    bottomSpacer,
    totalHeight,
  };
}
