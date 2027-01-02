"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  createArchiveJournalController,
  hydrateClassroomJournalForExport,
  summarizeArchiveJournalCounts,
  type ArchiveJournalController,
  type ArchiveJournalCounts,
  type ArchiveJournalSnapshot,
} from "@/lib/archive-journal";
import type { Segment } from "@/lib/classroom-types";
import {
  createSegmentJournal,
  type PersistedSegment,
  type SegmentJournal,
} from "@/lib/segment-journal";

const ARCHIVE_REPLAY_INTERVAL_MS = 4_000;

export type UseArchiveJournalOptions = {
  classroomId: string;
  hasActiveEdit?: () => boolean;
  getActiveEditSegmentIds?: () => ReadonlySet<string> | null;
  onSegmentsSynced?: (
    segments: readonly PersistedSegment[],
    segmentsRevision?: number,
  ) => void;
};

function emptySnapshot(classroomId: string): ArchiveJournalSnapshot {
  return {
    classroomId,
    hydrated: false,
    replaying: false,
    replayError: null,
    pendingEntries: [],
    quarantinedEntries: [],
    pendingSpeakers: [],
  };
}

export function useArchiveJournal(options: UseArchiveJournalOptions) {
  const {
    classroomId,
    hasActiveEdit,
    getActiveEditSegmentIds,
    onSegmentsSynced,
  } = options;

  const hasActiveEditRef = useRef(hasActiveEdit);
  const getActiveEditSegmentIdsRef = useRef(getActiveEditSegmentIds);
  const onSegmentsSyncedRef = useRef(onSegmentsSynced);
  useEffect(() => {
    hasActiveEditRef.current = hasActiveEdit;
  }, [hasActiveEdit]);
  useEffect(() => {
    getActiveEditSegmentIdsRef.current = getActiveEditSegmentIds;
  }, [getActiveEditSegmentIds]);
  useEffect(() => {
    onSegmentsSyncedRef.current = onSegmentsSynced;
  }, [onSegmentsSynced]);

  const [snapshot, setSnapshot] = useState<ArchiveJournalSnapshot>(() =>
    emptySnapshot(classroomId),
  );
  const controllerRef = useRef<ArchiveJournalController | null>(null);
  const latestServerSnapshotRef = useRef<{
    classroomId: string;
    segments: Segment[];
    retiredSegmentIds?: readonly string[];
  } | null>(null);

  useEffect(() => {
    let active = true;
    const journal = createSegmentJournal();
    const controller = createArchiveJournalController({
      classroomId,
      journal,
      hasActiveEdit: () => Boolean(hasActiveEditRef.current?.()),
      getActiveEditSegmentIds: () =>
        getActiveEditSegmentIdsRef.current?.() ?? null,
      onSegmentsSynced: (segments, segmentsRevision) => {
        if (!active) return;
        onSegmentsSyncedRef.current?.(segments, segmentsRevision);
      },
      onChange: (next) => {
        if (active) {
          setSnapshot(next);
        }
      },
    });
    controllerRef.current = controller;

    void (async () => {
      const hydrated = await controller.hydrate();
      if (!active) return;
      const latestServer = latestServerSnapshotRef.current;
      if (latestServer && latestServer.classroomId === classroomId) {
        await controller.pruneSuperseded(
          latestServer.segments,
          latestServer.retiredSegmentIds,
        );
      }
      if (!active) return;
      if (hydrated.pendingEntries.length > 0) {
        void controller.replayPending();
      }
    })();

    const timer = setInterval(() => {
      if (!active) return;
      if (controller.getSnapshot().pendingEntries.length > 0) {
        void controller.replayPending();
      }
    }, ARCHIVE_REPLAY_INTERVAL_MS);

    const handleOnline = () => {
      if (!active) return;
      if (controller.getSnapshot().pendingEntries.length > 0) {
        void controller.replayPending();
      }
    };
    window.addEventListener("online", handleOnline);

    return () => {
      active = false;
      clearInterval(timer);
      window.removeEventListener("online", handleOnline);
      if (controllerRef.current === controller) {
        controllerRef.current = null;
      }
      controller.close();
    };
  }, [classroomId]);

  const pruneSuperseded = useCallback(
    async (
      serverSegments: Segment[],
      retiredSegmentIds?: readonly string[],
    ): Promise<number> => {
      latestServerSnapshotRef.current = {
        classroomId,
        segments: serverSegments,
        retiredSegmentIds,
      };
      const controller = controllerRef.current;
      if (!controller) return 0;
      return controller.pruneSuperseded(serverSegments, retiredSegmentIds);
    },
    [classroomId],
  );

  const retrySync = useCallback(
    () =>
      controllerRef.current?.replayPending({ manual: true }) ??
      Promise.resolve(false),
    [],
  );

  const retryQuarantinedItem = useCallback(
    (segmentId: string) =>
      controllerRef.current?.retryQuarantinedItem(segmentId) ??
      Promise.resolve(false),
    [],
  );

  const retryAllRetryableQuarantined = useCallback(
    () =>
      controllerRef.current?.retryAllRetryableQuarantined() ??
      Promise.resolve(false),
    [],
  );

  const dismissQuarantinedItem = useCallback(
    (segmentId: string) =>
      controllerRef.current?.dismissQuarantinedItem(segmentId) ??
      Promise.resolve(),
    [],
  );

  const dismissOrphaned404 = useCallback(
    () => controllerRef.current?.dismissOrphaned404() ?? Promise.resolve(),
    [],
  );

  const clearReplayError = useCallback(() => {
    controllerRef.current?.clearReplayError();
  }, []);

  const getLatestSnapshot = useCallback(
    () => controllerRef.current?.getSnapshot() ?? snapshot,
    [snapshot],
  );

  const activeSnapshot =
    snapshot.classroomId === classroomId ? snapshot : emptySnapshot(classroomId);

  const retryableQuarantined = useMemo(
    () =>
      activeSnapshot.quarantinedEntries.filter((item) => item.status !== 404),
    [activeSnapshot.quarantinedEntries],
  );

  const orphaned404Quarantined = useMemo(
    () =>
      activeSnapshot.quarantinedEntries.filter((item) => item.status === 404),
    [activeSnapshot.quarantinedEntries],
  );

  return {
    hydrated: activeSnapshot.hydrated,
    replaying: activeSnapshot.replaying,
    replayError: activeSnapshot.replayError,
    pendingEntries: activeSnapshot.pendingEntries,
    quarantinedEntries: activeSnapshot.quarantinedEntries,
    pendingSpeakers: activeSnapshot.pendingSpeakers,
    pendingCount: activeSnapshot.pendingEntries.length,
    quarantinedCount: activeSnapshot.quarantinedEntries.length,
    retryableQuarantined,
    orphaned404Quarantined,
    getLatestSnapshot,
    pruneSuperseded,
    retrySync,
    retryQuarantinedItem,
    retryAllRetryableQuarantined,
    dismissQuarantinedItem,
    dismissOrphaned404,
    clearReplayError,
  };
}

