import { ApiError } from "./classroom-client";
import type { Segment } from "./classroom-types";
import { applyReloadTranslationErrors } from "./semantic-translation";

export const MAX_SEGMENT_ENGLISH_LENGTH = 12000;
export const MAX_SEGMENT_OFFSET_MS = 86400000;
export const MAX_SEGMENT_BATCH_ITEMS = 50;
// Keep serialized UTF-8 payload strictly below the 1,000,000-byte server cap.
export const MAX_SEGMENT_BATCH_BYTES = 950000;

export type QueuedSegment = {
  classroomId: string;
  segment: Segment;
};

export type QuarantinedSegment = {
  id: string;
  classroomId: string;
  segment: Segment;
  reason: string;
  status: number;
};

export type QuarantinedBatchItem = QuarantinedSegment & {
  item: QueuedSegment;
};

export type BuiltSegmentBatch = {
  classroomId: string;
  items: QueuedSegment[];
  deferredIds: Set<string>;
  wireSegments: Segment[];
  byteLength: number;
};

const utf8Encoder = new TextEncoder();

export function utf8ByteLength(text: string): number {
  return utf8Encoder.encode(text).length;
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function findSplitPoint(text: string, maxLength: number): number {
  let limit = Math.min(text.length, maxLength);
  if (limit < text.length && isHighSurrogate(text.charCodeAt(limit - 1))) {
    limit -= 1;
  }
  const minWindow = Math.max(1, Math.floor(limit * 0.8));

  const paragraphBreak = text.lastIndexOf("\n\n", limit);
  if (paragraphBreak >= minWindow) return paragraphBreak + 2;

  for (let i = limit - 1; i >= minWindow; i--) {
    const ch = text[i];
    const next = text[i + 1];
    if (
      (ch === "." || ch === "?" || ch === "!" || ch === "。" || ch === "？" || ch === "！") &&
      (!next || /\s/.test(next))
    ) {
      return i + 1;
    }
  }

  const newlineBreak = text.lastIndexOf("\n", limit);
  if (newlineBreak >= minWindow) return newlineBreak + 1;

  const spaceBreak = text.lastIndexOf(" ", limit);
  if (spaceBreak >= minWindow) return spaceBreak + 1;

  return limit;
}

export function splitUtteranceText(
  text: string,
  maxLength = MAX_SEGMENT_ENGLISH_LENGTH,
): string[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  if (trimmed.length <= maxLength) return [trimmed];

  const chunks: string[] = [];
  let remaining = trimmed;
  while (remaining.length > maxLength) {
    const cut = findSplitPoint(remaining, maxLength);
    const head = remaining.slice(0, cut).trim();
    if (head) {
      chunks.push(head);
      remaining = remaining.slice(cut).trimStart();
    } else {
      // Fallback if a slice contained only whitespace before cut.
      const hardCut = Math.min(remaining.length, maxLength);
      const fallback = remaining.slice(0, hardCut).trim();
      if (fallback) chunks.push(fallback);
      remaining = remaining.slice(hardCut).trimStart();
    }
  }
  if (remaining) {
    chunks.push(remaining);
  }
  return chunks;
}

export function splitFinalizedUtterance(
  text: string,
  offsetMs: number,
  createId: () => string = () => crypto.randomUUID(),
  maxLength = MAX_SEGMENT_ENGLISH_LENGTH,
): Segment[] {
  const chunks = splitUtteranceText(text, maxLength);
  const baseOffset = Math.min(
    MAX_SEGMENT_OFFSET_MS,
    Math.max(0, Math.round(offsetMs)),
  );
  return chunks.map((chunk, index) => ({
    id: createId(),
    offset_ms: Math.min(MAX_SEGMENT_OFFSET_MS, baseOffset + index),
    english: chunk,
    chinese: "",
  }));
}

function wireSegmentFor(item: QueuedSegment, deferred: boolean): Segment {
  const { id, offset_ms, english, chinese, translation_group } = item.segment;
  if (deferred) {
    return { id, offset_ms, english, chinese: "" };
  }
  return translation_group !== undefined
    ? { id, offset_ms, english, chinese, translation_group }
    : { id, offset_ms, english, chinese };
}

function serializeSegmentsBytes(segments: Segment[]): number {
  return utf8ByteLength(JSON.stringify({ segments }));
}

export function computeDeferredIds(
  items: QueuedSegment[],
  queue: ReadonlyMap<string, QueuedSegment>,
): Set<string> {
  const included = new Set(items.map((item) => item.segment.id));
  return new Set(
    items
      .filter((item) =>
        item.segment.translation_group?.some(
          (source) => queue.has(source) && !included.has(source),
        ),
      )
      .map((item) => item.segment.id),
  );
}

export function buildSegmentBatch(
  queue: ReadonlyMap<string, QueuedSegment>,
  maxItems = MAX_SEGMENT_BATCH_ITEMS,
  maxBytes = MAX_SEGMENT_BATCH_BYTES,
): BuiltSegmentBatch | null {
  const first = queue.values().next().value;
  if (!first) return null;

  const classroomId = first.classroomId;
  const candidates = [...queue.values()].filter(
    (item) => item.classroomId === classroomId,
  );
  if (!candidates.length) return null;

  // Prefer non-deferred source dependencies first if the leading item depends on later queued segments.
  const ordered: QueuedSegment[] = [];
  const seen = new Set<string>();
  const addWithDeps = (item: QueuedSegment) => {
    if (seen.has(item.segment.id)) return;
    if (item.segment.translation_group?.length) {
      for (const sourceId of item.segment.translation_group) {
        if (sourceId === item.segment.id) continue;
        const source = queue.get(sourceId);
        if (source && source.classroomId === classroomId && !seen.has(sourceId)) {
          seen.add(sourceId);
          ordered.push(source);
        }
      }
    }
    if (!seen.has(item.segment.id)) {
      seen.add(item.segment.id);
      ordered.push(item);
    }
  };
  for (const item of candidates) {
    addWithDeps(item);
  }

  const selected: QueuedSegment[] = [];
  const envelopeBaseBytes = utf8ByteLength('{"segments":[]}');
  let runningBytes = envelopeBaseBytes;

  for (const item of ordered) {
    if (selected.length >= maxItems) break;
    const fullWire = wireSegmentFor(item, false);
    const fullItemBytes =
      utf8ByteLength(JSON.stringify(fullWire)) + (selected.length > 0 ? 1 : 0);
    if (selected.length > 0 && runningBytes + fullItemBytes > maxBytes) {
      break;
    }
    selected.push(item);
    runningBytes += fullItemBytes;
  }

  const deferredIds = computeDeferredIds(selected, queue);
  const wireSegments = selected.map((item) =>
    wireSegmentFor(item, deferredIds.has(item.segment.id)),
  );
  const byteLength = serializeSegmentsBytes(wireSegments);

  return {
    classroomId,
    items: selected,
    deferredIds,
    wireSegments,
    byteLength,
  };
}

export type BatchSendResult = {
  saved: QueuedSegment[];
  deferredSavedIds: Set<string>;
  quarantined: QuarantinedBatchItem[];
  fatalError: unknown | null;
};

export type ReconciledBatchResult = {
  confirmedIds: string[];
  quarantined: QuarantinedSegment[];
  staleQuarantinedIds: string[];
};

/**
 * Reconciles a completed `sendBatchWithIsolation` result against the live queue.
 * Both saved and quarantined entries use the same `queue.get(id) === item` check
 * so stale responses for superseded segment versions never delete, overwrite,
 * or surface over a newer queued version.
 */
export function reconcileBatchSendResult(
  result: BatchSendResult,
  queue: Map<string, QueuedSegment>,
): ReconciledBatchResult {
  const confirmedIds: string[] = [];
  for (const item of result.saved) {
    if (
      !result.deferredSavedIds.has(item.segment.id) &&
      queue.get(item.segment.id) === item
    ) {
      queue.delete(item.segment.id);
      confirmedIds.push(item.segment.id);
    }
  }

  const quarantined: QuarantinedSegment[] = [];
  const staleQuarantinedIds: string[] = [];
  for (const q of result.quarantined) {
    if (queue.get(q.id) !== q.item) {
      staleQuarantinedIds.push(q.id);
      continue;
    }
    queue.delete(q.id);
    quarantined.push({
      id: q.id,
      classroomId: q.classroomId,
      segment: q.segment,
      reason: q.reason,
      status: q.status,
    });
  }

  return { confirmedIds, quarantined, staleQuarantinedIds };
}

export function isQuarantinableStatus(status: number): boolean {
  return status === 400 || status === 422;
}

/**
 * Sends a batch of segments. If the server rejects with HTTP 400/422 (or 413 on an
 * oversized batch), bisects the batch so valid segments still sync and only invalid
 * single segments are quarantined.
 */
export async function sendBatchWithIsolation(
  items: QueuedSegment[],
  queue: ReadonlyMap<string, QueuedSegment>,
  sendWireSegments: (
    classroomId: string,
    wireSegments: Segment[],
  ) => Promise<void>,
): Promise<BatchSendResult> {
  if (!items.length) {
    return {
      saved: [],
      deferredSavedIds: new Set(),
      quarantined: [],
      fatalError: null,
    };
  }

  const classroomId = items[0].classroomId;
  const deferredIds = computeDeferredIds(items, queue);
  const wireSegments = items.map((item) =>
    wireSegmentFor(item, deferredIds.has(item.segment.id)),
  );

  try {
    await sendWireSegments(classroomId, wireSegments);
    return {
      saved: items,
      deferredSavedIds: deferredIds,
      quarantined: [],
      fatalError: null,
    };
  } catch (error) {
    const status = error instanceof ApiError ? error.status : -1;
    const isIsolatable =
      isQuarantinableStatus(status) || (status === 413 && items.length >= 1);

    if (!isIsolatable) {
      return {
        saved: [],
        deferredSavedIds: new Set(),
        quarantined: [],
        fatalError: error,
      };
    }

    if (items.length === 1) {
      const bad = items[0];
      return {
        saved: [],
        deferredSavedIds: new Set(),
        quarantined: [
          {
            id: bad.segment.id,
            classroomId: bad.classroomId,
            segment: bad.segment,
            item: bad,
            reason:
              error instanceof Error ? error.message : "分段校验失败，已隔离。",
            status,
          },
        ],
        fatalError: null,
      };
    }

    const mid = Math.ceil(items.length / 2);
    const left = await sendBatchWithIsolation(
      items.slice(0, mid),
      queue,
      sendWireSegments,
    );
    if (left.fatalError) {
      return left;
    }

    const right = await sendBatchWithIsolation(
      items.slice(mid),
      queue,
      sendWireSegments,
    );
    return {
      saved: [...left.saved, ...right.saved],
      deferredSavedIds: new Set([
        ...left.deferredSavedIds,
        ...right.deferredSavedIds,
      ]),
      quarantined: [...left.quarantined, ...right.quarantined],
      fatalError: right.fatalError,
    };
  }
}

export function segmentMatchesServer(
  pending: Segment,
  server: Segment,
): boolean {
  const pendingGroup = pending.translation_group ?? [];
  const serverGroup = server.translation_group ?? [];
  return (
    pending.english === server.english &&
    pending.chinese === server.chinese &&
    pendingGroup.length === serverGroup.length &&
    pendingGroup.every((id, index) => id === serverGroup[index])
  );
}

export function mergePendingSegments(
  serverSegments: Segment[],
  pendingSegments: Segment[],
): {
  merged: Segment[];
  stillUnsynced: Segment[];
  alreadySyncedIds: string[];
} {
  if (!pendingSegments.length) {
    return {
      merged: applyReloadTranslationErrors(serverSegments),
      stillUnsynced: [],
      alreadySyncedIds: [],
    };
  }

  const serverById = new Map(serverSegments.map((s) => [s.id, s]));
  const stillUnsynced: Segment[] = [];
  const alreadySyncedIds: string[] = [];
  const mergedById = new Map(serverSegments.map((s) => [s.id, s]));

  for (const pending of pendingSegments) {
    const existing = serverById.get(pending.id);
    if (existing && segmentMatchesServer(pending, existing)) {
      alreadySyncedIds.push(pending.id);
      continue;
    }
    stillUnsynced.push(pending);
    mergedById.set(pending.id, { ...pending });
  }

  const merged = applyReloadTranslationErrors(
    [...mergedById.values()].sort((a, b) => a.offset_ms - b.offset_ms),
  );

  return { merged, stillUnsynced, alreadySyncedIds };
}
