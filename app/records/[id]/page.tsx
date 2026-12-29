"use client";
import {
  useCallback,
  useState,
  useEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
} from "react";
import { useParams } from "next/navigation";
import Link from "@/components/classroom-link";
import {
  Bookmark,
  Download,
  Loader2,
  MessageSquare,
  Mic,
  BookOpen,
  Sparkles,
} from "lucide-react";
import { Switch } from "@/components/ui/switch";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { ClassroomExportDialog } from "@/components/classroom-export-dialog";
import { ConnectionSettings } from "@/components/connection-settings";
import { CopyTranscriptButton } from "@/components/copy-transcript-button";
import { InlineTitleRename } from "@/components/inline-title-rename";
import { McpSummaryDialog } from "@/components/mcp-summary-dialog";
import {
  NotesEditor,
  type NotesMatchSelection,
} from "@/components/notes-editor";
import { RecoveryBanner } from "@/components/recovery-banner";
import {
  MissingAudioPrompt,
  RecordAudioPlayer,
} from "@/components/record-audio-player";
import { RecordsShell } from "@/components/records-shell";
import { SummaryCard } from "@/components/summary-card";
import { SummaryActionControls } from "@/components/summary-panel-actions";
import { LectureChatContainer } from "@/components/lecture-chat-container";
import { collectSummaryMarkdownTimestampOffsets } from "@/lib/summary-markdown";
import {
  TranscriptSearchBar,
  type TranscriptSearchPanelCount,
} from "@/components/transcript-search-bar";
import { useNotesAutosave } from "@/hooks/use-notes-autosave";
import {
  mergeClassroomPreservingSpeakers,
  SpeakerLabelRenameQueue,
} from "@/lib/classroom-types";
import { useRecordAudioPlayer } from "@/hooks/use-record-audio-player";
import { useClassroomSummary } from "@/hooks/use-classroom-summary";
import { useSegmentEditor } from "@/hooks/use-segment-editor";
import { initialSettings, type Settings } from "@/hooks/use-classroom";
import {
  applyLocalSegmentEdit,
  applyOptimisticSegmentEdit,
  revertOptimisticSegmentEdit,
  type SegmentEditOptimisticPatch,
  type SegmentEditPatchResult,
} from "@/lib/segment-edit";
import {
  clearConnectionSettings,
  readConnectionSettings,
  saveConnectionSettings,
} from "@/lib/connection-preferences";
import {
  TranscriptList,
  type TranscriptScrollTarget,
} from "@/components/transcript-list";
import {
  api,
  readFullClassroom,
  downloadClassroom,
  refreshClassroomIfStale,
  isAuthRecoveryError,
  toRecoveryError,
  type ClassroomExportData,
  type RecoveryError,
} from "@/lib/classroom-client";
import { nextLocalSegmentsRevision } from "@/lib/classroom-polling";
import {
  applyPendingBookmarkEdits,
  createSegmentJournal,
  journalKey,
  type PendingBookmarkEntry,
  type SegmentJournal,
} from "@/lib/segment-journal";
import {
  ClassroomExportController,
  type ExportDeliveryHandler,
} from "@/lib/export-recovery";
import { reauthenticateInline } from "@/lib/reauth";
import { displaySegments } from "@/lib/semantic-translation";
import {
  buildDetailSearchMatches,
  buildNotesDetailMatches,
  buildSummaryDetailMatches,
  buildTranscriptDetailMatches,
  combineDetailSearchMatches,
  findNearestDisplaySegmentByTimestamp,
  findTextMatchRanges,
  parseRecordDetailSearchParams,
  resolveInitialDetailMatchIndex,
  type DetailSearchMatch,
  type DetailSearchPanel,
} from "@/lib/transcript-search";
import {
  EMPTY_SPEAKER_LABELS,
  deserializeAvailableSpeakers,
  serializeAvailableSpeakers,
  type Classroom,
  type ClassroomData,
  type SearchMatchSource,
  type Segment,
  type SpeakerLabels,
} from "@/lib/classroom-types";
export default function RecordDetail() {
  const { id } = useParams<{ id: string }>();
  const [initialSearchParams, setInitialSearchParams] = useState<{
    query: string;
    timestampMs: number | null;
    source: SearchMatchSource | null;
    returnTo: string | null;
  }>({ query: "", timestampMs: null, source: null, returnTo: null });
  const [data, setData] = useState<ClassroomData | null>(null),
    [loading, setLoading] = useState(true),
    [loadingMore, setLoadingMore] = useState(false),
    [error, setError] = useState<RecoveryError | null>(null),
    [dismissedNotesError, setDismissedNotesError] =
      useState<RecoveryError | null>(null),
    [reauthenticating, setReauthenticating] = useState(false),
    [reloadSeq, setReloadSeq] = useState(0),
    [translation, setTranslation] = useState(true),
    [searchQuery, setSearchQuery] = useState(""),
    [matchIndex, setMatchIndex] = useState(0),
    [summaryScrollSeq, setSummaryScrollSeq] = useState(0),
    [notesMatchRange, setNotesMatchRange] =
      useState<NotesMatchSelection | null>(null),
    [highlightedSegmentId, setHighlightedSegmentId] = useState<string | null>(
      null,
    ),
    [activeTimestampMs, setActiveTimestampMs] = useState<number | null>(null),
    [scrollTarget, setScrollTarget] = useState<TranscriptScrollTarget | null>(
      null,
    ),
    [bookmarksOnly, setBookmarksOnly] = useState(false),
    [mcpOpen, setMcpOpen] = useState(false),
    [exportDialog, setExportDialog] = useState<{
      classroomId: string | null;
      data: ClassroomExportData | null;
      partial?: boolean;
      stale?: boolean;
    }>({ classroomId: null, data: null }),
    [settingsOpen, setSettingsOpen] = useState(false),
    [summarySettingsIntent, setSummarySettingsIntent] = useState(false),
    [settings, setSettingsState] = useState<Settings>(initialSettings),
    [configured, setConfigured] = useState({ gemini: false, deepseek: false });
  useEffect(() => {
    const abort = new AbortController();
    void Promise.resolve().then(() => {
      if (abort.signal.aborted) return;
      try {
        setSettingsState(readConnectionSettings(localStorage, initialSettings));
      } catch {
        // Ignore storage read errors when localStorage is unavailable.
      }
    });
    void fetch("/api/config", { signal: abort.signal })
      .then((r) => (r.ok ? r.json() : null))
      .then((cfg) => {
        if (!abort.signal.aborted && cfg) {
          setConfigured(cfg as { gemini: boolean; deepseek: boolean });
        }
      })
      .catch(() => {});
    return () => abort.abort();
  }, []);
  const archiveScrollRef = useRef<HTMLDivElement>(null);
  const summaryTitleRefs = useRef<Map<string, HTMLHeadingElement>>(new Map());
  const notesLoadedIdRef = useRef<string | null>(null);
  const revisionRef = useRef<number>(0);
  const segmentsRevisionRef = useRef<number>(0);
  const speakerLabelsRevisionRef = useRef<number>(0);
  const speakerLabelQueueRef = useRef<SpeakerLabelRenameQueue | null>(null);
  const speakerAssignSeqRef = useRef(0);
  const speakerAssignTokenBySegRef = useRef(new Map<string, number>());
  const confirmedSpeakerBySegRef = useRef(new Map<string, string | null>());
  const inFlightSpeakerTargetsRef = useRef(new Set<string>());
  const pendingSpeakerAssignmentsRef = useRef(
    new Map<
      string,
      {
        classroomId: string;
        anchorId: string;
        targetIds: string[];
        speaker: string | null;
        token: number;
      }
    >(),
  );
  const flushPendingArchiveSpeakerRef = useRef<
    (classroomId?: string) => Promise<void>
  >(async () => {});
  const journalRef = useRef<SegmentJournal | null>(null);
  const bookmarkToggleSeqRef = useRef(0);
  const bookmarkToggleTokenBySegRef = useRef(new Map<string, number>());
  const confirmedBookmarkBySegRef = useRef(new Map<string, boolean>());
  const inFlightBookmarkTargetsRef = useRef(new Set<string>());
  const bookmarkJournalWriteKeysRef = useRef(new Map<string, number>());
  const pendingBookmarkTogglesRef = useRef(
    new Map<string, PendingBookmarkEntry>(),
  );
  const bookmarkPatchInFlightRef = useRef(new Set<Promise<boolean>>());
  const flushPendingArchiveBookmarkRef = useRef<
    (classroomId?: string) => Promise<boolean>
  >(async () => true);

  const getJournal = useCallback(() => {
    if (!journalRef.current) {
      journalRef.current = createSegmentJournal();
    }
    return journalRef.current;
  }, []);

  useEffect(() => {
    return () => {
      journalRef.current?.close();
      journalRef.current = null;
    };
  }, []);

  const overlayPendingArchiveBookmarks = useCallback(
    (classroomId: string, segments: Segment[]): Segment[] => {
      const pending = [...pendingBookmarkTogglesRef.current.values()].filter(
        (entry) => entry.classroomId === classroomId,
      );
      if (!pending.length) return segments;
      const targetedIds = new Set<string>();
      for (const entry of pending) {
        targetedIds.add(entry.anchorId);
        for (const targetId of entry.targetIds) {
          targetedIds.add(targetId);
        }
      }
      for (const row of segments) {
        if (!targetedIds.has(row.id)) continue;
        const segKey = `${classroomId}:${row.id}`;
        if (!confirmedBookmarkBySegRef.current.has(segKey)) {
          confirmedBookmarkBySegRef.current.set(segKey, Boolean(row.bookmarked));
        }
      }
      return applyPendingBookmarkEdits(segments, pending);
    },
    [],
  );
  const exportAbortRef = useRef<AbortController | null>(null);
  const [exportController] = useState(
    () => new ClassroomExportController({ initialScopeId: id }),
  );
  const exportState = useSyncExternalStore(
    exportController.subscribe,
    exportController.getSnapshot,
    exportController.getSnapshot,
  );
  const exporting = exportState.exporting;
  const exportError = exportState.error;
  useEffect(() => {
    exportAbortRef.current?.abort();
    exportAbortRef.current = null;
    exportController.setScope(id);
    return () => {
      exportAbortRef.current?.abort();
      exportAbortRef.current = null;
      exportController.setScope(null);
    };
  }, [exportController, id]);
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const scrollSeqRef = useRef(0);
  const summaryScrollSeqRef = useRef(0);
  const notesMatchSeqRef = useRef(0);
  const deepLinkRef = useRef<{
    classroomId: string | null;
    timestampMs: number | null;
    query: string;
    source: SearchMatchSource | null;
    applied: boolean;
  }>({
    classroomId: null,
    timestampMs: null,
    query: "",
    source: null,
    applied: false,
  });
  const notes = useNotesAutosave({
    onSaved: (saved) => {
      revisionRef.current = saved.revision;
      const hasPendingSpeakers = Boolean(
        speakerLabelQueueRef.current?.hasPending(saved.id),
      );
      speakerLabelsRevisionRef.current = Math.max(
        speakerLabelsRevisionRef.current,
        saved.speaker_labels_revision ?? 0,
      );
      if (!hasPendingSpeakers) {
        speakerLabelQueueRef.current?.syncClassroom(saved);
      }
      setData((prev) => {
        if (!prev || prev.classroom.id !== saved.id) return prev;
        return {
          ...prev,
          classroom: mergeClassroomPreservingSpeakers(
            prev.classroom,
            saved,
            hasPendingSpeakers,
          ),
        };
      });
    },
    onConflictLoaded: (latest) => {
      revisionRef.current = latest.classroom.revision;
      const hasPendingSpeakers = Boolean(
        speakerLabelQueueRef.current?.hasPending(latest.classroom.id),
      );
      speakerLabelsRevisionRef.current = Math.max(
        speakerLabelsRevisionRef.current,
        latest.classroom.speaker_labels_revision ?? 0,
      );
      if (!hasPendingSpeakers) {
        speakerLabelQueueRef.current?.syncClassroom(latest.classroom);
      }
      setData((prev) => {
        if (!prev || prev.classroom.id !== latest.classroom.id) return prev;
        return {
          ...prev,
          classroom: mergeClassroomPreservingSpeakers(
            prev.classroom,
            latest.classroom,
            hasPendingSpeakers,
          ),
          analyses: latest.analyses,
        };
      });
    },
  });
  const {
    loadClassroom: loadNotesForClassroom,
    hasPendingWork,
  } = notes;
  const summaryDisabledReason = !data
    ? "课堂加载完成后即可生成总结。"
    : data.segments.length === 0
      ? "这堂课还没有已保存的转写内容，无法生成总结。"
      : null;
  const summary = useClassroomSummary({
    classroomId: data?.classroom.id,
    canGenerate: summaryDisabledReason === null,
    settings,
    configured,
    onBeforeGenerate: () => notes.flush(),
    onAnalysisSaved: (analysis) => {
      setData((prev) =>
        prev
          ? {
              ...prev,
              analyses: [
                analysis,
                ...prev.analyses.filter((item) => item.id !== analysis.id),
              ],
            }
          : prev,
      );
    },
  });
  const chatDisabledReason = !data
    ? "课堂加载完成后即可提问。"
    : data.segments.length === 0
      ? "这堂课还没有已保存的转写内容，暂时无法进行 AI 问答。"
      : null;
  const notesFlushRef = useRef(notes.flush);
  useEffect(() => {
    notesFlushRef.current = notes.flush;
  }, [notes.flush]);
  const handleChatBeforeSend = useCallback(() => notesFlushRef.current(), []);
  const notesSectionRef = useRef<HTMLElement>(null);
  const revealNotesSection = useCallback(() => {
    const section = notesSectionRef.current;
    if (!section) return;
    if (typeof section.scrollIntoView === "function") {
      section.scrollIntoView({ behavior: "smooth", block: "start" });
    }
    const textarea = section.querySelector("textarea");
    if (textarea && typeof textarea.focus === "function") {
      textarea.focus({ preventScroll: true });
    }
  }, []);
  const triggerRowHighlight = useCallback(
    (segmentId: string, timestampMs: number | null) => {
      setActiveTimestampMs(timestampMs);
      setHighlightedSegmentId(segmentId);
      scrollSeqRef.current += 1;
      setScrollTarget({ segmentId, seq: scrollSeqRef.current });
      if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
      highlightTimerRef.current = setTimeout(() => {
        setHighlightedSegmentId(null);
        setActiveTimestampMs(null);
        highlightTimerRef.current = null;
      }, 3500);
    },
    [],
  );
  const bookmarksOnlyRef = useRef(bookmarksOnly);
  const bookmarkedSegmentIdsRef = useRef<Set<string>>(new Set());
  const dataRef = useRef<ClassroomData | null>(null);
  const activeTimestampMsRef = useRef<number | null>(activeTimestampMs);
  const highlightedSegmentIdRef = useRef<string | null>(highlightedSegmentId);
  const visibleSegmentsRef = useRef<Segment[]>([]);
  const activateDetailMatch = useCallback(
    (match: DetailSearchMatch) => {
      if (match.panel === "transcript") {
        if (
          bookmarksOnlyRef.current &&
          !bookmarkedSegmentIdsRef.current.has(match.segmentId)
        ) {
          setBookmarksOnly(false);
        }
        triggerRowHighlight(match.segmentId, null);
        return;
      }
      setHighlightedSegmentId(null);
      setActiveTimestampMs(null);
      if (match.panel === "summary") {
        summaryScrollSeqRef.current += 1;
        setSummaryScrollSeq(summaryScrollSeqRef.current);
        return;
      }
      notesMatchSeqRef.current += 1;
      setNotesMatchRange({
        start: match.start,
        end: match.end,
        seq: notesMatchSeqRef.current,
      });
    },
    [triggerRowHighlight],
  );
  useEffect(() => {
    let active = true;
    const parsed = parseRecordDetailSearchParams(window.location?.search ?? "");
    void Promise.resolve().then(() => {
      if (!active) return;
      setInitialSearchParams(parsed);
      setSearchQuery(parsed.query);
    });
    return () => {
      active = false;
    };
  }, [id]);
  useEffect(() => {
    const abort = new AbortController();
    if (deepLinkRef.current.classroomId !== id) {
      const parsed =
        typeof window !== "undefined"
          ? parseRecordDetailSearchParams(window.location?.search ?? "")
          : { query: "", timestampMs: null, source: null, returnTo: null };
      deepLinkRef.current = {
        classroomId: id,
        timestampMs: parsed.timestampMs,
        query: parsed.query,
        source: parsed.source,
        applied: parsed.timestampMs === null && !parsed.query,
      };
    }
    const tryApplyDeepLink = (
      loaded: ClassroomData,
      complete: boolean,
    ) => {
      const deepLink = deepLinkRef.current;
      if (deepLink.applied || deepLink.classroomId !== id) return;
      const segments = loaded.segments;
      const visSegments = segments.length ? displaySegments(segments) : [];
      const matchesResult = deepLink.query
        ? buildDetailSearchMatches({
            segments: visSegments,
            analyses: loaded.analyses,
            notes: loaded.classroom.notes,
            query: deepLink.query,
          })
        : null;

      if (
        deepLink.source === "summary" &&
        matchesResult &&
        matchesResult.firstIndexByPanel.summary >= 0
      ) {
        const idx = matchesResult.firstIndexByPanel.summary;
        deepLink.applied = true;
        setMatchIndex(idx);
        activateDetailMatch(matchesResult.matches[idx]);
        return;
      }

      if (
        deepLink.source === "notes" &&
        matchesResult &&
        matchesResult.firstIndexByPanel.notes >= 0
      ) {
        const idx = matchesResult.firstIndexByPanel.notes;
        deepLink.applied = true;
        setMatchIndex(idx);
        activateDetailMatch(matchesResult.matches[idx]);
        return;
      }

      if (deepLink.timestampMs !== null) {
        if (!visSegments.length) {
          if (complete) deepLink.applied = true;
          return;
        }
        const maxOffsetMs = segments[segments.length - 1]?.offset_ms ?? 0;
        if (!complete && maxOffsetMs < deepLink.timestampMs) return;
        const target = findNearestDisplaySegmentByTimestamp(
          segments,
          visSegments,
          deepLink.timestampMs,
        );
        deepLink.applied = true;
        if (!target) return;
        if (matchesResult) {
          const idx = resolveInitialDetailMatchIndex(matchesResult, {
            source: deepLink.source,
            timestampSegmentId: target.id,
          });
          if (idx >= 0) setMatchIndex(idx);
        }
        triggerRowHighlight(target.id, deepLink.timestampMs);
        return;
      }

      if (matchesResult) {
        const waitingForTranscript =
          !complete &&
          (deepLink.source === "english" || deepLink.source === "chinese") &&
          matchesResult.firstIndexByPanel.transcript < 0;
        if (waitingForTranscript) return;
        const idx = resolveInitialDetailMatchIndex(matchesResult, {
          source: deepLink.source,
        });
        if (idx >= 0) {
          deepLink.applied = true;
          setMatchIndex(idx);
          activateDetailMatch(matchesResult.matches[idx]);
        } else if (complete) {
          deepLink.applied = true;
        }
      } else if (complete) {
        deepLink.applied = true;
      }
    };
    void (async () => {
      try {
        const journal =
          journalRef.current ?? (journalRef.current = createSegmentJournal());
        const pendingRows = await journal
          .listPendingBookmarksForClassroom(id)
          .catch(() => [] as PendingBookmarkEntry[]);
        if (abort.signal.aborted) return;
        for (const entry of pendingRows) {
          if (entry.token > bookmarkToggleSeqRef.current) {
            bookmarkToggleSeqRef.current = entry.token;
          }
          const existing = pendingBookmarkTogglesRef.current.get(entry.key);
          if (!existing || existing.token < entry.token) {
            pendingBookmarkTogglesRef.current.set(entry.key, entry);
          }
          const ids = entry.targetIds.includes(entry.anchorId)
            ? entry.targetIds
            : [entry.anchorId, ...entry.targetIds];
          for (const segId of ids) {
            const segKey = `${entry.classroomId}:${segId}`;
            const prevToken =
              bookmarkToggleTokenBySegRef.current.get(segKey) ?? 0;
            if (entry.token > prevToken) {
              bookmarkToggleTokenBySegRef.current.set(segKey, entry.token);
            }
          }
        }
        const result = await readFullClassroom(id, abort.signal, {
          onProgress: (partial, { complete }) => {
            if (abort.signal.aborted) return;
            setLoading(false);
            setError(null);
            const isFirstForClassroom = notesLoadedIdRef.current !== id;
            if (isFirstForClassroom) {
              notesLoadedIdRef.current = id;
              revisionRef.current = partial.classroom.revision;
              segmentsRevisionRef.current =
                partial.classroom.segments_revision ?? 0;
              speakerLabelsRevisionRef.current =
                partial.classroom.speaker_labels_revision ?? 0;
              speakerLabelQueueRef.current?.syncClassroom(partial.classroom);
              loadNotesForClassroom(partial.classroom);
            }
            const overlaidPartialSegments = overlayPendingArchiveBookmarks(
              partial.classroom.id,
              partial.segments,
            );
            setData((prev) => {
              if (!prev || prev.classroom.id !== partial.classroom.id) {
                return { ...partial, segments: overlaidPartialSegments };
              }
              const segments =
                complete || partial.segments.length >= prev.segments.length
                  ? overlaidPartialSegments
                  : prev.segments;
              return {
                ...prev,
                segments,
                nextCursor: partial.nextCursor,
              };
            });
            setLoadingMore(!complete);
            tryApplyDeepLink(
              { ...partial, segments: overlaidPartialSegments },
              complete,
            );
          },
        });
        if (!abort.signal.aborted) {
          setLoading(false);
          setError(null);
          if (notesLoadedIdRef.current !== id) {
            notesLoadedIdRef.current = id;
            revisionRef.current = result.classroom.revision;
            speakerLabelsRevisionRef.current =
              result.classroom.speaker_labels_revision ?? 0;
            speakerLabelQueueRef.current?.syncClassroom(result.classroom);
            loadNotesForClassroom(result.classroom);
          }
          segmentsRevisionRef.current = result.classroom.segments_revision ?? 0;
          const overlaidResultSegments = overlayPendingArchiveBookmarks(
            result.classroom.id,
            result.segments,
          );
          setData((prev) =>
            prev && prev.classroom.id === result.classroom.id
              ? {
                  ...prev,
                  classroom: {
                    ...prev.classroom,
                    segments_revision:
                      result.classroom.segments_revision ??
                      prev.classroom.segments_revision ??
                      0,
                  },
                  segments: overlaidResultSegments,
                  nextCursor: null,
                }
              : { ...result, segments: overlaidResultSegments },
          );
          setLoadingMore(false);
          tryApplyDeepLink(
            { ...result, segments: overlaidResultSegments },
            true,
          );
          if (pendingBookmarkTogglesRef.current.size > 0) {
            void flushPendingArchiveBookmarkRef.current(result.classroom.id);
          }
        }
      } catch (e) {
        if (!abort.signal.aborted) {
          setLoading(false);
          setLoadingMore(false);
          setError(toRecoveryError(e));
        }
      }
    })();
    return () => abort.abort();
  }, [
    id,
    loadNotesForClassroom,
    reloadSeq,
    activateDetailMatch,
    triggerRowHighlight,
    overlayPendingArchiveBookmarks,
  ]);
  function retryLoad() {
    setError(null);
    if (data) {
      setLoadingMore(true);
    } else {
      setLoading(true);
    }
    setReloadSeq((n) => n + 1);
  }
  useEffect(() => {
    document.title = data?.classroom.title
      ? `${data.classroom.title} · LectureFlow`
      : "课堂详情 · LectureFlow";
  }, [data?.classroom.title]);
  const summaryLeaveBlockedReason =
    "正在生成课堂总结，请等待完成或停止后再离开当前页面。";
  const segmentEditLeaveBlockedReason =
    "有未保存的转写片段编辑，请先保存或按 Esc 取消后再离开当前页面。";
  const bookmarkLeaveBlockedReason =
    "有未同步的书签更改，请等待同步完成或恢复网络后再离开当前页面。";
  const rawSegments = data?.segments;
  const visibleSegments = useMemo(
    () => (rawSegments ? displaySegments(rawSegments) : []),
    [rawSegments],
  );
  const bookmarkedSegments = useMemo(
    () => visibleSegments.filter((seg) => Boolean(seg.bookmarked)),
    [visibleSegments],
  );
  useEffect(() => {
    bookmarksOnlyRef.current = bookmarksOnly;
  }, [bookmarksOnly]);
  useEffect(() => {
    bookmarkedSegmentIdsRef.current = new Set(
      bookmarkedSegments.map((seg) => seg.id),
    );
  }, [bookmarkedSegments]);
  useEffect(() => {
    dataRef.current = data;
  }, [data]);
  useEffect(() => {
    activeTimestampMsRef.current = activeTimestampMs;
  }, [activeTimestampMs]);
  useEffect(() => {
    highlightedSegmentIdRef.current = highlightedSegmentId;
  }, [highlightedSegmentId]);
  useEffect(() => {
    visibleSegmentsRef.current = visibleSegments;
  }, [visibleSegments]);
  const displayedTranscriptSegments = useMemo(
    () => (bookmarksOnly ? bookmarkedSegments : visibleSegments),
    [bookmarksOnly, bookmarkedSegments, visibleSegments],
  );

  const hasPendingArchiveBookmarkForSeg = useCallback(
    (classroomId: string, segId: string) => {
      for (const entry of pendingBookmarkTogglesRef.current.values()) {
        if (entry.classroomId === classroomId && entry.targetIds.includes(segId)) {
          return true;
        }
      }
      return false;
    },
    [],
  );

  const hasPendingBookmarkWork = useCallback(() => {
    for (const entry of pendingBookmarkTogglesRef.current.values()) {
      if (entry.classroomId === id) return true;
    }
    if (bookmarkPatchInFlightRef.current.size > 0) return true;
    const prefix = `${id}:`;
    for (const segKey of inFlightBookmarkTargetsRef.current) {
      if (segKey.startsWith(prefix)) return true;
    }
    return false;
  }, [id]);

  const runArchiveBookmarkPatch = useCallback(
    (entry: {
      classroomId: string;
      anchorId: string;
      targetIds: string[];
      bookmarked: boolean;
      token: number;
    }): Promise<boolean> => {
      const { classroomId, anchorId, targetIds, bookmarked, token } = entry;
      const pendingKey = journalKey(classroomId, anchorId);
      const targetIdSet = new Set(targetIds);
      const isRowCurrent = (rowId: string) =>
        bookmarkToggleTokenBySegRef.current.get(`${classroomId}:${rowId}`) ===
        token;
      const patchRowBookmark = (row: Segment, nextFlag: boolean): Segment => {
        if (nextFlag) {
          return row.bookmarked ? row : { ...row, bookmarked: true };
        }
        if (!row.bookmarked) return row;
        const rest = { ...row };
        delete rest.bookmarked;
        return rest;
      };
      const clearPendingIfMatchingToken = async () => {
        const queued = pendingBookmarkTogglesRef.current.get(pendingKey);
        if (queued && queued.token === token) {
          pendingBookmarkTogglesRef.current.delete(pendingKey);
        }
        await getJournal()
          .ackPendingBookmark(classroomId, anchorId, token)
          .catch(() => undefined);
      };
      const sendRequest = (expectedRev: number | undefined) =>
        api<SegmentEditPatchResult>(
          `/api/classrooms/${encodeURIComponent(classroomId)}/segments/${encodeURIComponent(anchorId)}`,
          {
            method: "PATCH",
            body: JSON.stringify({
              bookmarked,
              ...(expectedRev !== undefined
                ? { expected_segments_revision: expectedRev }
                : {}),
            }),
          },
        );
      for (const segId of targetIds) {
        inFlightBookmarkTargetsRef.current.add(`${classroomId}:${segId}`);
      }
      let succeeded = false;
      const task = (async () => {
        try {
          let res: SegmentEditPatchResult;
          const initialRev = segmentsRevisionRef.current;
          try {
            res = await sendRequest(initialRev);
          } catch (firstErr) {
            const firstStatus = (
              firstErr as { status?: number } | null | undefined
            )?.status;
            if (
              firstStatus === 409 &&
              targetIds.some((segId) => isRowCurrent(segId))
            ) {
              let refreshedRev: number | undefined;
              try {
                const refreshed = await readFullClassroom(classroomId);
                const fetchedRev = refreshed.classroom.segments_revision ?? 0;
                if (fetchedRev >= (segmentsRevisionRef.current ?? 0)) {
                  segmentsRevisionRef.current = fetchedRev;
                  refreshedRev = fetchedRev;
                  const overlaid = overlayPendingArchiveBookmarks(
                    classroomId,
                    refreshed.segments,
                  );
                  setData((prev) =>
                    prev && prev.classroom.id === classroomId
                      ? {
                          ...prev,
                          classroom: {
                            ...prev.classroom,
                            title: refreshed.classroom.title,
                            segments_revision: fetchedRev,
                          },
                          segments: overlaid,
                          analyses: refreshed.analyses,
                          nextCursor: null,
                        }
                      : prev,
                  );
                }
              } catch {
                // Fall back to unconditional bookmark retry if full refresh fails
              }
              try {
                res = await sendRequest(refreshedRev);
              } catch (secondErr) {
                const secondStatus = (
                  secondErr as { status?: number } | null | undefined
                )?.status;
                if (
                  secondStatus === 409 &&
                  refreshedRev !== undefined &&
                  targetIds.some((segId) => isRowCurrent(segId))
                ) {
                  res = await sendRequest(undefined);
                } else {
                  throw secondErr;
                }
              }
            } else {
              throw firstErr;
            }
          }
          if (typeof res.segments_revision === "number") {
            segmentsRevisionRef.current = res.segments_revision;
          }
          const savedBookmarked = Boolean(res.segment.bookmarked);
          for (const segId of targetIds) {
            confirmedBookmarkBySegRef.current.set(
              `${classroomId}:${segId}`,
              savedBookmarked,
            );
          }
          await clearPendingIfMatchingToken();
          setData((prev) => {
            if (!prev || prev.classroom.id !== classroomId) return prev;
            return {
              ...prev,
              classroom: {
                ...prev.classroom,
                segments_revision:
                  typeof res.segments_revision === "number"
                    ? res.segments_revision
                    : prev.classroom.segments_revision,
              },
              segments: prev.segments.map((row) => {
                if (!targetIdSet.has(row.id) || !isRowCurrent(row.id))
                  return row;
                return patchRowBookmark(row, savedBookmarked);
              }),
            };
          });
          succeeded = true;
          return true;
        } catch (e) {
          const status = (e as { status?: unknown } | null | undefined)?.status;
          const isTransient =
            typeof status !== "number" ||
            status === 0 ||
            status === 401 ||
            status === 408 ||
            status === 429 ||
            status >= 500;
          if (isTransient) {
            setError(toRecoveryError(e));
            return false;
          }
          await clearPendingIfMatchingToken();
          const rollbackFlags = new Map<string, boolean>();
          for (const segId of targetIds) {
            const segKey = `${classroomId}:${segId}`;
            if (confirmedBookmarkBySegRef.current.has(segKey)) {
              rollbackFlags.set(
                segId,
                Boolean(confirmedBookmarkBySegRef.current.get(segKey)),
              );
            }
          }
          setData((prev) => {
            if (!prev || prev.classroom.id !== classroomId) return prev;
            let changed = false;
            const nextSegments = prev.segments.map((row) => {
              if (
                !targetIdSet.has(row.id) ||
                !isRowCurrent(row.id) ||
                !rollbackFlags.has(row.id)
              ) {
                return row;
              }
              const reverted = patchRowBookmark(
                row,
                Boolean(rollbackFlags.get(row.id)),
              );
              if (reverted !== row) changed = true;
              return reverted;
            });
            return changed ? { ...prev, segments: nextSegments } : prev;
          });
          setError(toRecoveryError(e));
          return false;
        } finally {
          for (const segId of targetIds) {
            inFlightBookmarkTargetsRef.current.delete(`${classroomId}:${segId}`);
          }
          for (const segId of targetIds) {
            const segKey = `${classroomId}:${segId}`;
            if (
              !inFlightBookmarkTargetsRef.current.has(segKey) &&
              !hasPendingArchiveBookmarkForSeg(classroomId, segId)
            ) {
              confirmedBookmarkBySegRef.current.delete(segKey);
            }
          }
          const hasOtherRunnable = [
            ...pendingBookmarkTogglesRef.current.entries(),
          ].some(
            ([key, pendingEntry]) =>
              pendingEntry.classroomId === classroomId &&
              (succeeded ||
                key !== pendingKey ||
                pendingEntry.token !== token),
          );
          if (hasOtherRunnable) {
            void flushPendingArchiveBookmarkRef.current(classroomId);
          }
        }
      })().finally(() => {
        bookmarkPatchInFlightRef.current.delete(task);
      });
      bookmarkPatchInFlightRef.current.add(task);
      return task;
    },
    [
      getJournal,
      hasPendingArchiveBookmarkForSeg,
      overlayPendingArchiveBookmarks,
    ],
  );

  const flushPendingArchiveBookmark = useCallback(
    async (classroomId?: string): Promise<boolean> => {
      const attemptedTokens = new Map<string, number>();
      let allSucceeded = true;
      while (true) {
        const launched: Promise<boolean>[] = [];
        for (const [key, entry] of [...pendingBookmarkTogglesRef.current]) {
          if (classroomId && entry.classroomId !== classroomId) continue;
          if (bookmarkJournalWriteKeysRef.current.has(key)) continue;
          if (attemptedTokens.get(key) === entry.token) continue;
          const hasInFlight = entry.targetIds.some((segId) =>
            inFlightBookmarkTargetsRef.current.has(
              `${entry.classroomId}:${segId}`,
            ),
          );
          if (hasInFlight) continue;
          const stillCurrent = entry.targetIds.some(
            (segId) =>
              bookmarkToggleTokenBySegRef.current.get(
                `${entry.classroomId}:${segId}`,
              ) === entry.token,
          );
          if (!stillCurrent) {
            pendingBookmarkTogglesRef.current.delete(key);
            void getJournal()
              .ackPendingBookmark(entry.classroomId, entry.anchorId, entry.token)
              .catch(() => undefined);
            for (const segId of entry.targetIds) {
              const segKey = `${entry.classroomId}:${segId}`;
              if (
                !inFlightBookmarkTargetsRef.current.has(segKey) &&
                !hasPendingArchiveBookmarkForSeg(entry.classroomId, segId)
              ) {
                confirmedBookmarkBySegRef.current.delete(segKey);
              }
            }
            continue;
          }
          attemptedTokens.set(key, entry.token);
          launched.push(runArchiveBookmarkPatch(entry));
        }
        const inFlight = [...bookmarkPatchInFlightRef.current];
        if (!launched.length && !inFlight.length) break;
        const settled = await Promise.allSettled([
          ...new Set([...launched, ...inFlight]),
        ]);
        for (const outcome of settled) {
          if (outcome.status === "rejected" || outcome.value === false) {
            allSucceeded = false;
          }
        }
        const hasRunnablePending = [
          ...pendingBookmarkTogglesRef.current.entries(),
        ].some(
          ([key, entry]) =>
            (!classroomId || entry.classroomId === classroomId) &&
            !bookmarkJournalWriteKeysRef.current.has(key) &&
            attemptedTokens.get(key) !== entry.token &&
            !entry.targetIds.some((segId) =>
              inFlightBookmarkTargetsRef.current.has(
                `${entry.classroomId}:${segId}`,
              ),
            ),
        );
        if (
          !hasRunnablePending &&
          bookmarkPatchInFlightRef.current.size === 0
        ) {
          break;
        }
      }
      const hasRemainingPending = [
        ...pendingBookmarkTogglesRef.current.values(),
      ].some((entry) => !classroomId || entry.classroomId === classroomId);
      return allSucceeded && !hasRemainingPending;
    },
    [getJournal, hasPendingArchiveBookmarkForSeg, runArchiveBookmarkPatch],
  );

  useEffect(() => {
    flushPendingArchiveBookmarkRef.current = flushPendingArchiveBookmark;
  }, [flushPendingArchiveBookmark]);

  useEffect(() => {
    const timer = setInterval(() => {
      if (pendingBookmarkTogglesRef.current.size > 0) {
        void flushPendingArchiveBookmarkRef.current(id);
      }
    }, 4000);
    const handleOnline = () => {
      if (pendingBookmarkTogglesRef.current.size > 0) {
        void flushPendingArchiveBookmarkRef.current(id);
      }
    };
    window.addEventListener("online", handleOnline);
    return () => {
      clearInterval(timer);
      window.removeEventListener("online", handleOnline);
    };
  }, [id]);

  const handleToggleBookmark = useCallback(
    async (segment: Segment, nextBookmarked: boolean) => {
      const currentData = dataRef.current;
      if (!currentData) return;
      const classroomId = currentData.classroom.id;
      const targetIds = [
        ...new Set<string>([segment.id, ...(segment.translation_group ?? [])]),
      ];
      const targetIdSet = new Set(targetIds);
      const token = ++bookmarkToggleSeqRef.current;
      for (const segId of targetIds) {
        bookmarkToggleTokenBySegRef.current.set(`${classroomId}:${segId}`, token);
      }
      for (const row of currentData.segments) {
        if (!targetIdSet.has(row.id)) continue;
        const segKey = `${classroomId}:${row.id}`;
        if (!confirmedBookmarkBySegRef.current.has(segKey)) {
          confirmedBookmarkBySegRef.current.set(segKey, Boolean(row.bookmarked));
        }
      }
      const patchRowBookmark = (row: Segment, nextFlag: boolean): Segment => {
        if (nextFlag) {
          return row.bookmarked ? row : { ...row, bookmarked: true };
        }
        if (!row.bookmarked) return row;
        const rest = { ...row };
        delete rest.bookmarked;
        return rest;
      };
      setData((prev) => {
        if (!prev || prev.classroom.id !== classroomId) return prev;
        return {
          ...prev,
          segments: prev.segments.map((row) => {
            if (!targetIdSet.has(row.id)) return row;
            return patchRowBookmark(row, nextBookmarked);
          }),
        };
      });
      const journal =
        journalRef.current ?? (journalRef.current = createSegmentJournal());
      for (const [key, existing] of [...pendingBookmarkTogglesRef.current]) {
        if (existing.classroomId !== classroomId) continue;
        if (
          existing.targetIds.some((segId) => targetIdSet.has(segId)) &&
          !existing.targetIds.some(
            (segId) =>
              bookmarkToggleTokenBySegRef.current.get(
                `${classroomId}:${segId}`,
              ) === existing.token,
          )
        ) {
          pendingBookmarkTogglesRef.current.delete(key);
          void journal
            .ackPendingBookmark(
              existing.classroomId,
              existing.anchorId,
              existing.token,
            )
            .catch(() => undefined);
        }
      }
      const pendingKey = journalKey(classroomId, segment.id);
      const pendingEntry: PendingBookmarkEntry = {
        key: pendingKey,
        classroomId,
        anchorId: segment.id,
        targetIds,
        bookmarked: nextBookmarked,
        token,
        updatedAt: Date.now(),
      };
      pendingBookmarkTogglesRef.current.set(pendingKey, pendingEntry);
      bookmarkJournalWriteKeysRef.current.set(pendingKey, token);
      try {
        await journal.putPendingBookmark(pendingEntry).catch(() => undefined);
      } finally {
        if (bookmarkJournalWriteKeysRef.current.get(pendingKey) === token) {
          bookmarkJournalWriteKeysRef.current.delete(pendingKey);
        }
      }
      const stillCurrent = targetIds.some(
        (segId) =>
          bookmarkToggleTokenBySegRef.current.get(`${classroomId}:${segId}`) ===
          token,
      );
      if (!stillCurrent) return;
      const hasInFlight = targetIds.some((segId) =>
        inFlightBookmarkTargetsRef.current.has(`${classroomId}:${segId}`),
      );
      if (hasInFlight) {
        return;
      }
      await runArchiveBookmarkPatch({
        classroomId,
        anchorId: segment.id,
        targetIds,
        bookmarked: nextBookmarked,
        token,
      });
    },
    [runArchiveBookmarkPatch],
  );
  const speakerLabels: SpeakerLabels = useMemo(
    () => data?.classroom.speaker_labels ?? EMPTY_SPEAKER_LABELS,
    [data?.classroom.speaker_labels],
  );
  const availableSpeakersKey = useMemo(
    () => serializeAvailableSpeakers(rawSegments, speakerLabels),
    [rawSegments, speakerLabels],
  );
  const availableSpeakers = useMemo(
    () => deserializeAvailableSpeakers(availableSpeakersKey),
    [availableSpeakersKey],
  );
  const hasPendingArchiveSpeakerForSeg = useCallback(
    (classroomId: string, segId: string) => {
      for (const entry of pendingSpeakerAssignmentsRef.current.values()) {
        if (entry.classroomId === classroomId && entry.targetIds.includes(segId)) {
          return true;
        }
      }
      return false;
    },
    [],
  );

  const runArchiveSpeakerPatch = useCallback(
    async (entry: {
      classroomId: string;
      anchorId: string;
      targetIds: string[];
      speaker: string | null;
      token: number;
    }) => {
      const { classroomId, anchorId, targetIds, speaker, token } = entry;
      const targetIdSet = new Set(targetIds);
      const isRowCurrent = (rowId: string) =>
        speakerAssignTokenBySegRef.current.get(`${classroomId}:${rowId}`) ===
        token;
      const patchRowSpeaker = (
        row: Segment,
        nextSpeaker: string | null | undefined,
      ): Segment => {
        const cleaned = nextSpeaker?.trim() || null;
        if (cleaned) {
          return row.speaker === cleaned ? row : { ...row, speaker: cleaned };
        }
        if (row.speaker === undefined) return row;
        const rest = { ...row };
        delete rest.speaker;
        return rest;
      };
      for (const segId of targetIds) {
        inFlightSpeakerTargetsRef.current.add(`${classroomId}:${segId}`);
      }
      try {
        const resp = await fetch(
          `/api/classrooms/${encodeURIComponent(classroomId)}/segments/${encodeURIComponent(anchorId)}`,
          {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              speaker,
              expected_segments_revision: segmentsRevisionRef.current,
            }),
          },
        );
        const body = (await resp.json().catch(() => ({}))) as Record<
          string,
          unknown
        >;
        if (!resp.ok) {
          throw Object.assign(
            new Error(
              typeof body.error === "string" ? body.error : "更新发言人失败。",
            ),
            {
              status: resp.status,
              code: typeof body.code === "string" ? body.code : undefined,
            },
          );
        }
        const res = body as unknown as SegmentEditPatchResult;
        segmentsRevisionRef.current = res.segments_revision;
        const savedSpeaker = res.segment.speaker?.trim() || null;
        for (const segId of targetIds) {
          confirmedSpeakerBySegRef.current.set(
            `${classroomId}:${segId}`,
            savedSpeaker,
          );
        }
        setData((prev) => {
          if (!prev || prev.classroom.id !== classroomId) return prev;
          return {
            ...prev,
            classroom: {
              ...prev.classroom,
              segments_revision: res.segments_revision,
            },
            segments: prev.segments.map((row) => {
              if (!targetIdSet.has(row.id) || !isRowCurrent(row.id)) return row;
              return patchRowSpeaker(row, savedSpeaker);
            }),
          };
        });
      } catch (e) {
        const rollbackSpeakers = new Map<string, string | null>();
        for (const segId of targetIds) {
          const segKey = `${classroomId}:${segId}`;
          if (confirmedSpeakerBySegRef.current.has(segKey)) {
            rollbackSpeakers.set(
              segId,
              confirmedSpeakerBySegRef.current.get(segKey) ?? null,
            );
          }
        }
        setData((prev) => {
          if (!prev || prev.classroom.id !== classroomId) return prev;
          let changed = false;
          const nextSegments = prev.segments.map((row) => {
            if (
              !targetIdSet.has(row.id) ||
              !isRowCurrent(row.id) ||
              !rollbackSpeakers.has(row.id)
            ) {
              return row;
            }
            const reverted = patchRowSpeaker(row, rollbackSpeakers.get(row.id));
            if (reverted !== row) changed = true;
            return reverted;
          });
          return changed ? { ...prev, segments: nextSegments } : prev;
        });
        setError(toRecoveryError(e));
        throw e;
      } finally {
        for (const segId of targetIds) {
          inFlightSpeakerTargetsRef.current.delete(`${classroomId}:${segId}`);
        }
        for (const segId of targetIds) {
          const segKey = `${classroomId}:${segId}`;
          if (
            !inFlightSpeakerTargetsRef.current.has(segKey) &&
            !hasPendingArchiveSpeakerForSeg(classroomId, segId)
          ) {
            confirmedSpeakerBySegRef.current.delete(segKey);
          }
        }
        if (pendingSpeakerAssignmentsRef.current.size > 0) {
          void flushPendingArchiveSpeakerRef.current(classroomId);
        }
      }
    },
    [hasPendingArchiveSpeakerForSeg],
  );

  const flushPendingArchiveSpeaker = useCallback(
    async (classroomId?: string) => {
      const launched: Promise<void>[] = [];
      for (const [key, entry] of [...pendingSpeakerAssignmentsRef.current]) {
        if (classroomId && entry.classroomId !== classroomId) continue;
        const hasInFlightTarget = entry.targetIds.some((segId) =>
          inFlightSpeakerTargetsRef.current.has(`${entry.classroomId}:${segId}`),
        );
        if (hasInFlightTarget) continue;
        pendingSpeakerAssignmentsRef.current.delete(key);
        const stillCurrent = entry.targetIds.some(
          (segId) =>
            speakerAssignTokenBySegRef.current.get(
              `${entry.classroomId}:${segId}`,
            ) === entry.token,
        );
        if (!stillCurrent) {
          for (const segId of entry.targetIds) {
            const segKey = `${entry.classroomId}:${segId}`;
            if (
              !inFlightSpeakerTargetsRef.current.has(segKey) &&
              !hasPendingArchiveSpeakerForSeg(entry.classroomId, segId)
            ) {
              confirmedSpeakerBySegRef.current.delete(segKey);
            }
          }
          continue;
        }
        launched.push(runArchiveSpeakerPatch(entry));
      }
      if (launched.length) {
        await Promise.allSettled(launched);
      }
    },
    [hasPendingArchiveSpeakerForSeg, runArchiveSpeakerPatch],
  );
  useEffect(() => {
    flushPendingArchiveSpeakerRef.current = flushPendingArchiveSpeaker;
  }, [flushPendingArchiveSpeaker]);

  const handleAssignSpeaker = useCallback(
    async (segment: Segment, speaker: string | null) => {
      if (!data) return;
      const classroomId = data.classroom.id;
      const normalized = speaker?.trim() || null;
      const targetIds = [
        ...new Set<string>([segment.id, ...(segment.translation_group ?? [])]),
      ];
      const targetIdSet = new Set(targetIds);
      const token = ++speakerAssignSeqRef.current;
      for (const segId of targetIds) {
        speakerAssignTokenBySegRef.current.set(`${classroomId}:${segId}`, token);
      }
      for (const row of data.segments) {
        if (!targetIdSet.has(row.id)) continue;
        const segKey = `${classroomId}:${row.id}`;
        if (!confirmedSpeakerBySegRef.current.has(segKey)) {
          confirmedSpeakerBySegRef.current.set(
            segKey,
            row.speaker?.trim() || null,
          );
        }
      }
      const patchRowSpeaker = (
        row: Segment,
        nextSpeaker: string | null | undefined,
      ): Segment => {
        const cleaned = nextSpeaker?.trim() || null;
        if (cleaned) {
          return row.speaker === cleaned ? row : { ...row, speaker: cleaned };
        }
        if (row.speaker === undefined) return row;
        const rest = { ...row };
        delete rest.speaker;
        return rest;
      };
      setData((prev) => {
        if (!prev || prev.classroom.id !== classroomId) return prev;
        return {
          ...prev,
          segments: prev.segments.map((row) => {
            if (!targetIdSet.has(row.id)) return row;
            return patchRowSpeaker(row, normalized);
          }),
        };
      });
      for (const [key, existing] of [...pendingSpeakerAssignmentsRef.current]) {
        if (existing.classroomId !== classroomId) continue;
        if (
          existing.targetIds.some((segId) => targetIdSet.has(segId)) &&
          !existing.targetIds.some(
            (segId) =>
              speakerAssignTokenBySegRef.current.get(
                `${classroomId}:${segId}`,
              ) === existing.token,
          )
        ) {
          pendingSpeakerAssignmentsRef.current.delete(key);
        }
      }
      const hasInFlightTarget = targetIds.some((segId) =>
        inFlightSpeakerTargetsRef.current.has(`${classroomId}:${segId}`),
      );
      const pendingKey = `${classroomId}:${segment.id}`;
      if (hasInFlightTarget) {
        pendingSpeakerAssignmentsRef.current.set(pendingKey, {
          classroomId,
          anchorId: segment.id,
          targetIds,
          speaker: normalized,
          token,
        });
        return;
      }
      pendingSpeakerAssignmentsRef.current.delete(pendingKey);
      await runArchiveSpeakerPatch({
        classroomId,
        anchorId: segment.id,
        targetIds,
        speaker: normalized,
        token,
      });
    },
    [data, runArchiveSpeakerPatch],
  );
  const handleRenameSpeaker = useCallback(
    async (speakerId: string, displayName: string) => {
      if (!data) return;
      const classroomId = data.classroom.id;
      const initialClassroom = data.classroom;
      const queue =
        speakerLabelQueueRef.current ??
        (speakerLabelQueueRef.current = new SpeakerLabelRenameQueue());
      await queue.enqueue({
        classroomId,
        speakerId,
        displayName,
        getClassroom: () => ({
          id: classroomId,
          speaker_labels: initialClassroom.speaker_labels,
          speaker_labels_revision: speakerLabelsRevisionRef.current,
        }),
        sendPatch: async (id, speakerLabelsPayload, speakerLabelsRevision) => {
          const resp = await fetch(
            `/api/classrooms/${encodeURIComponent(id)}/speakers`,
            {
              method: "PATCH",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                speaker_labels: speakerLabelsPayload,
                speaker_labels_revision: speakerLabelsRevision,
              }),
            },
          );
          const body = (await resp.json().catch(() => ({}))) as Record<
            string,
            unknown
          >;
          if (!resp.ok) {
            throw Object.assign(
              new Error(
                typeof body.error === "string"
                  ? body.error
                  : "保存发言人名称失败。",
              ),
              {
                status: resp.status,
                code: typeof body.code === "string" ? body.code : undefined,
              },
            );
          }
          return body as unknown as Classroom;
        },
        refreshLatest: async (id) => {
          const resp = await fetch(
            `/api/classrooms/${encodeURIComponent(id)}?segments=0`,
          );
          if (!resp.ok) return null;
          const body = (await resp
            .json()
            .catch(() => null)) as ClassroomData | null;
          return body?.classroom ?? null;
        },
        applyUpdate: (id, update) => {
          if (update.speaker_labels_revision !== undefined) {
            speakerLabelsRevisionRef.current = update.speaker_labels_revision;
          }
          setData((prev) =>
            prev && prev.classroom.id === id
              ? {
                  ...prev,
                  classroom: {
                    ...prev.classroom,
                    speaker_labels: update.speaker_labels,
                    ...(update.speaker_labels_revision !== undefined
                      ? {
                          speaker_labels_revision:
                            update.speaker_labels_revision,
                        }
                      : {}),
                  },
                }
              : prev,
          );
        },
        onError: (e) => {
          setError(toRecoveryError(e));
        },
        rejectOnError: true,
      });
    },
    [data],
  );
  const handleApplySegmentOptimistic = useCallback(
    (
      classroomId: string,
      anchorId: string,
      english: string,
      chinese: string,
      clearedIds?: readonly string[],
    ) => {
      let patch: SegmentEditOptimisticPatch | null = null;
      let rolledBack = false;
      setData((prev) => {
        if (!prev || prev.classroom.id !== classroomId) return prev;
        const applied = applyOptimisticSegmentEdit(
          prev.segments,
          classroomId,
          anchorId,
          english,
          chinese,
          clearedIds,
        );
        patch = applied.patch;
        return {
          ...prev,
          segments: applied.segments,
        };
      });
      return () => {
        if (rolledBack) return;
        rolledBack = true;
        setData((prev) => {
          if (!prev || prev.classroom.id !== classroomId || !patch) return prev;
          const reverted = revertOptimisticSegmentEdit(
            prev.segments,
            prev.classroom.id,
            patch,
          );
          return reverted === prev.segments
            ? prev
            : { ...prev, segments: reverted };
        });
      };
    },
    [],
  );
  const handleSegmentCommitSuccess = useCallback(
    (
      classroomId: string,
      result: {
        segment: ClassroomData["segments"][number];
        cleared_segment_ids: string[];
        segments_revision: number;
      },
    ) => {
      setData((prev) => {
        if (!prev || prev.classroom.id !== classroomId) return prev;
        const nextRev = nextLocalSegmentsRevision(
          prev.classroom.segments_revision,
          result.segments_revision,
        );
        segmentsRevisionRef.current = nextRev;
        return {
          ...prev,
          classroom: {
            ...prev.classroom,
            segments_revision: nextRev,
          },
          segments: applyLocalSegmentEdit(
            prev.segments,
            result.segment.id,
            result.segment.english,
            result.segment.chinese,
            result.cleared_segment_ids,
            result.segment.translation_group,
            result.segment.manually_edited ?? true,
          ),
        };
      });
    },
    [],
  );
  const handleSegmentRefreshOnConflict = useCallback(async () => {
    const refreshed = await readFullClassroom(id);
    const localRev = segmentsRevisionRef.current ?? 0;
    const fetchedRev = refreshed.classroom.segments_revision ?? 0;
    if (fetchedRev < localRev) {
      return null;
    }
    segmentsRevisionRef.current = fetchedRev;
    const overlaidSegments = overlayPendingArchiveBookmarks(
      refreshed.classroom.id,
      refreshed.segments,
    );
    setData((prev) =>
      prev && prev.classroom.id === refreshed.classroom.id
        ? {
            ...prev,
            classroom: {
              ...prev.classroom,
              title: refreshed.classroom.title,
              segments_revision: fetchedRev,
            },
            segments: overlaidSegments,
            analyses: refreshed.analyses,
            nextCursor: null,
          }
        : { ...refreshed, segments: overlaidSegments },
    );
    return {
      segmentsRevision: fetchedRev,
      segments: displaySegments(overlaidSegments),
    };
  }, [id, overlayPendingArchiveBookmarks]);
  const handleFocusSegment = useCallback((segmentId: string) => {
    scrollSeqRef.current += 1;
    setScrollTarget({ segmentId, seq: scrollSeqRef.current });
  }, []);
  const segmentEditor = useSegmentEditor({
    classroomId: data?.classroom.id ?? null,
    visibleSegments,
    showTranslation: translation,
    enabled: Boolean(data) && !loadingMore && !summary.generating,
    settings,
    onApplyOptimistic: handleApplySegmentOptimistic,
    onCommitSuccess: handleSegmentCommitSuccess,
    onRefreshOnConflict: handleSegmentRefreshOnConflict,
    onFocusSegment: handleFocusSegment,
  });
  const { hasActiveEdit } = segmentEditor;
  useEffect(() => {
    const unload = (e: BeforeUnloadEvent) => {
      if (
        hasPendingWork() || summary.generating ||
        hasPendingBookmarkWork() ||
        hasActiveEdit()
      ) {
        e.preventDefault();
        e.returnValue = "";
      }
    };
    window.addEventListener("beforeunload", unload);
    return () => window.removeEventListener("beforeunload", unload);
  }, [hasPendingWork, hasPendingBookmarkWork, summary.generating, hasActiveEdit]);
  function beforeNavigate(): boolean | Promise<boolean> {
    if (summary.generating) {
      setError({ message: summaryLeaveBlockedReason });
      return false;
    }
    if (hasActiveEdit()) {
      setError({ message: segmentEditLeaveBlockedReason });
      return false;
    }
    const notesPending = hasPendingWork();
    const bookmarksPending = hasPendingBookmarkWork();
    if (!notesPending && !bookmarksPending) return true;
    return (async () => {
      const notesOk = notesPending ? await notes.flush() : true;
      const bookmarksOk = bookmarksPending
        ? await flushPendingArchiveBookmarkRef.current(id)
        : true;
      if (!bookmarksOk || hasPendingBookmarkWork()) {
        setError({ message: bookmarkLeaveBlockedReason });
        return false;
      }
      return notesOk;
    })();
  }
  async function prepareRename(): Promise<number | null> {
    if (!data) return null;
    if (notes.hasPendingWork()) {
      await notes.flush();
    }
    return revisionRef.current;
  }
  async function handleReauth() {
    if (reauthenticating) return;
    setReauthenticating(true);
    try {
      const result = await reauthenticateInline(`/records/${id}`);
      if (!result.ok) {
        setError({ message: result.message, status: 401 });
        return;
      }
      setError(null);
      exportController.clearError();
      setDismissedNotesError(null);
      if (!data || isIncomplete) {
        retryLoad();
      }
      if (data) {
        void notes.retryPending();
        void flushPendingArchiveBookmarkRef.current(id);
      }
    } finally {
      setReauthenticating(false);
    }
  }
  const clearExportError = useCallback(() => {
    exportController.clearError();
  }, [exportController]);
  const retryExport = useCallback(() => {
    if (loadingMore) return Promise.resolve(null);
    return exportController.retryExport();
  }, [exportController, loadingMore]);
  const exportLocalSnapshot = useCallback(() => {
    if (loadingMore) return false;
    return exportController.exportLocalSnapshot();
  }, [exportController, loadingMore]);
  async function exportRecord(onPrepared?: ExportDeliveryHandler) {
    if (!data || loadingMore) return null;
    const deliver: ExportDeliveryHandler =
      onPrepared ??
      ((payload) => downloadClassroom(payload.data, payload.options));
    const snapshot = data;
    const draftNotes = notes.draft;
    const snapshotIncomplete = snapshot.nextCursor !== null;
    const fallback = {
      data: {
        ...snapshot,
        classroom: { ...snapshot.classroom, notes: draftNotes },
      },
      options: { partial: snapshotIncomplete, stale: true },
    };
    return exportController.runExport({
      classroomId: snapshot.classroom.id,
      fallback,
      deliver,
      refresh: async (isCurrent) => {
        exportAbortRef.current?.abort();
        const abort = new AbortController();
        exportAbortRef.current = abort;
        try {
          const refreshed = await refreshClassroomIfStale({
            classroom: snapshot.classroom,
            segments: snapshot.segments,
            analyses: snapshot.analyses,
            signal: abort.signal,
          });
          if (!isCurrent() || abort.signal.aborted) {
            return fallback;
          }
          const nextCursor = refreshed.segmentsReloaded
            ? null
            : snapshot.nextCursor;
          const partial = nextCursor !== null;
          if (refreshed.changed && isCurrent()) {
            if (refreshed.segmentsReloaded) {
              segmentsRevisionRef.current =
                refreshed.classroom.segments_revision ?? 0;
              setError(null);
            }
            setData((prev) =>
              prev && prev.classroom.id === refreshed.classroom.id
                ? {
                    ...prev,
                    classroom: {
                      ...prev.classroom,
                      title: refreshed.classroom.title,
                      speaker_labels: refreshed.classroom.speaker_labels,
                      segments_revision: refreshed.segmentsReloaded
                        ? (refreshed.classroom.segments_revision ?? 0)
                        : (prev.classroom.segments_revision ?? 0),
                    },
                    segments: refreshed.segments,
                    analyses: refreshed.analyses,
                    nextCursor: refreshed.segmentsReloaded
                      ? null
                      : prev.nextCursor,
                  }
                : prev,
            );
          }
          return {
            data: {
              classroom: {
                title: refreshed.classroom.title,
                notes: draftNotes,
                speaker_labels: refreshed.classroom.speaker_labels,
              },
              segments: refreshed.segments,
              analyses: refreshed.analyses,
              nextCursor,
            },
            options: { partial },
          };
        } finally {
          if (exportAbortRef.current === abort) {
            exportAbortRef.current = null;
          }
        }
      },
    });
  }
  function openExportDialog() {
    if (!data || loadingMore || exporting) return;
    const targetId = data.classroom.id;
    void exportRecord((payload) => {
      setExportDialog({
        classroomId: targetId,
        data: payload.data,
        partial: Boolean(payload.options?.partial),
        stale: Boolean(payload.options?.stale),
      });
    });
  }
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const audioPlayer = useRecordAudioPlayer({
    audioRef,
    classroomId: id,
    classroomTitle: data?.classroom.title,
    segments: visibleSegments,
  });
  const analysesList = useMemo(() => data?.analyses ?? [], [data?.analyses]);
  const trimmedSearch = searchQuery.trim();
  const transcriptSearchMatches = useMemo(
    () => buildTranscriptDetailMatches(visibleSegments, trimmedSearch),
    [visibleSegments, trimmedSearch],
  );
  const summarySearchMatches = useMemo(
    () => buildSummaryDetailMatches(analysesList, trimmedSearch),
    [analysesList, trimmedSearch],
  );
  const notesSearchMatches = useMemo(
    () => buildNotesDetailMatches(notes.draft, trimmedSearch),
    [notes.draft, trimmedSearch],
  );
  const detailSearch = useMemo(
    () =>
      combineDetailSearchMatches({
        transcript: transcriptSearchMatches,
        summary: summarySearchMatches,
        notes: notesSearchMatches,
      }),
    [transcriptSearchMatches, summarySearchMatches, notesSearchMatches],
  );
  const clampedMatchIndex = detailSearch.matches.length
    ? Math.min(matchIndex, detailSearch.matches.length - 1)
    : 0;
  const activeMatch: DetailSearchMatch | null =
    detailSearch.matches[clampedMatchIndex] ?? null;
  const activeSearchPanel: DetailSearchPanel | null =
    trimmedSearch && activeMatch ? activeMatch.panel : null;
  useEffect(() => {
    return () => {
      if (highlightTimerRef.current) {
        clearTimeout(highlightTimerRef.current);
        highlightTimerRef.current = null;
      }
    };
  }, []);
  useEffect(() => {
    if (!summaryScrollSeq || !activeMatch || activeMatch.panel !== "summary") {
      return;
    }
    const analysis = analysesList.find((a) => a.id === activeMatch.analysisId);
    if (!analysis) return;
    const titleMatches = findTextMatchRanges(analysis.title, trimmedSearch).length;
    if (activeMatch.matchIndex < titleMatches) {
      const heading = summaryTitleRefs.current.get(analysis.id);
      if (heading && typeof heading.scrollIntoView === "function") {
        heading.scrollIntoView({ block: "center", behavior: "smooth" });
      }
    }
  }, [summaryScrollSeq, activeMatch, analysesList, trimmedSearch]);
  function handleTimestampJump(offsetMs: number) {
    deepLinkRef.current.applied = true;
    const target = findNearestDisplaySegmentByTimestamp(
      rawSegments ?? [],
      visibleSegments,
      offsetMs,
    );
    if (audioPlayer.hasAudio) {
      audioPlayer.seekToTimelineMs(offsetMs, { autoPlay: true });
    }
    if (!target) return;
    if (bookmarksOnly && !target.bookmarked) {
      setBookmarksOnly(false);
    }
    triggerRowHighlight(target.id, offsetMs);
  }
  const { getCurrentTimelineMs } = audioPlayer;
  const getCurrentNotesTimestampMs = useCallback((): number | null => {
    const audioMs = getCurrentTimelineMs();
    if (audioMs !== null) return audioMs;
    if (activeTimestampMsRef.current !== null) return activeTimestampMsRef.current;
    const highlightedId = highlightedSegmentIdRef.current;
    if (highlightedId) {
      const found = visibleSegmentsRef.current.find(
        (s) => s.id === highlightedId,
      );
      if (found) return found.offset_ms;
    }
    return 0;
  }, [getCurrentTimelineMs]);
  const handleTimestampJumpRef = useRef(handleTimestampJump);
  useEffect(() => {
    handleTimestampJumpRef.current = handleTimestampJump;
  });
  const onSummaryTimestampClick = useCallback((offsetMs: number) => {
    handleTimestampJumpRef.current(offsetMs);
  }, []);
  const registerSummaryTitleRef = useCallback(
    (analysisId: string, node: HTMLHeadingElement | null) => {
      if (node) {
        summaryTitleRefs.current.set(analysisId, node);
      } else {
        summaryTitleRefs.current.delete(analysisId);
      }
    },
    [],
  );
  const analysisTimestampOffsets = useMemo(() => {
    const map = new Map<string, Set<number>>();
    for (const a of analysesList) {
      map.set(a.id, collectSummaryMarkdownTimestampOffsets(a.content));
    }
    return map;
  }, [analysesList]);
  const summarySearchMeta = useMemo(() => {
    const totalCounts = new Map<string, number>();
    const titleCounts = new Map<string, number>();
    if (!trimmedSearch) {
      return { totalCounts, titleCounts };
    }
    for (const m of summarySearchMatches) {
      totalCounts.set(m.analysisId, (totalCounts.get(m.analysisId) ?? 0) + 1);
    }
    for (const a of analysesList) {
      if (totalCounts.has(a.id)) {
        titleCounts.set(
          a.id,
          findTextMatchRanges(a.title, trimmedSearch).length,
        );
      }
    }
    return { totalCounts, titleCounts };
  }, [summarySearchMatches, analysesList, trimmedSearch]);
  const { hasAudio: hasRecordAudio, seekToTimelineMs } = audioPlayer;
  const handleTranscriptTimestampClick = useCallback(
    (segment: Segment) => {
      deepLinkRef.current.applied = true;
      if (hasRecordAudio) {
        seekToTimelineMs(segment.offset_ms, { autoPlay: true });
      }
      triggerRowHighlight(segment.id, segment.offset_ms);
    },
    [hasRecordAudio, seekToTimelineMs, triggerRowHighlight],
  );
  function handleSearchChange(nextQuery: string) {
    deepLinkRef.current.applied = true;
    setSearchQuery(nextQuery);
    setMatchIndex(0);
    const nextTrimmed = nextQuery.trim();
    if (!nextTrimmed) {
      setHighlightedSegmentId(null);
      setActiveTimestampMs(null);
      setNotesMatchRange(null);
      return;
    }
    const nextResult = buildDetailSearchMatches({
      segments: visibleSegments,
      analyses: analysesList,
      notes: notes.draft,
      query: nextTrimmed,
    });
    if (nextResult.matches.length > 0) {
      activateDetailMatch(nextResult.matches[0]);
    } else {
      setHighlightedSegmentId(null);
      setActiveTimestampMs(null);
      setNotesMatchRange(null);
    }
  }
  function stepSearchMatch(delta: number) {
    if (!detailSearch.matches.length) return;
    const nextPos =
      (clampedMatchIndex + delta + detailSearch.matches.length) %
      detailSearch.matches.length;
    setMatchIndex(nextPos);
    activateDetailMatch(detailSearch.matches[nextPos]);
  }
  function jumpToPanelMatch(panel: DetailSearchPanel) {
    const idx = detailSearch.firstIndexByPanel[panel];
    if (idx < 0) return;
    setMatchIndex(idx);
    activateDetailMatch(detailSearch.matches[idx]);
  }
  const panelCounts: TranscriptSearchPanelCount[] = [
    {
      id: "transcript",
      label: "原文",
      count: detailSearch.counts.transcript,
      active: activeSearchPanel === "transcript",
      onSelect: () => jumpToPanelMatch("transcript"),
    },
    {
      id: "summary",
      label: "总结",
      count: detailSearch.counts.summary,
      active: activeSearchPanel === "summary",
      onSelect: () => jumpToPanelMatch("summary"),
    },
    {
      id: "notes",
      label: "笔记",
      count: detailSearch.counts.notes,
      active: activeSearchPanel === "notes",
      onSelect: () => jumpToPanelMatch("notes"),
    },
  ];
  const backHref = initialSearchParams.returnTo ?? "/records";
  const hasSearchReturn = Boolean(
    initialSearchParams.returnTo && initialSearchParams.returnTo !== "/records",
  );
  const isIncomplete = data !== null && data.nextCursor !== null;
  const exportDisabled = loadingMore || exporting;
  const notesAuthError =
    notes.errorInfo &&
    isAuthRecoveryError(notes.errorInfo) &&
    notes.errorInfo !== dismissedNotesError
      ? notes.errorInfo
      : null;
  const exportBannerActive = Boolean(exportError);
  const bannerError = exportError ?? error ?? notesAuthError;
  const canRetryLoad = Boolean(error && !loadingMore && (!data || isIncomplete));
  const reconnectHref =
    "/signin-with-chatgpt?return_to=" + encodeURIComponent(`/records/${id}`);
  const openSettingsDialog = useCallback((forSummary = false) => {
    try {
      setSettingsState(readConnectionSettings(localStorage, initialSettings));
    } catch {
      // Ignore storage read errors when localStorage is unavailable.
    }
    setSummarySettingsIntent(forSummary);
    setSettingsOpen(true);
  }, []);
  const handleOpenChatSettings = useCallback(() => {
    openSettingsDialog(true);
  }, [openSettingsDialog]);
  return (
    <RecordsShell
      onBeforeNavigate={beforeNavigate}
      navigationLocked={summary.generating}
      navigationLockedReason={
        summary.generating ? summaryLeaveBlockedReason : undefined
      }
      onLockedNavigate={() => setError({ message: summaryLeaveBlockedReason })}
      onOpenSettings={() => openSettingsDialog(false)}
    >
      <Link href={backHref} className="record-back">
        {hasSearchReturn ? "← 返回课堂记录（保留搜索结果）" : "← 返回课堂记录"}
      </Link>
      <RecoveryBanner
        error={bannerError}
        reconnectHref={reconnectHref}
        reauthenticating={reauthenticating}
        onReconnect={() => void handleReauth()}
        retryLabel={
          exportBannerActive
            ? exporting
              ? "正在重试…"
              : "重试导出"
            : isIncomplete
              ? "重试加载完整内容"
              : "重试加载"
        }
        retryDisabled={exportBannerActive ? exporting : undefined}
        onRetry={
          exportBannerActive
            ? () => void retryExport()
            : canRetryLoad
              ? retryLoad
              : undefined
        }
        secondaryLabel={
          exportBannerActive
            ? isIncomplete
              ? "仍导出部分本地快照"
              : "仍导出本地快照"
            : undefined
        }
        secondaryDisabled={exportBannerActive ? exportDisabled : undefined}
        onSecondaryAction={exportBannerActive ? exportLocalSnapshot : undefined}
        onDismiss={() => {
          if (exportBannerActive) {
            clearExportError();
          } else {
            if (error) setError(null);
            if (notesAuthError) setDismissedNotesError(notesAuthError);
          }
        }}
      />
      {!data && loading ? (
        <div role="status" className="records-empty">
          正在读取完整课堂…
        </div>
      ) : !data ? (
        <div className="records-empty">
          <BookOpen size={32} aria-hidden="true" />
          <h2>未能读取课堂详情</h2>
          <p>请检查连接后重试，或返回课堂记录列表。</p>
          <button type="button" className="outline-btn" onClick={retryLoad}>
            重试加载
          </button>
        </div>
      ) : data ? (
        <div
          className={
            audioPlayer.hasAudio
              ? "record-detail-body has-audio-player"
              : "record-detail-body"
          }
        >
          <div className="records-heading">
            <div className="record-heading-main">
              <InlineTitleRename
                classroomId={data.classroom.id}
                title={data.classroom.title}
                revision={data.classroom.revision}
                reconnectHref={reconnectHref}
                onBeforeRename={prepareRename}
                onRenamed={(updated) => {
                  revisionRef.current = updated.revision;
                  const hasPendingSpeakers = Boolean(
                    speakerLabelQueueRef.current?.hasPending(updated.id),
                  );
                  speakerLabelsRevisionRef.current = Math.max(
                    speakerLabelsRevisionRef.current,
                    updated.speaker_labels_revision ?? 0,
                  );
                  if (!hasPendingSpeakers) {
                    speakerLabelQueueRef.current?.syncClassroom(updated);
                  }
                  notes.syncFromServer(updated);
                  setData((prev) => {
                    if (!prev || prev.classroom.id !== updated.id) return prev;
                    return {
                      ...prev,
                      classroom: mergeClassroomPreservingSpeakers(
                        prev.classroom,
                        updated,
                        hasPendingSpeakers,
                      ),
                    };
                  });
                }}
              >
                <h1>{data.classroom.title}</h1>
              </InlineTitleRename>
              <p>
                {new Date(data.classroom.created_at).toLocaleString("zh-CN")} ·{" "}
                {data.segments.length} 段原文 · {data.analyses.length} 份总结
                {loadingMore
                  ? " · 正在继续加载…"
                  : isIncomplete
                    ? " · 仅加载部分原文"
                    : ""}
              </p>
            </div>
            <div className="record-detail-actions">
              <button
                type="button"
                className="outline-btn"
                disabled={exportDisabled}
                aria-busy={exporting || undefined}
                title={
                  exporting
                    ? "正在同步最新课堂数据并准备导出…"
                    : loadingMore
                      ? "正在分页读取完整转写，读取完成后可导出完整内容"
                      : isIncomplete
                        ? "后续转写未加载完成，将导出当前已加载的部分内容"
                        : undefined
                }
                onClick={() => openExportDialog()}
              >
                {exporting ? (
                  <Loader2
                    size={16}
                    className="summary-spinner"
                    aria-hidden="true"
                  />
                ) : (
                  <Download size={16} aria-hidden="true" />
                )}
                {exporting
                  ? "正在导出…"
                  : loadingMore
                    ? "导出（读取中）"
                    : isIncomplete
                      ? "导出部分内容"
                      : "导出"}
              </button>
              <Link className="primary-btn" href={`/?classroom=${id}`}>
                <Mic size={16} aria-hidden="true" />
                打开课堂
              </Link>
            </div>
          </div>
          <TranscriptSearchBar
            className="record-unified-search"
            query={searchQuery}
            onQueryChange={handleSearchChange}
            matchCount={detailSearch.matches.length}
            activeMatchIndex={clampedMatchIndex}
            onStepMatch={stepSearchMatch}
            panelCounts={panelCounts}
            placeholder="搜索原文、总结或笔记..."
            ariaLabel="搜索课堂原文、总结或笔记"
          />
          <div className="record-detail-grid">
            <section
              className={
                activeSearchPanel === "transcript"
                  ? "record-detail-panel is-search-active"
                  : "record-detail-panel"
              }
            >
              <div className="record-panel-heading">
                <h2>
                  <BookOpen size={18} aria-hidden="true" />
                  课堂原文
                </h2>
                <div className="record-panel-actions">
                  <button
                    type="button"
                    className={
                      bookmarksOnly
                        ? "outline-btn bookmarks-filter-btn is-active"
                        : "outline-btn bookmarks-filter-btn"
                    }
                    aria-pressed={bookmarksOnly}
                    onClick={() => setBookmarksOnly((prev) => !prev)}
                  >
                    <Bookmark
                      size={13}
                      aria-hidden="true"
                      fill={bookmarksOnly ? "currentColor" : "none"}
                    />
                    <span>仅看收藏</span>
                    <span className="bookmarks-filter-count">
                      {bookmarkedSegments.length}
                    </span>
                  </button>
                  <CopyTranscriptButton
                    segments={data.segments}
                    showTranslation={translation}
                    speakerLabels={speakerLabels}
                    disabled={loadingMore}
                    onError={(message) => setError({ message })}
                  />
                  <label className="toggle-label">
                    显示中文
                    <Switch
                      checked={translation}
                      onCheckedChange={setTranslation}
                    />
                  </label>
                </div>
              </div>
              {loadingMore && (
                <p role="status" className="record-loading-more">
                  正在分页读取完整转写，已加载 {data.segments.length} 段…
                </p>
              )}
              {audioPlayer.audioLoaded && !audioPlayer.hasAudio && (
                <MissingAudioPrompt
                  attaching={audioPlayer.attaching}
                  warning={audioPlayer.warning}
                  onDismissWarning={audioPlayer.dismissWarning}
                  onAttachFile={audioPlayer.attachLocalFile}
                />
              )}
              {data.segments.length ? (
                displayedTranscriptSegments.length ? (
                  <div
                    className="record-transcript-scroll"
                    ref={archiveScrollRef}
                    role="region"
                    tabIndex={0}
                    aria-label="课堂原文"
                  >
                    <TranscriptList
                      segments={displayedTranscriptSegments}
                      showTranslation={translation}
                      variant="archive"
                      scrollContainerRef={archiveScrollRef}
                      highlightedSegmentId={highlightedSegmentId}
                      activeAudioSegmentId={audioPlayer.activeAudioSegmentId}
                      isAudioPlaying={audioPlayer.playing}
                      hasAudio={audioPlayer.hasAudio}
                      onTimestampClick={handleTranscriptTimestampClick}
                      searchQuery={trimmedSearch}
                      scrollTarget={scrollTarget}
                      segmentEditor={segmentEditor}
                      speakerLabels={speakerLabels}
                      availableSpeakers={availableSpeakers}
                      speakerEditable={!loadingMore && !summary.generating}
                      onAssignSpeaker={handleAssignSpeaker}
                      onRenameSpeaker={handleRenameSpeaker}
                      bookmarkable={!loadingMore && !summary.generating}
                      onToggleBookmark={handleToggleBookmark}
                    />
                  </div>
                ) : (
                  <div className="bookmarks-empty-state">
                    <Bookmark size={22} aria-hidden="true" />
                    <p>当前课堂还没有收藏的片段。</p>
                    <button
                      type="button"
                      className="outline-btn"
                      onClick={() => setBookmarksOnly(false)}
                    >
                      显示全部原文
                    </button>
                  </div>
                )
              ) : (
                <p className="record-placeholder">这堂课还没有转写内容。</p>
              )}
            </section>
            <aside className="record-review">
              <section
                className={
                  activeSearchPanel === "summary"
                    ? "record-detail-panel is-search-active"
                    : "record-detail-panel"
                }
              >
                <div className="record-summary-heading">
                  <h2>
                    <Sparkles size={18} aria-hidden="true" />
                    课堂总结
                  </h2>
                  <span className="ai-label">内置 AI</span>
                </div>
                <SummaryActionControls
                  hasAnalyses={data.analyses.length > 0}
                  generating={summary.generating}
                  disabled={summaryDisabledReason !== null}
                  disabledReason={summaryDisabledReason}
                  progress={summary.progress}
                  error={summary.error}
                  missingKeyPrompt={summary.missingKeyPrompt}
                  onGenerate={(template) =>
                    void summary.start(undefined, template)
                  }
                  onStop={summary.stop}
                  onOpenSettings={() => openSettingsDialog(true)}
                  onOpenMcp={() => setMcpOpen(true)}
                  layout="record"
                />
                {data.analyses.length ? (
                  data.analyses.map((a) => {
                    const totalMatchCount =
                      summarySearchMeta.totalCounts.get(a.id) ?? 0;
                    const titleMatchCount =
                      summarySearchMeta.titleCounts.get(a.id) ?? 0;
                    const contentMatchCount = totalMatchCount - titleMatchCount;
                    const isActiveAnalysis =
                      activeMatch?.panel === "summary" &&
                      activeMatch.analysisId === a.id;
                    const activeTitleMatchIndex =
                      isActiveAnalysis &&
                      activeMatch.matchIndex < titleMatchCount
                        ? activeMatch.matchIndex
                        : null;
                    const activeContentMatchIndex =
                      isActiveAnalysis &&
                      activeMatch.matchIndex >= titleMatchCount
                        ? activeMatch.matchIndex - titleMatchCount
                        : null;
                    const cardActiveTimestampMs =
                      activeTimestampMs !== null &&
                      analysisTimestampOffsets
                        .get(a.id)
                        ?.has(activeTimestampMs)
                        ? activeTimestampMs
                        : null;
                    return (
                      <SummaryCard
                        key={a.id}
                        analysis={a}
                        variant="record"
                        onTimestampClick={onSummaryTimestampClick}
                        activeTimestampMs={cardActiveTimestampMs}
                        titleSearchQuery={
                          titleMatchCount > 0 ? trimmedSearch : ""
                        }
                        contentSearchQuery={
                          contentMatchCount > 0 ? trimmedSearch : ""
                        }
                        activeTitleMatchIndex={activeTitleMatchIndex}
                        activeContentMatchIndex={activeContentMatchIndex}
                        scrollSeq={
                          activeContentMatchIndex !== null
                            ? summaryScrollSeq
                            : 0
                        }
                        onTitleRef={registerSummaryTitleRef}
                      />
                    );
                  })
                ) : (
                  <div className="record-summary-empty">
                    <p className="record-placeholder">
                      还没有保存的课堂总结。点击上方“生成总结”即可用已配置的 AI
                      模型一键梳理本堂课转写与笔记，也可连接外部 AI 助手。
                    </p>
                  </div>
                )}
              </section>
              <section className="record-detail-panel record-chat-panel">
                <div className="record-summary-heading">
                  <h2>
                    <MessageSquare size={18} aria-hidden="true" />
                    AI 问答
                  </h2>
                  <span className="ai-label">带时间戳引用</span>
                </div>
                <LectureChatContainer
                  classroomId={data?.classroom.id ?? null}
                  layout="record"
                  enabled={true}
                  canChat={chatDisabledReason === null}
                  disabledReason={chatDisabledReason}
                  settings={settings}
                  configured={configured}
                  activeTimestampMs={activeTimestampMs}
                  onBeforeSend={handleChatBeforeSend}
                  onTimestampClick={onSummaryTimestampClick}
                  onOpenSettings={handleOpenChatSettings}
                  onOpenNotes={revealNotesSection}
                />
              </section>
              <section
                ref={notesSectionRef}
                className={
                  activeSearchPanel === "notes"
                    ? "record-detail-panel is-search-active"
                    : "record-detail-panel"
                }
              >
                <h2>
                  <BookOpen size={18} aria-hidden="true" />
                  我的笔记
                </h2>
                <NotesEditor
                  key={data.classroom.id}
                  value={notes.draft}
                  onChange={notes.setDraft}
                  saveState={notes.saveState}
                  localDraftState={notes.localDraftState}
                  dirty={notes.dirty}
                  error={notes.error}
                  conflict={notes.conflict}
                  onSave={notes.saveNow}
                  onDiscard={notes.discard}
                  onExport={() => void exportRecord()}
                  exporting={exportDisabled}
                  activeMatchRange={notesMatchRange}
                  getCurrentTimestampMs={getCurrentNotesTimestampMs}
                  bookmarkedSegments={bookmarkedSegments}
                  onBookmarkClick={handleTranscriptTimestampClick}
                  onTimestampClick={onSummaryTimestampClick}
                  activeTimestampMs={activeTimestampMs}
                  defaultMode="auto"
                  helpText="修改后暂停输入将自动保存，也可按 Ctrl/Cmd + S 立即保存。"
                />
              </section>
            </aside>
          </div>
          <ClassroomExportDialog
            open={Boolean(
              exportDialog.data && exportDialog.classroomId === id,
            )}
            onOpenChange={(nextOpen) => {
              if (!nextOpen) {
                setExportDialog({ classroomId: null, data: null });
              }
            }}
            data={exportDialog.classroomId === id ? exportDialog.data : null}
            partial={
              exportDialog.classroomId === id ? exportDialog.partial : undefined
            }
            stale={
              exportDialog.classroomId === id ? exportDialog.stale : undefined
            }
            defaultLanguage={translation ? "bilingual" : "en"}
            onDownload={downloadClassroom}
          />
          <McpSummaryDialog
            open={mcpOpen}
            onOpenChange={setMcpOpen}
            classroom={data.classroom}
            notesDirty={notes.dirty}
            notesSaveState={notes.saveState}
            notesConflict={notes.conflict}
            onRetryNotesSave={notes.saveNow}
            onError={(message) => setError({ message })}
          />
          <audio
            ref={audioRef}
            src={audioPlayer.currentSrc || undefined}
            preload="metadata"
            onTimeUpdate={audioPlayer.audioHandlers.onTimeUpdate}
            onLoadedMetadata={audioPlayer.audioHandlers.onLoadedMetadata}
            onDurationChange={audioPlayer.audioHandlers.onDurationChange}
            onCanPlay={audioPlayer.audioHandlers.onCanPlay}
            onPlay={audioPlayer.audioHandlers.onPlay}
            onPause={audioPlayer.audioHandlers.onPause}
            onEnded={audioPlayer.audioHandlers.onEnded}
            onError={audioPlayer.audioHandlers.onError}
          />
          {audioPlayer.hasAudio && (
            <RecordAudioPlayer
              playing={audioPlayer.playing}
              playbackTimeStore={audioPlayer.playbackTimeStore}
              durationMs={audioPlayer.durationMs}
              playbackRate={audioPlayer.playbackRate}
              sessionCount={audioPlayer.sessionCount}
              deleting={audioPlayer.deleting}
              attaching={audioPlayer.attaching}
              warning={audioPlayer.warning}
              playbackError={audioPlayer.playbackError}
              onDismissWarning={audioPlayer.dismissWarning}
              onTogglePlay={audioPlayer.togglePlay}
              onRetryPlay={audioPlayer.retryPlay}
              onSeekMs={audioPlayer.seekToAudioMs}
              onSkipSeconds={audioPlayer.skipSeconds}
              onCycleSpeed={audioPlayer.cycleSpeed}
              onDownload={audioPlayer.downloadAudio}
              onDelete={audioPlayer.deleteAudio}
              onReplaceFile={audioPlayer.attachLocalFile}
            />
          )}
        </div>
      ) : null}
      <Dialog
        open={settingsOpen}
        onOpenChange={(open) => {
          setSettingsOpen(open);
          if (!open) setSummarySettingsIntent(false);
        }}
      >
        <DialogContent className="settings-dialog">
          {settingsOpen && (
            <ConnectionSettings
              scope="summary"
              settings={settings}
              configured={configured}
              missingKeys={null}
              summaryIntent={summarySettingsIntent}
              devices={[]}
              locked={false}
              providerLockReason={summary.generating ? "summary" : null}
              onClear={() => {
                clearConnectionSettings(localStorage);
                const reset = { ...initialSettings, translationKeys: [] };
                setSettingsState(reset);
                return reset;
              }}
              onApply={(nextSettings, shouldStart) => {
                saveConnectionSettings(localStorage, nextSettings);
                setSettingsState(nextSettings);
                setSettingsOpen(false);
                const resumeSummary = summarySettingsIntent;
                setSummarySettingsIntent(false);
                if (shouldStart && resumeSummary) {
                  void summary.start(nextSettings);
                }
              }}
            />
          )}
        </DialogContent>
      </Dialog>
    </RecordsShell>
  );
}
