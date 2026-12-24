import type { QuarantinedSegment } from "./segment-journal";

export type WorkspaceSyncScopeInput = {
  activeClassroomId: string | null;
  unsavedByClassroom: Readonly<Record<string, number>>;
  pausedClassrooms: readonly string[];
  quarantined: readonly QuarantinedSegment[];
  hasTranslationErrors?: boolean;
  translationPending?: number;
  /** True only when the active classroom's current unpersisted revisions have been explicitly exported. */
  activeClassroomExported?: boolean;
};

export type WorkspaceSyncScope = {
  unsaved: number;
  activeUnsaved: number;
  backgroundUnsaved: number;
  /**
   * Pending segments in the active classroom that still require either a successful flush
   * or (when active sync is paused) an explicit backup export before leaving.
   */
  blockingUnsaved: number;
  syncPaused: boolean;
  activeSyncPaused: boolean;
  pausedClassroomCount: number;
  backgroundPausedCount: number;
  activeRetryableQuarantined: QuarantinedSegment[];
  backgroundRetryableQuarantined: QuarantinedSegment[];
  orphaned404Quarantined: QuarantinedSegment[];
  retryableQuarantinedCount: number;
  orphaned404Count: number;
  totalQuarantinedCount: number;
  hasRetryableWork: boolean;
  isOrphaned404Only: boolean;
  showSyncBar: boolean;
  pendingSyncLabel: string;
  primaryRetryLabel: string;
};

export type ExportedBackupPayloadLike = {
  data: {
    segments: readonly {
      id: string;
      offset_ms: number;
      english: string;
      chinese: string;
    }[];
    nextCursor?: number | null;
  };
  options?: {
    partial?: boolean;
    stale?: boolean;
  };
};

export type PendingSegmentLike = {
  segment: {
    id: string;
    offset_ms: number;
    english: string;
    chinese: string;
  };
};

export function isCompleteBackupForPending(
  payload: ExportedBackupPayloadLike,
  pending: readonly PendingSegmentLike[],
): boolean {
  if (!pending.length) return false;
  if (payload.options?.partial || payload.data.nextCursor != null) {
    return false;
  }
  const byId = new Map(payload.data.segments.map((seg) => [seg.id, seg]));
  return pending.every(({ segment }) => {
    const exported = byId.get(segment.id);
    return (
      Boolean(exported) &&
      exported!.offset_ms === segment.offset_ms &&
      exported!.english === segment.english &&
      exported!.chinese === segment.chinese
    );
  });
}

export function summarizeWorkspaceSyncScope(
  input: WorkspaceSyncScopeInput,
): WorkspaceSyncScope {
  const {
    activeClassroomId,
    unsavedByClassroom,
    pausedClassrooms,
    quarantined,
    hasTranslationErrors = false,
    translationPending = 0,
    activeClassroomExported = false,
  } = input;

  let unsaved = 0;
  let activeUnsaved = 0;
  for (const [classroomId, count] of Object.entries(unsavedByClassroom)) {
    if (count <= 0) continue;
    unsaved += count;
    if (activeClassroomId && classroomId === activeClassroomId) {
      activeUnsaved += count;
    }
  }
  const backgroundUnsaved = Math.max(0, unsaved - activeUnsaved);

  const uniquePaused = new Set(
    pausedClassrooms.filter((id) => (unsavedByClassroom[id] ?? 0) > 0),
  );
  const pausedClassroomCount = uniquePaused.size;
  const activeSyncPaused = Boolean(
    activeClassroomId && uniquePaused.has(activeClassroomId),
  );
  const backgroundPausedCount = Math.max(
    0,
    pausedClassroomCount - (activeSyncPaused ? 1 : 0),
  );
  const syncPaused = pausedClassroomCount > 0;
  const blockingUnsaved =
    activeSyncPaused && activeClassroomExported ? 0 : activeUnsaved;

  const activeRetryableQuarantined: QuarantinedSegment[] = [];
  const backgroundRetryableQuarantined: QuarantinedSegment[] = [];
  const orphaned404Quarantined: QuarantinedSegment[] = [];

  for (const item of quarantined) {
    if (item.status === 404) {
      orphaned404Quarantined.push(item);
    } else if (activeClassroomId && item.classroomId === activeClassroomId) {
      activeRetryableQuarantined.push(item);
    } else {
      backgroundRetryableQuarantined.push(item);
    }
  }

  const retryableQuarantinedCount =
    activeRetryableQuarantined.length + backgroundRetryableQuarantined.length;
  const orphaned404Count = orphaned404Quarantined.length;
  const totalQuarantinedCount = quarantined.length;

  const hasRetryableWork =
    unsaved > 0 ||
    syncPaused ||
    retryableQuarantinedCount > 0 ||
    hasTranslationErrors;
  const isOrphaned404Only =
    !hasRetryableWork && orphaned404Count > 0 && translationPending === 0;
  const showSyncBar =
    hasRetryableWork || totalQuarantinedCount > 0 || translationPending > 0;

  let pendingSyncLabel = "";
  if (unsaved > 0) {
    if (activeSyncPaused && backgroundPausedCount > 0) {
      pendingSyncLabel = `${unsaved} 段待保存（当前及 ${backgroundPausedCount} 个后台课堂已暂停）`;
    } else if (backgroundPausedCount > 0) {
      pendingSyncLabel = `${unsaved} 段待保存（含 ${backgroundPausedCount} 个后台课堂已暂停）`;
    } else if (activeSyncPaused) {
      pendingSyncLabel = `${unsaved} 段待保存（当前课堂已暂停）`;
    } else if (backgroundUnsaved > 0 && activeUnsaved === 0) {
      pendingSyncLabel = `${unsaved} 段后台课堂待保存`;
    } else {
      pendingSyncLabel = `${unsaved} 段待保存`;
    }
  } else if (retryableQuarantinedCount > 0) {
    pendingSyncLabel = `${retryableQuarantinedCount} 段异常转写可重试`;
  } else if (hasTranslationErrors) {
    pendingSyncLabel = "部分译文待重试";
  }

  const primaryRetryLabel =
    syncPaused || (unsaved > 0 && backgroundUnsaved > 0)
      ? "恢复全部同步"
      : "重试同步";

  return {
    unsaved,
    activeUnsaved,
    backgroundUnsaved,
    blockingUnsaved,
    syncPaused,
    activeSyncPaused,
    pausedClassroomCount,
    backgroundPausedCount,
    activeRetryableQuarantined,
    backgroundRetryableQuarantined,
    orphaned404Quarantined,
    retryableQuarantinedCount,
    orphaned404Count,
    totalQuarantinedCount,
    hasRetryableWork,
    isOrphaned404Only,
    showSyncBar,
    pendingSyncLabel,
    primaryRetryLabel,
  };
}