/**
 * Read-only archive list journal hook for `/records`.
 * Hydrates per-classroom pending and quarantined counts and merges journal rows
 * into card-level exports without triggering background replay or mutations.
 */
export function useArchiveJournalCounts(refreshKey = 0) {
  const journalRef = useRef<SegmentJournal | null>(null);
  const mountedRef = useRef(true);
  const [countsByClassroom, setCountsByClassroom] = useState<
    Record<string, ArchiveJournalCounts>
  >({});

  const ensureJournal = useCallback((): SegmentJournal => {
    if (!journalRef.current) {
      journalRef.current = createSegmentJournal();
    }
    return journalRef.current;
  }, []);

  const refreshCounts = useCallback(async () => {
    try {
      const journal = ensureJournal();
      const [pending, quarantined] = await Promise.all([
        journal.listAllPending(),
        journal.listAllQuarantined(),
      ]);
      if (!mountedRef.current) return;
      setCountsByClassroom(summarizeArchiveJournalCounts(pending, quarantined));
    } catch {
      if (mountedRef.current) {
        setCountsByClassroom({});
      }
    }
  }, [ensureJournal]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      journalRef.current?.close();
      journalRef.current = null;
    };
  }, []);

  useEffect(() => {
    let active = true;
    const journal = ensureJournal();
    void Promise.all([
      journal.listAllPending(),
      journal.listAllQuarantined(),
    ])
      .then(([pending, quarantined]) => {
        if (!active || !mountedRef.current) return;
        setCountsByClassroom(
          summarizeArchiveJournalCounts(pending, quarantined),
        );
      })
      .catch(() => {
        if (!active || !mountedRef.current) return;
        setCountsByClassroom({});
      });
    return () => {
      active = false;
    };
  }, [ensureJournal, refreshKey]);

  const mergeForExport = useCallback(
    async (
      classroomId: string,
      serverSegments: Segment[],
      retiredSegmentIds?: readonly string[],
    ): Promise<Segment[]> => {
      try {
        const journal = ensureJournal();
        return await hydrateClassroomJournalForExport(
          journal,
          classroomId,
          serverSegments,
          retiredSegmentIds,
        );
      } catch {
        return serverSegments;
      }
    },
    [ensureJournal],
  );

  return {
    countsByClassroom,
    refreshCounts,
    mergeForExport,
  };
}
