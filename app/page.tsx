"use client";
import { useState, useEffect, useMemo, useRef, useCallback } from "react";
import { useRouter } from "next/navigation";
import {
  AudioLines,
  Bookmark,
  Mic,
  Settings2,
  Download,
  Sparkles,
  BookOpen,
  Loader2,
  Radio,
  Play,
  Check,
  Square,
  Plus,
  X,
  History,
  Info,
  ArrowDown,
  PanelRightClose,
  PanelRightOpen,
  FileUp,
} from "lucide-react";
import { Tabs, TabsList, TabsTrigger, TabsContent } from "@/components/ui/tabs";
import {
  Dialog,
  DialogContent,
  DialogTitle,
  DialogDescription,
} from "@/components/ui/dialog";
import { Switch } from "@/components/ui/switch";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { AppShell } from "@/components/app-shell";
import { ClassroomExportDialog } from "@/components/classroom-export-dialog";
import Link from "@/components/classroom-link";
import { ConnectionSettings } from "@/components/connection-settings";
import { ImportMediaDialog } from "@/components/import-media-dialog";
import { CopyTranscriptButton } from "@/components/copy-transcript-button";
import { InlineTitleRename } from "@/components/inline-title-rename";
import { LiveStatusRegion } from "@/components/live-status-region";
import { LevelMeter, RecordingTimer } from "@/components/live-telemetry";
import { McpSummaryDialog } from "@/components/mcp-summary-dialog";
import { NotesEditor } from "@/components/notes-editor";
import { QuarantineRecoveryDrawer } from "@/components/quarantine-recovery-drawer";
import { RecoveryBanner } from "@/components/recovery-banner";
import { SummaryCard } from "@/components/summary-card";
import { SummaryActionControls } from "@/components/summary-panel-actions";
import {
  LectureChatContainer,
  type LectureChatStatus,
} from "@/components/lecture-chat-container";
import { collectSummaryMarkdownTimestampOffsets } from "@/lib/summary-markdown";
import { useClassroomSummary } from "@/hooks/use-classroom-summary";
import { useSegmentEditor } from "@/hooks/use-segment-editor";
import {
  TranscriptList,
  type TranscriptScrollTarget,
} from "@/components/transcript-list";
import { TranscriptSearchBar } from "@/components/transcript-search-bar";
import {
  findMatchingSegmentIndices,
  findNearestDisplaySegmentByTimestamp,
} from "@/lib/transcript-search";
import {
  resolveMissingConnectionKeys,
  type MissingConnectionKeys,
} from "@/lib/connection-preferences";
import {
  resolveFollowOnScroll,
  type ScrollMetrics,
} from "@/lib/transcript-scroll";
import {
  createTranscriptAnnouncementTracker,
  type TranscriptAnnouncementTracker,
} from "@/lib/transcript-announcement";
import { guardClassroomLeave } from "@/lib/navigation-guard";
import { useClassroom } from "@/hooks/use-classroom";
import { useFolderCatalog } from "@/hooks/use-folder-catalog";
import type { Classroom, Segment } from "@/lib/classroom-types";
import { useWebMcp } from "@/hooks/use-webmcp";
import {
  downloadClassroom,
  isAuthRecoveryError,
  isCompleteDurableBackupOptions,
  toRecoveryError,
  type ClassroomExportData,
  type RecoveryError,
} from "@/lib/classroom-client";

export default function Home() {
  const router = useRouter();
  const c = useClassroom();
  useWebMcp({
    classroom: c.current,
    demo: c.demo,
    segments: c.segments,
    rawFragments: c.rawSegments,
    notes: c.notes,
    analyses: c.analyses,
    unsavedNotes: c.dirty,
  });
  const [settingsOpen, setSettingsOpen] = useState(false),
    [startPrompt, setStartPrompt] = useState<MissingConnectionKeys | null>(
      null,
    ),
    [summarySettingsIntent, setSummarySettingsIntent] = useState(false),
    [mcpOpen, setMcpOpen] = useState(false),
    [importOpen, setImportOpen] = useState(false),
    [exportDialog, setExportDialog] = useState<{
      sessionKey: string | null;
      data: ClassroomExportData | null;
      partial?: boolean;
      stale?: boolean;
      markBackupExported?: () => void;
    }>({ sessionKey: null, data: null }),
    [newOpen, setNewOpen] = useState(false),
    [newFolderId, setNewFolderId] = useState(""),
    [recoveryDrawerOpen, setRecoveryDrawerOpen] = useState(false),
    [activeTab, setActiveTab] = useState("summary"),
    [chatStatus, setChatStatus] = useState<LectureChatStatus>({
      sending: false,
      hasError: false,
    }),
    [translation, setTranslation] = useState(true),
    [follow, setFollow] = useState(true),
    [assistantCollapsed, setAssistantCollapsed] = useState(false),
    [title, setTitle] = useState(""),
    [highlightedSegmentId, setHighlightedSegmentId] = useState<string | null>(
      null,
    ),
    [activeTimestampMs, setActiveTimestampMs] = useState<number | null>(null),
    [scrollTarget, setScrollTarget] = useState<TranscriptScrollTarget | null>(
      null,
    ),
    [searchState, setSearchState] = useState<{
      sessionKey: string | null;
      query: string;
      matchIndex: number;
    }>({ sessionKey: null, query: "", matchIndex: 0 }),
    [configured, setConfigured] = useState({ gemini: false, deepseek: false }),
    [dismissedNotesError, setDismissedNotesError] =
      useState<RecoveryError | null>(null),
    [liveAnnouncement, setLiveAnnouncement] = useState("");
  const scroll = useRef<HTMLDivElement>(null);
  const followRef = useRef(follow);
  const assistantCollapsedRef = useRef(assistantCollapsed);
  const translationRef = useRef(translation);
  const announcementTrackerRef = useRef<TranscriptAnnouncementTracker | null>(
    null,
  );
  const programmaticScroll = useRef(false);
  const layoutShiftGuard = useRef(false);
  const layoutShiftFrames = useRef<[number | null, number | null]>([
    null,
    null,
  ]);
  const lastScrollMetrics = useRef<ScrollMetrics | null>(null);
  const scrollFrame = useRef<number | null>(null);
  const highlightTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const timestampScrollGuard = useRef(false);
  const timestampScrollTimer = useRef<ReturnType<typeof setTimeout> | null>(
    null,
  );
  const scrollSeqRef = useRef(0);
  useEffect(() => {
    followRef.current = follow;
  }, [follow]);
  useEffect(() => {
    assistantCollapsedRef.current = assistantCollapsed;
  }, [assistantCollapsed]);
  useEffect(() => {
    translationRef.current = translation;
  }, [translation]);
  useEffect(() => {
    const frames = layoutShiftFrames.current;
    return () => {
      if (highlightTimer.current) clearTimeout(highlightTimer.current);
      if (timestampScrollTimer.current) {
        clearTimeout(timestampScrollTimer.current);
      }
      if (scrollFrame.current !== null) cancelAnimationFrame(scrollFrame.current);
      if (frames[0] !== null) cancelAnimationFrame(frames[0]);
      if (frames[1] !== null) cancelAnimationFrame(frames[1]);
    };
  }, []);
  useEffect(() => {
    void fetch("/api/config")
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (data) setConfigured(data as { gemini: boolean; deepseek: boolean });
      })
      .catch(() => {});
  }, []);
  const scrollToBottom = useCallback(() => {
    const el = scroll.current;
    if (!el) return;
    const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight);
    if (Math.abs(el.scrollTop - maxScroll) > 1) {
      programmaticScroll.current = true;
      el.scrollTop = maxScroll;
      lastScrollMetrics.current = {
        scrollTop: el.scrollTop,
        scrollHeight: el.scrollHeight,
        clientHeight: el.clientHeight,
      };
      requestAnimationFrame(() => {
        programmaticScroll.current = false;
      });
    }
  }, []);
  const scheduleScrollToBottom = useCallback(() => {
    if (scrollFrame.current !== null) return;
    scrollFrame.current = requestAnimationFrame(() => {
      scrollFrame.current = null;
      if (followRef.current) scrollToBottom();
    });
  }, [scrollToBottom]);
  const handleTranscriptContentResize = useCallback(() => {
    if (followRef.current) scheduleScrollToBottom();
  }, [scheduleScrollToBottom]);
  useEffect(() => {
    if (follow) scheduleScrollToBottom();
  }, [c.segments, c.interim, follow, scheduleScrollToBottom]);
  function handleTranscriptScroll() {
    const el = scroll.current;
    if (!el) return;
    const metrics: ScrollMetrics = {
      scrollTop: el.scrollTop,
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
    };
    const decision = resolveFollowOnScroll({
      currentFollow: followRef.current,
      metrics,
      previousMetrics: lastScrollMetrics.current,
      ignoreProgrammatic:
        programmaticScroll.current || timestampScrollGuard.current,
      ignoreLayoutShift: layoutShiftGuard.current,
    });
    if (programmaticScroll.current) {
      programmaticScroll.current = false;
    }
    lastScrollMetrics.current = metrics;
    if (decision.ignored) return;
    followRef.current = decision.nextFollow;
    setFollow((prev) =>
      prev === decision.nextFollow ? prev : decision.nextFollow,
    );
  }
  const startLayoutShiftGuard = useCallback(() => {
    const [firstFrame, secondFrame] = layoutShiftFrames.current;
    if (firstFrame !== null) cancelAnimationFrame(firstFrame);
    if (secondFrame !== null) cancelAnimationFrame(secondFrame);
    layoutShiftGuard.current = true;
    layoutShiftFrames.current[0] = requestAnimationFrame(() => {
      layoutShiftFrames.current[0] = null;
      layoutShiftFrames.current[1] = requestAnimationFrame(() => {
        layoutShiftFrames.current[1] = null;
        layoutShiftGuard.current = false;
        const el = scroll.current;
        if (el) {
          lastScrollMetrics.current = {
            scrollTop: el.scrollTop,
            scrollHeight: el.scrollHeight,
            clientHeight: el.clientHeight,
          };
        }
      });
    });
  }, []);
  function toggleAssistantPanel() {
    const next = !assistantCollapsedRef.current;
    assistantCollapsedRef.current = next;
    startLayoutShiftGuard();
    setAssistantCollapsed(next);
    if (!next) {
      setRecoveryDrawerOpen(false);
    }
  }
  function revealNotesPanel() {
    if (assistantCollapsedRef.current) {
      assistantCollapsedRef.current = false;
      startLayoutShiftGuard();
      setAssistantCollapsed(false);
    }
    setRecoveryDrawerOpen(false);
    setActiveTab("notes");
  }
  const revealNotesPanelRef = useRef(revealNotesPanel);
  useEffect(() => {
    revealNotesPanelRef.current = revealNotesPanel;
  });
  const handleOpenNotes = useCallback(() => {
    revealNotesPanelRef.current();
  }, []);
  function revealSummaryPanel() {
    if (assistantCollapsedRef.current) {
      assistantCollapsedRef.current = false;
      startLayoutShiftGuard();
      setAssistantCollapsed(false);
    }
    setRecoveryDrawerOpen(false);
    setActiveTab("summary");
  }
  function clearTimestampScrollGuard() {
    timestampScrollGuard.current = false;
    if (timestampScrollTimer.current) {
      clearTimeout(timestampScrollTimer.current);
      timestampScrollTimer.current = null;
    }
  }
  function jumpToLatest() {
    clearTimestampScrollGuard();
    followRef.current = true;
    setFollow(true);
    scrollToBottom();
  }
  const savedSegmentCount = Math.max(0, c.rawSegments.length - c.activeUnsaved);
  const summaryDisabledReason = c.demo
    ? "示例课堂不支持内置总结，请新建或选择课堂。"
    : !c.current
      ? "请先新建或选择课堂。"
      : c.rawSegments.length === 0
        ? "暂无已保存的转写内容，录制并保存转写后即可一键生成总结。"
        : savedSegmentCount === 0
          ? "转写内容正在同步，保存完成后即可一键生成总结。"
          : null;
  const summary = useClassroomSummary({
    classroomId: c.demo ? null : c.current?.id,
    canGenerate: summaryDisabledReason === null,
    settings: c.settings,
    configured,
    onBeforeGenerate: () => c.flushNotes(),
    onAnalysisSaved: c.prependAnalysis,
  });
  const chatDisabledReason = c.demo
    ? "示例课堂不支持内置 AI 问答，请新建或选择课堂。"
    : !c.current
      ? "请先新建或选择课堂。"
      : c.rawSegments.length === 0
        ? "暂无已保存的转写内容，录制并保存转写后即可提问。"
        : savedSegmentCount === 0
          ? "转写内容正在同步，保存完成后即可提问。"
          : null;
  const flushNotesRef = useRef(c.flushNotes);
  const refreshDevicesRef = useRef(c.refreshDevices);
  useEffect(() => {
    flushNotesRef.current = c.flushNotes;
    refreshDevicesRef.current = c.refreshDevices;
  }, [c.flushNotes, c.refreshDevices]);
  const handleChatBeforeSend = useCallback(() => flushNotesRef.current(), []);
  const handleChatStatusChange = useCallback((next: LectureChatStatus) => {
    setChatStatus((prev) =>
      prev.sending === next.sending && prev.hasError === next.hasError
        ? prev
        : next,
    );
  }, []);
  const segmentEditGuardMessage =
    "有未保存的转写片段编辑，请先保存或按 Esc 取消后再切换课堂或离开当前页面。";
  const { unpersistedSegmentIds, refiningSegmentIds } = c;
  const canEditLiveSegment = useCallback(
    (segment: Segment) => {
      if (unpersistedSegmentIds.has(segment.id)) return false;
      if (refiningSegmentIds?.has(segment.id)) return false;
      if (segment.translation_group?.length) {
        for (const memberId of segment.translation_group) {
          if (unpersistedSegmentIds.has(memberId)) return false;
          if (refiningSegmentIds?.has(memberId)) return false;
        }
      }
      return true;
    },
    [unpersistedSegmentIds, refiningSegmentIds],
  );
  const handleLiveEditStart = useCallback(() => {
    if (followRef.current) {
      followRef.current = false;
      setFollow(false);
    }
  }, []);
  const handleLiveFocusSegment = useCallback((segmentId: string) => {
    scrollSeqRef.current += 1;
    setScrollTarget({ segmentId, seq: scrollSeqRef.current });
  }, []);
  const segmentEditor = useSegmentEditor({
    classroomId: c.demo ? null : (c.current?.id ?? null),
    visibleSegments: c.segments,
    showTranslation: translation,
    enabled:
      !c.demo &&
      Boolean(c.current) &&
      !c.busy &&
      !summary.generating,
    canEditSegment: canEditLiveSegment,
    settings: c.settings,
    onApplyOptimistic: c.applySegmentEditOptimistic,
    onCommitSuccess: c.commitSegmentEditResult,
    onRefreshOnConflict: c.refreshSegmentsForConflict,
    markSegmentEdited: c.markSegmentEdited,
    onCancelSegmentEdit: c.cancelSegmentEdit,
    onEditStart: handleLiveEditStart,
    onFocusSegment: handleLiveFocusSegment,
  });
  const { hasActiveEdit } = segmentEditor;
  const activeSegmentEdit = Boolean(segmentEditor.activeEdit);
  useEffect(() => {
    const unload = (e: BeforeUnloadEvent) => {
      if (summary.generating || hasActiveEdit()) {
        e.preventDefault();
        e.returnValue = "";
      }
    };
    window.addEventListener("beforeunload", unload);
    return () => window.removeEventListener("beforeunload", unload);
  }, [summary.generating, hasActiveEdit]);
  const summaryGeneratingGuardMessage =
    "正在生成课堂总结，请等待完成或停止后再切换课堂或离开当前页面。";
  const classroomTitles = useMemo(
    () =>
      Object.fromEntries(c.classrooms.map((item) => [item.id, item.title])),
    [c.classrooms],
  );
  const recording = c.status !== "idle",
    geminiKeyRecovery =
      c.status === "live" &&
      c.fallbackActive &&
      c.failoverProbeState === "auth_failed",
    announcementSessionKey = c.demo ? "demo" : (c.current?.id ?? null),
    isLiveCapture = recording && !c.demo,
    blockingUnsaved = c.blockingUnsaved,
    isRecoveryDrawerOpen =
      recoveryDrawerOpen && c.syncScope.totalQuarantinedCount > 0,
    locked =
      recording ||
      c.importing ||
      c.busy ||
      summary.generating ||
      blockingUnsaved > 0 ||
      c.translationPending > 0,
    canResumeDuringTranslation = Boolean(c.current && !c.demo),
    canAppendImportToCurrent = Boolean(
      c.current &&
        !c.demo &&
        !recording &&
        !c.importing &&
        !c.busy &&
        c.translationPending === 0,
    ),
    appendCurrentImportDisabledReason = !c.current || c.demo
      ? "当前页面没有可追加的活跃课堂"
      : recording
        ? "正在录音，请先停止听讲后再追加导入。"
        : c.importing
          ? "正在导入音视频，请等待完成或取消。"
          : c.busy
            ? "正在加载课堂数据，请稍候再试。"
            : c.translationPending > 0
              ? "当前课堂仍有进行中的翻译任务，请等待翻译完成后再追加导入。"
              : "",
    importTransitionDisabledReason = recording
      ? "正在录音，请先停止听讲后再新建课堂导入。"
      : c.importing
        ? "正在导入音视频，请等待完成或取消。"
        : c.busy
          ? "正在加载课堂数据，请稍候再试。"
          : summary.generating
            ? summaryGeneratingGuardMessage
            : activeSegmentEdit
              ? segmentEditGuardMessage
              : c.translationPending > 0
                ? "当前课堂仍有待完成的翻译任务，请等待翻译完成后再新建课堂。"
                : blockingUnsaved > 0
                  ? c.activeSyncPaused
                    ? "当前课堂自动保存已暂停，请重试同步或导出备份后再新建课堂。"
                    : "当前课堂仍有未保存的转写，请等待同步完成后再新建课堂。"
                  : "",
    startDisabled =
      c.busy ||
      c.importing ||
      (c.translationPending > 0 && !canResumeDuringTranslation),
    recordDisabledReason =
      c.status === "stopping"
        ? "正在收尾当前录音，请稍候…"
        : c.importing
          ? "正在导入音视频，请等待完成或取消…"
          : !recording && c.busy
            ? "正在加载课堂数据，请稍候…"
            : !recording &&
                c.translationPending > 0 &&
                !canResumeDuringTranslation
              ? "正在等待翻译同步完成…"
              : "",
    navigationLockedReason = recording
      ? "正在录音，请先停止听讲再离开当前页面。"
      : c.importing
        ? "正在导入音视频，请等待完成或取消后再离开当前页面。"
        : c.busy
          ? "正在加载课堂数据，请稍候再离开当前页面。"
          : summary.generating
            ? summaryGeneratingGuardMessage
            : c.translationPending > 0
              ? "正在等待翻译同步完成，请稍候再离开当前页面。"
              : blockingUnsaved > 0
                ? c.activeSyncPaused
                  ? "当前课堂自动保存已暂停，请重试同步或导出备份后再离开。"
                  : "仍有未保存的课堂转写，请等待同步完成后再离开。"
                : "";
  useEffect(() => {
    const tracker =
      announcementTrackerRef.current ??
      (announcementTrackerRef.current = createTranscriptAnnouncementTracker());
    const nextAnnouncement = tracker.update({
      sessionKey: announcementSessionKey,
      segments: c.segments,
      isLiveCapture,
      showTranslation: translationRef.current,
    });
    if (nextAnnouncement !== null) {
      setLiveAnnouncement((prev) =>
        prev === nextAnnouncement ? prev : nextAnnouncement,
      );
    }
  }, [announcementSessionKey, c.segments, isLiveCapture]);
  const notesAuthError =
    c.notesErrorInfo &&
    isAuthRecoveryError(c.notesErrorInfo) &&
    c.notesErrorInfo !== dismissedNotesError
      ? c.notesErrorInfo
      : null;
  const exportBannerActive = Boolean(c.exportError);
  const bannerError = c.exportError ?? c.errorInfo ?? notesAuthError;
  const reconnectHref =
    "/signin-with-chatgpt?return_to=" +
    encodeURIComponent(
      c.current && !c.demo ? `/?classroom=${c.current.id}` : "/",
    );
  const searchQuery =
    searchState.sessionKey === announcementSessionKey ? searchState.query : "";
  const matchIndex =
    searchState.sessionKey === announcementSessionKey
      ? searchState.matchIndex
      : 0;
  const trimmedSearch = searchQuery.trim();
  const matchedIndices = useMemo(
    () => findMatchingSegmentIndices(c.segments, trimmedSearch),
    [c.segments, trimmedSearch],
  );
  const clampedMatchIndex = matchedIndices.length
    ? Math.min(matchIndex, matchedIndices.length - 1)
    : 0;
  const renameDisabled =
    c.demo ||
    !c.current ||
    c.busy ||
    c.importing ||
    c.status === "connecting" ||
    c.status === "stopping";
  const renameDisabledReason = c.demo
    ? "演示模式不支持重命名"
    : !c.current
      ? "请先创建或开始一堂课"
      : c.status === "connecting"
        ? "正在连接课堂，请稍候重命名"
        : c.status === "stopping"
          ? "正在收尾录音，请稍候重命名"
          : c.busy
            ? "正在加载课堂数据，请稍候重命名"
            : undefined;
  function jumpToSegment(
    segmentId: string,
    options?: { timestampMs?: number | null; autoClearHighlight?: boolean },
  ) {
    if (scrollFrame.current !== null) {
      cancelAnimationFrame(scrollFrame.current);
      scrollFrame.current = null;
    }
    clearTimestampScrollGuard();
    timestampScrollGuard.current = true;
    const el = scroll.current;
    if (el) {
      el.addEventListener("scrollend", clearTimestampScrollGuard, {
        once: true,
      });
    }
    timestampScrollTimer.current = setTimeout(clearTimestampScrollGuard, 700);
    followRef.current = false;
    setFollow(false);
    setActiveTimestampMs(options?.timestampMs ?? null);
    setHighlightedSegmentId(segmentId);
    scrollSeqRef.current += 1;
    setScrollTarget({ segmentId, seq: scrollSeqRef.current });
    if (highlightTimer.current) {
      clearTimeout(highlightTimer.current);
      highlightTimer.current = null;
    }
    if (options?.autoClearHighlight !== false) {
      highlightTimer.current = setTimeout(() => {
        setHighlightedSegmentId(null);
        setActiveTimestampMs(null);
        highlightTimer.current = null;
      }, 3500);
    }
  }
  function handleTimestampJump(offsetMs: number) {
    const target = findNearestDisplaySegmentByTimestamp(
      c.rawSegments,
      c.segments,
      offsetMs,
    );
    if (!target) return;
    jumpToSegment(target.id, { timestampMs: offsetMs, autoClearHighlight: true });
  }
  const handleTimestampJumpRef = useRef(handleTimestampJump);
  useEffect(() => {
    handleTimestampJumpRef.current = handleTimestampJump;
  });
  const bookmarkedSegments = useMemo(
    () => c.segments.filter((seg) => Boolean(seg.bookmarked)),
    [c.segments],
  );
  const latestSegment =
    c.segments.length > 0 ? c.segments[c.segments.length - 1] : null;
  const segmentsRef = useRef(c.segments);
  useEffect(() => {
    segmentsRef.current = c.segments;
  }, [c.segments]);
  const { getCurrentElapsedMs } = c;
  const getCurrentNotesTimestampMs = useCallback((): number | null => {
    const elapsed = getCurrentElapsedMs();
    if (elapsed > 0) return elapsed;
    const currentSegments = segmentsRef.current;
    return currentSegments.length > 0
      ? currentSegments[currentSegments.length - 1].offset_ms
      : 0;
  }, [getCurrentElapsedMs]);
  const handleNotesBookmarkClick = useCallback(
    (segment: { id: string; offset_ms: number }) => {
      handleTimestampJumpRef.current(segment.offset_ms);
    },
    [],
  );
  const onSummaryTimestampClick = useCallback((offsetMs: number) => {
    handleTimestampJumpRef.current(offsetMs);
  }, []);
  const analysisTimestampOffsets = useMemo(() => {
    const map = new Map<string, Set<number>>();
    for (const a of c.analyses) {
      map.set(a.id, collectSummaryMarkdownTimestampOffsets(a.content));
    }
    return map;
  }, [c.analyses]);
  function handleSearchChange(nextQuery: string) {
    setSearchState({
      sessionKey: announcementSessionKey,
      query: nextQuery,
      matchIndex: 0,
    });
    const nextTrimmed = nextQuery.trim();
    if (!nextTrimmed) {
      if (highlightTimer.current) {
        clearTimeout(highlightTimer.current);
        highlightTimer.current = null;
      }
      setHighlightedSegmentId(null);
      setActiveTimestampMs(null);
      if (searchQuery.trim()) {
        jumpToLatest();
      }
      return;
    }
    const nextMatches = findMatchingSegmentIndices(c.segments, nextTrimmed);
    if (nextMatches.length > 0) {
      const target = c.segments[nextMatches[0]];
      if (target) {
        jumpToSegment(target.id, {
          timestampMs: null,
          autoClearHighlight: false,
        });
      }
    } else {
      setHighlightedSegmentId(null);
      setActiveTimestampMs(null);
    }
  }
  function stepSearchMatch(delta: number) {
    if (!matchedIndices.length) return;
    const nextPos =
      (clampedMatchIndex + delta + matchedIndices.length) %
      matchedIndices.length;
    setSearchState({
      sessionKey: announcementSessionKey,
      query: searchQuery,
      matchIndex: nextPos,
    });
    const target = c.segments[matchedIndices[nextPos]];
    if (target) {
      jumpToSegment(target.id, {
        timestampMs: null,
        autoClearHighlight: false,
      });
    }
  }
  const groupedClassrooms = useMemo(() => {
    const byFolder = new Map<
      string,
      { id: string; name: string; items: Classroom[] }
    >();
    const unfiled: Classroom[] = [];
    for (const item of c.classrooms) {
      if (item.folder_id && item.folder_name) {
        const existing = byFolder.get(item.folder_id);
        if (existing) {
          existing.items.push(item);
        } else {
          byFolder.set(item.folder_id, {
            id: item.folder_id,
            name: item.folder_name,
            items: [item],
          });
        }
      } else {
        unfiled.push(item);
      }
    }
    const groups = [...byFolder.values()].sort((a, b) =>
      a.name.localeCompare(b.name, undefined, { sensitivity: "base" }),
    );
    return { groups, unfiled };
  }, [c.classrooms]);
  const folderCatalog = useFolderCatalog({ enabled: newOpen });
  function openNewClassroom() {
    if (hasActiveEdit()) {
      c.setError(segmentEditGuardMessage);
      return;
    }
    setNewOpen(true);
  }
  async function create() {
    if (hasActiveEdit()) {
      c.setError(segmentEditGuardMessage);
      setNewOpen(false);
      return;
    }
    if (summary.generating) {
      c.setError(summaryGeneratingGuardMessage);
      setNewOpen(false);
      return;
    }
    if (!(await c.flushNotes())) {
      revealNotesPanel();
      setNewOpen(false);
      return;
    }
    try {
      await c.newClassroom(title.trim(), newFolderId || null);
      setNewOpen(false);
      setTitle("");
      setNewFolderId("");
    } catch (e) {
      if (c.hasPendingNotes()) {
        revealNotesPanel();
      }
      c.setErrorInfo(toRecoveryError(e));
    }
  }
  function beforeNavigate(): boolean | Promise<boolean> {
    if (hasActiveEdit()) {
      c.setError(segmentEditGuardMessage);
      return false;
    }
    return guardClassroomLeave({
      recording: recording || c.importing,
      busy: c.busy,
      summaryGenerating: summary.generating,
      unsaved: blockingUnsaved,
      translationPending: c.translationPending,
      hasPendingNotes: c.hasPendingNotes,
      flushSaves: c.drainPendingSaves,
      flushNotes: () => c.flushNotes(),
      onBlocked: c.setError,
      onNotesFailed: () => revealNotesPanel(),
    });
  }
  async function openRecords() {
    if (hasActiveEdit()) {
      c.setError(segmentEditGuardMessage);
      return;
    }
    const allowed = await guardClassroomLeave({
      recording: recording || c.importing,
      busy: c.busy,
      summaryGenerating: summary.generating,
      unsaved: blockingUnsaved,
      translationPending: c.translationPending,
      hasPendingNotes: c.hasPendingNotes,
      flushSaves: c.drainPendingSaves,
      flushNotes: () => c.flushNotes(),
      onBlocked: c.setError,
      onNotesFailed: () => revealNotesPanel(),
    });
    if (allowed) {
      router.push("/records");
    }
  }
  async function switchClassroom(id: string) {
    if (id === c.current?.id && !c.demo) return;
    if (hasActiveEdit()) {
      c.setError(segmentEditGuardMessage);
      return;
    }
    if (summary.generating) {
      c.setError(summaryGeneratingGuardMessage);
      return;
    }
    if (!(await c.flushNotes())) {
      revealNotesPanel();
      return;
    }
    const switched = await c.loadClassroom(id);
    if (!switched && c.hasPendingNotes()) {
      revealNotesPanel();
    }
  }
  async function enterDemo() {
    if (hasActiveEdit()) {
      c.setError(segmentEditGuardMessage);
      return;
    }
    if (summary.generating) {
      c.setError(summaryGeneratingGuardMessage);
      return;
    }
    if (!(await c.flushNotes())) {
      revealNotesPanel();
      return;
    }
    const entered = await c.showDemo();
    if (!entered && c.hasPendingNotes()) {
      revealNotesPanel();
    }
  }
  function openMcp(value: boolean) {
    setMcpOpen(value);
  }
  function openConnectionSettings() {
    setStartPrompt(null);
    setSummarySettingsIntent(false);
    setSettingsOpen(true);
    void c.refreshDevices();
  }
  const openSummarySettings = useCallback(() => {
    setStartPrompt(null);
    setSummarySettingsIntent(true);
    setSettingsOpen(true);
    void refreshDevicesRef.current();
  }, []);
  const importMissingKeys = resolveMissingConnectionKeys(c.settings, configured);
  function begin() {
    const missing = resolveMissingConnectionKeys(c.settings, configured);
    if (missing) {
      setSummarySettingsIntent(false);
      setStartPrompt(missing);
      setSettingsOpen(true);
      void c.refreshDevices();
      return;
    }
    void c.start();
  }
  return (
    <>
      <AppShell
        className="workspace-shell"
        mainClassName="workspace"
        onBeforeNavigate={beforeNavigate}
        navigationLocked={locked}
        navigationLockedReason={navigationLockedReason}
        onLockedNavigate={() => {
          if (navigationLockedReason) c.setError(navigationLockedReason);
        }}
        headerContent={
          <>
            <span className="header-caption">全英课堂 · 听懂每一个知识点</span>
            <div className="top-actions">
              <button
                className="outline-btn records-nav"
                disabled={locked}
                onClick={() => void openRecords()}
              >
                <History size={16} aria-hidden="true" />
                课堂记录
              </button>
              <span className="private-label">
                <span aria-hidden="true" />
                本地课堂空间
              </span>
              <button
                className="icon-btn"
                aria-label="连接设置"
                onClick={openConnectionSettings}
              >
                <Settings2 size={19} aria-hidden="true" />
              </button>
              <Link
                className="avatar"
                title="打开本地课堂"
                aria-label="打开本地课堂"
                href="/signin-with-chatgpt?return_to=/"
              >
                L
              </Link>
            </div>
          </>
        }
        footer={
          <footer className="page-footer">
            <span>
              <span className="status-dot active" aria-hidden="true" />
              {c.demo
                ? "当前显示预置示例"
                : c.unsaved
                  ? "课堂内容等待同步"
                  : "课堂文本与笔记保存在私密空间"}
            </span>
            <span lang="en">Listen. Understand. Connect.</span>
          </footer>
        }
      >
        <section className="page-heading">
          <div className="page-heading-copy">
            <h1>
              专注听讲，理解更多<span>。</span>
            </h1>
            <p>让语言不再成为课堂的边界</p>
          </div>
          <div className="page-heading-actions">
            <button
              type="button"
              className="outline-btn summary-shortcut-btn"
              onClick={revealSummaryPanel}
            >
              {summary.generating ? (
                <Loader2
                  size={15}
                  className="summary-spinner"
                  aria-hidden="true"
                />
              ) : (
                <Sparkles size={15} aria-hidden="true" />
              )}
              {summary.generating ? "课堂总结 · 生成中" : "课堂总结"}
              {!summary.generating && summary.error && (
                <>
                  <span
                    className="unsaved-dot"
                    style={{ background: "var(--destructive)" }}
                    aria-hidden="true"
                  />
                  <span className="sr-only">（总结生成失败）</span>
                </>
              )}
            </button>
            <button
              type="button"
              className="outline-btn assistant-toggle-btn"
              aria-expanded={!assistantCollapsed}
              aria-controls="assistant-panel"
              onClick={toggleAssistantPanel}
            >
              {assistantCollapsed ? (
                <PanelRightOpen size={15} aria-hidden="true" />
              ) : (
                <PanelRightClose size={15} aria-hidden="true" />
              )}
              {assistantCollapsed ? "展开助手" : "收起助手"}
              {assistantCollapsed &&
                (() => {
                  const statuses: string[] = [];
                  if (summary.generating) statuses.push("正在生成课堂总结");
                  else if (summary.error) statuses.push("课堂总结生成失败");
                  if (c.notesConflict) statuses.push("笔记存在版本冲突");
                  else if (c.notesSaveState === "error")
                    statuses.push("笔记保存失败");
                  else if (c.dirty) statuses.push("有未保存笔记");
                  if (!statuses.length) return null;
                  const hasError =
                    (!summary.generating && Boolean(summary.error)) ||
                    c.notesSaveState === "error" ||
                    c.notesConflict;
                  return (
                    <>
                      {summary.generating ? (
                        <Loader2
                          size={13}
                          className="summary-spinner"
                          aria-hidden="true"
                        />
                      ) : (
                        <span
                          className="unsaved-dot"
                          style={
                            hasError
                              ? { background: "var(--destructive)" }
                              : undefined
                          }
                          aria-hidden="true"
                        />
                      )}
                      <span className="sr-only">（{statuses.join("，")}）</span>
                    </>
                  );
                })()}
            </button>
          </div>
        </section>
        {summary.generating && (
          <div className="summary-guard-banner" role="status">
            <Info size={16} aria-hidden="true" />
            <span>{summaryGeneratingGuardMessage}</span>
          </div>
        )}
        <RecoveryBanner
          error={bannerError}
          reconnectHref={reconnectHref}
          reauthenticating={c.reauthenticating}
          onReconnect={() => {
            setDismissedNotesError(null);
            void c.reauthenticate();
          }}
          retryLabel={
            exportBannerActive
              ? c.exporting
                ? "正在重试…"
                : "重试导出"
              : undefined
          }
          retryDisabled={exportBannerActive ? c.exporting : undefined}
          onRetry={
            exportBannerActive ? () => void c.retryExport() : undefined
          }
          secondaryLabel={exportBannerActive ? "仍导出本地快照" : undefined}
          secondaryDisabled={exportBannerActive ? c.exporting : undefined}
          onSecondaryAction={
            exportBannerActive ? () => c.exportLocalSnapshot() : undefined
          }
          onDismiss={() => {
            if (exportBannerActive) {
              c.clearExportError();
            } else {
              if (c.errorInfo) c.setError("");
              if (notesAuthError) setDismissedNotesError(notesAuthError);
            }
          }}
        />
        {c.audioStorageWarning && !c.demo && (
          <div className="storage-warning-banner" role="status">
            <span>{c.audioStorageWarning}</span>
            <button
              type="button"
              className="outline-btn"
              onClick={c.dismissAudioStorageWarning}
            >
              知道了
            </button>
          </div>
        )}
        {c.journalStorageState === "unavailable" && !c.demo && (
          <div className="storage-warning-banner" role="alert">
            <span>
              浏览器本地存储不可用，离线或刷新页面可能丢失未同步内容，请及时导出 Markdown 备份。
            </span>
            <button
              type="button"
              className="outline-btn"
              disabled={c.exporting}
              aria-busy={c.exporting || undefined}
              onClick={() => void c.exportClassroom()}
            >
              {c.exporting ? (
                <Loader2
                  size={14}
                  className="summary-spinner"
                  aria-hidden="true"
                />
              ) : (
                <Download size={14} aria-hidden="true" />
              )}
              {c.exporting ? "正在导出…" : "导出 Markdown"}
            </button>
          </div>
        )}
        <section className="session-bar">
          <div className="session-icon">
            <BookOpen size={21} aria-hidden="true" />
          </div>
          <div className="session-name">
            <InlineTitleRename
              classroomId={c.demo ? null : (c.current?.id ?? null)}
              title={c.current?.title ?? ""}
              revision={c.current?.revision ?? 0}
              disabled={renameDisabled}
              disabledReason={renameDisabledReason}
              reconnectHref={reconnectHref}
              onBeforeRename={c.prepareRename}
              onRenamed={c.applyRenamedClassroom}
            >
              {c.classrooms.length > 0 ? (
                <Select
                  value={c.demo ? "demo" : c.current?.id || "none"}
                  onValueChange={(id) => void switchClassroom(id)}
                  disabled={locked}
                >
                  <SelectTrigger
                    className="classroom-select"
                    aria-label="选择课堂"
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="none" disabled>
                      选择一堂课
                    </SelectItem>
                    {c.demo && (
                      <SelectItem value="demo" disabled>
                        Introduction to Machine Learning · 演示
                      </SelectItem>
                    )}
                    {groupedClassrooms.groups.map((group) => (
                      <SelectGroup key={group.id}>
                        <SelectLabel>{group.name}</SelectLabel>
                        {group.items.map((x) => (
                          <SelectItem key={x.id} value={x.id}>
                            {x.title}
                          </SelectItem>
                        ))}
                      </SelectGroup>
                    ))}
                    {groupedClassrooms.unfiled.length > 0 && (
                      <SelectGroup>
                        <SelectLabel>未归类</SelectLabel>
                        {groupedClassrooms.unfiled.map((x) => (
                          <SelectItem key={x.id} value={x.id}>
                            {x.title}
                          </SelectItem>
                        ))}
                      </SelectGroup>
                    )}
                  </SelectContent>
                </Select>
              ) : (
                <strong>
                  {c.demo ? "Introduction to Machine Learning" : "我的英语课堂"}
                </strong>
              )}
            </InlineTitleRename>
            <span>
              {c.demo
                ? "示例课堂 · 预置内容，不采集音频"
                : c.current
                  ? new Date(c.current.created_at).toLocaleDateString("zh-CN") +
                    " · " +
                    c.segments.length +
                    " 段课堂内容"
                  : "准备就绪 · 开始你的第一堂课"}
            </span>
          </div>
          <div className="session-badges">
            <span>EN → 中文</span>
            <span
              className={c.fallbackActive ? "badge-fallback" : undefined}
              title={
                c.fallbackActive
                  ? {
                      probing:
                        "Live 连接异常，已自动降级为分段转写，正在后台检测恢复",
                      exhausted:
                        "Live 连接异常，已自动降级为分段转写，后台恢复已停止，可手动重试实时转写",
                      manual_retrying:
                        "正在尝试重新连接 Gemini Live 实时转写",
                      auth_failed:
                        "Live 认证失败，后台恢复已停止，请检查连接设置",
                      idle: "Live 连接异常，已自动降级为分段转写",
                    }[c.failoverProbeState]
                  : undefined
              }
            >
              <Radio size={13} aria-hidden="true" />{" "}
              {c.fallbackActive
                ? "自动降级 · 分段"
                : c.activeMode === "live"
                  ? "Gemini Live"
                  : "Gemini 分段"}
            </span>
          </div>
          <button
            className="icon-btn"
            title="新建课堂"
            aria-label="新建课堂"
            disabled={locked}
            onClick={openNewClassroom}
          >
            <Plus size={18} aria-hidden="true" />
          </button>
          <button
            className="icon-btn"
            title={c.exporting ? "正在导出…" : "导出课堂"}
            aria-label={c.exporting ? "正在导出课堂" : "导出课堂"}
            aria-busy={c.exporting || undefined}
            disabled={
              c.exporting ||
              (!c.segments.length &&
                !c.notes &&
                !c.activeUnsaved &&
                !(
                  c.current &&
                  c.quarantined.some((item) => item.classroomId === c.current?.id)
                ))
            }
            onClick={() => {
              const targetSessionKey = announcementSessionKey;
              void c.exportClassroom((payload) => {
                setExportDialog({
                  sessionKey: targetSessionKey,
                  data: payload.data,
                  partial: payload.options?.partial,
                  stale: payload.options?.stale,
                  markBackupExported: payload.markBackupExported,
                });
              });
            }}
          >
            {c.exporting ? (
              <Loader2
                size={18}
                className="summary-spinner"
                aria-hidden="true"
              />
            ) : (
              <Download size={18} aria-hidden="true" />
            )}
          </button>
        </section>
        <div
          className={
            "work-grid" + (assistantCollapsed ? " assistant-collapsed" : "")
          }
        >
          <section className="transcript-panel">
            <div className="panel-heading">
              <h2>
                <AudioLines size={18} aria-hidden="true" />
                实时课堂
              </h2>
              <div className="panel-heading-actions">
                <CopyTranscriptButton
                  segments={c.segments}
                  showTranslation={translation}
                  speakerLabels={c.speakerLabels}
                  onError={c.setError}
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
            {c.segments.length > 0 && (
              <TranscriptSearchBar
                className="live-transcript-search"
                query={searchQuery}
                onQueryChange={handleSearchChange}
                matchCount={matchedIndices.length}
                activeMatchIndex={clampedMatchIndex}
                onStepMatch={stepSearchMatch}
                placeholder="搜索双语课堂内容..."
              />
            )}
            <div className="transcript-toolbar">
              <LiveStatusRegion as="span">
                <span
                  aria-hidden="true"
                  className={
                    c.status === "live" && c.fallbackActive
                      ? "status-dot fallback"
                      : recording || c.demo
                        ? "status-dot active"
                        : "status-dot"
                  }
                />
                {c.demo
                  ? "演示模式"
                  : c.capturePaused && recording
                    ? "音频采集已暂停 · 等待恢复"
                    : c.status === "live" && c.fallbackActive
                      ? {
                          probing: "自动降级 · 分段转写（后台恢复中）",
                          exhausted: "自动降级 · 分段转写（后台恢复已停止）",
                          manual_retrying: "正在重试 Gemini Live 实时转写…",
                          auth_failed:
                            "自动降级 · 分段转写（Live 认证失败，恢复已停止）",
                          idle: "自动降级 · 分段转写",
                        }[c.failoverProbeState]
                      : {
                        idle: "等待开始",
                        connecting: "连接麦克风与 Gemini…",
                        live: "正在听讲",
                        reconnecting: "正在重连 · 暂存音频",
                        stopping: "正在收尾…",
                      }[c.status]}
              </LiveStatusRegion>
              <div className="transcript-toolbar-actions">
                {latestSegment && (Boolean(c.current) || c.demo) && (
                  <button
                    type="button"
                    className={
                      latestSegment.bookmarked
                        ? "toolbar-inline-btn quick-bookmark-btn is-bookmarked"
                        : "toolbar-inline-btn quick-bookmark-btn"
                    }
                    aria-pressed={Boolean(latestSegment.bookmarked)}
                    title={
                      latestSegment.bookmarked
                        ? "取消收藏最新转写片段"
                        : "一键收藏最新转写片段"
                    }
                    onClick={() =>
                      void c.toggleSegmentBookmark(
                        latestSegment,
                        !latestSegment.bookmarked,
                      )
                    }
                  >
                    <Bookmark
                      size={12}
                      aria-hidden="true"
                      fill={latestSegment.bookmarked ? "currentColor" : "none"}
                    />
                    {latestSegment.bookmarked ? "已收藏最新" : "收藏最新"}
                  </button>
                )}
                {geminiKeyRecovery && !c.captureAlert && (
                  <button
                    type="button"
                    className="toolbar-inline-btn"
                    onClick={openConnectionSettings}
                  >
                    打开连接设置
                  </button>
                )}
                {c.status === "live" &&
                  c.fallbackActive &&
                  !c.captureAlert &&
                  (c.failoverProbeState === "exhausted" ||
                    c.failoverProbeState === "manual_retrying") && (
                    <button
                      type="button"
                      className="toolbar-inline-btn"
                      disabled={c.failoverProbeState === "manual_retrying"}
                      onClick={() => void c.retryLiveNow()}
                    >
                      {c.failoverProbeState === "manual_retrying"
                        ? "正在重连…"
                        : "重试实时转写"}
                    </button>
                  )}
                {!follow && (c.segments.length > 0 || Boolean(c.interim)) && (
                  <span className="follow-paused-label">已暂停自动跟随</span>
                )}
              </div>
            </div>
            <div className="transcript-body">
              <div
                className="transcript-scroll"
                ref={scroll}
                onScroll={handleTranscriptScroll}
                role="region"
                tabIndex={0}
                aria-label="课堂转写"
              >
                <div>
                  {c.segments.length ? (
                    <TranscriptList
                      segments={c.segments}
                      showTranslation={translation}
                      onRetryTranslation={c.retryTranslation}
                      scrollContainerRef={scroll}
                      onContentResize={handleTranscriptContentResize}
                      highlightedSegmentId={highlightedSegmentId}
                      searchQuery={trimmedSearch}
                      scrollTarget={scrollTarget}
                      segmentEditor={segmentEditor}
                      speakerLabels={c.speakerLabels}
                      availableSpeakers={c.availableSpeakers}
                      speakerEditable={Boolean(c.current) || c.demo}
                      onAssignSpeaker={c.assignSegmentSpeaker}
                      onRenameSpeaker={c.renameSpeakerLabel}
                      bookmarkable={Boolean(c.current) || c.demo}
                      onToggleBookmark={c.toggleSegmentBookmark}
                    />
                  ) : (
                    <div className="empty-class">
                      <div className="empty-wave">
                        <AudioLines size={44} aria-hidden="true" />
                      </div>
                      <h3>准备好，开始听讲</h3>
                      <p>
                        连接 Gemini 与翻译接口，开启麦克风。
                        <br />
                        英文原文与中文翻译将在这里同步呈现。
                      </p>
                      <button
                        className="text-btn"
                        disabled={locked}
                        onClick={() => void enterDemo()}
                      >
                        <Play size={14} aria-hidden="true" />
                        先体验示例课堂
                      </button>
                      <div className="empty-steps">
                        <span>
                          <b>01</b> 连接模型
                        </span>
                        <span>
                          <b>02</b> 开启麦克风
                        </span>
                        <span>
                          <b>03</b> 专注课堂
                        </span>
                      </div>
                    </div>
                  )}
                </div>
                {c.interim && (
                  <div aria-live="off">
                    <article className="transcript-row">
                      <span className="timestamp" lang="en">
                        LIVE
                      </span>
                      <p className="english pending" lang="en">
                        {c.interim}
                      </p>
                    </article>
                  </div>
                )}
              </div>
              <LiveStatusRegion as="div" className="sr-only">
                {liveAnnouncement}
              </LiveStatusRegion>
              {!follow && (c.segments.length > 0 || Boolean(c.interim)) && (
                <button
                  type="button"
                  className="jump-latest-btn"
                  onClick={jumpToLatest}
                >
                  <ArrowDown size={14} aria-hidden="true" />
                  回到最新
                </button>
              )}
            </div>
            {c.syncScope.showSyncBar && (
              <div className="sync-bar" role="status">
                <div className="sync-bar-left">
                  {c.syncScope.hasRetryableWork && (
                    <>
                      <span className="sync-bar-label">
                        {c.syncScope.pendingSyncLabel}
                      </span>
                      <button
                        type="button"
                        className="sync-bar-primary-btn"
                        onClick={() => void c.flush()}
                      >
                        {c.syncScope.primaryRetryLabel}
                      </button>
                    </>
                  )}
                  {c.translationPending > 0 && (
                    <span className="sync-bar-translation">
                      {c.draftPending > 0 && `${c.draftPending} 段正在翻译`}
                      {c.refining &&
                        `${c.draftPending > 0 ? " · " : ""}正在衔接与润色已完成译文`}
                      {c.thinkingActive
                        ? " · 模型正在思考"
                        : c.settings.translationStream && c.streamCharacters > 0
                          ? ` · 流式已接收 ${c.streamCharacters} 字`
                          : ""}
                    </span>
                  )}
                </div>
                {c.syncScope.totalQuarantinedCount > 0 && (
                  <div className="sync-bar-right">
                    <span className="sync-bar-quarantine-count">
                      {c.syncScope.totalQuarantinedCount} 段已隔离
                    </span>
                    <button
                      type="button"
                      className={
                        "sync-bar-drawer-btn" +
                        (isRecoveryDrawerOpen ? " is-active" : "")
                      }
                      aria-expanded={isRecoveryDrawerOpen}
                      aria-controls="quarantine-recovery-drawer"
                      onClick={() => setRecoveryDrawerOpen((open) => !open)}
                    >
                      管理异常分段
                    </button>
                  </div>
                )}
              </div>
            )}
            {c.captureAlert && (
              <div
                className={
                  "capture-alert-bar " +
                  (c.captureAlert.kind === "stalled" ? "is-stalled" : "is-info")
                }
                role={c.captureAlert.kind === "stalled" ? "alert" : "status"}
              >
                <span className="capture-alert-copy">
                  {c.captureAlert.kind !== "stalled" && (
                    <Info
                      size={15}
                      className="capture-alert-icon"
                      aria-hidden="true"
                    />
                  )}
                  <span>{c.captureAlert.message}</span>
                </span>
                <div className="capture-alert-actions">
                  {c.captureAlert.kind === "stalled" && (
                    <button
                      type="button"
                      className="capture-resume-btn"
                      onClick={() => void c.resumeCapture()}
                    >
                      恢复采集
                    </button>
                  )}
                  {c.captureAlert.kind === "fallback" &&
                    c.captureAlert.source === "live-failover" &&
                    c.fallbackActive &&
                    (c.failoverProbeState === "auth_failed" ? (
                      <button
                        type="button"
                        className="capture-retry-btn"
                        onClick={openConnectionSettings}
                      >
                        打开连接设置
                      </button>
                    ) : c.status === "live" ? (
                      <button
                        type="button"
                        className="capture-retry-btn"
                        disabled={c.failoverProbeState === "manual_retrying"}
                        onClick={() => void c.retryLiveNow()}
                      >
                        {c.failoverProbeState === "manual_retrying"
                          ? "正在重连…"
                          : "重试实时转写"}
                      </button>
                    ) : null)}
                  {c.captureAlert.kind === "fallback" && (
                    <button
                      type="button"
                      className="capture-dismiss-btn"
                      onClick={c.dismissCaptureAlert}
                    >
                      知道了
                    </button>
                  )}
                </div>
              </div>
            )}
            <footer className={"record-bar " + (recording ? "recording" : "")}>
              <div className="record-state">
                <span className="mic-bubble">
                  <Mic size={17} aria-hidden="true" />
                </span>
                <div>
                  <strong>
                    {recording
                      ? c.capturePaused
                        ? "音频采集已暂停"
                        : "正在使用麦克风"
                      : "系统麦克风"}
                  </strong>
                  {recording ? (
                    <LevelMeter
                      subscribe={c.subscribeLevel}
                      getLevel={c.getLevel}
                    />
                  ) : (
                    <span>仅在开始听讲后采集声音</span>
                  )}
                </div>
              </div>
              <div className="record-actions">
                {recordDisabledReason && (
                  <span className="record-status-hint" role="status">
                    {recordDisabledReason}
                  </span>
                )}
                <RecordingTimer
                  running={recording && !c.capturePaused}
                  baseMs={c.elapsedBase}
                  startedAt={c.recordingStartedAt}
                />
                {!recording && (
                  <label
                    className="record-retain-toggle"
                    title="开启后将实时录音压缩保存在当前浏览器 IndexedDB，供详情页按时间戳回放，不会上传远端"
                  >
                    <input
                      type="checkbox"
                      checked={c.settings.retainLocalAudio}
                      disabled={locked || c.importing || c.busy}
                      onChange={(e) => {
                        try {
                          c.setSettings({
                            ...c.settings,
                            retainLocalAudio: e.target.checked,
                          });
                        } catch {
                          // Ignore localStorage persistence failure when storage is restricted.
                        }
                      }}
                    />
                    <span>本地保留录音</span>
                  </label>
                )}
                {!recording && (
                  <button
                    type="button"
                    className="outline-btn import-trigger-btn"
                    disabled={
                      c.importing ||
                      c.busy ||
                      summary.generating ||
                      (!canAppendImportToCurrent && (locked || activeSegmentEdit))
                    }
                    title={
                      !canAppendImportToCurrent && (locked || activeSegmentEdit)
                        ? importTransitionDisabledReason
                        : undefined
                    }
                    onClick={() => setImportOpen(true)}
                  >
                    <FileUp size={16} aria-hidden="true" />
                    导入音视频
                  </button>
                )}
                {c.status === "connecting" ? (
                  <button
                    type="button"
                    className="primary-btn cancel-btn"
                    onClick={() => void c.cancelConnect()}
                  >
                    <X size={15} aria-hidden="true" />
                    取消连接
                  </button>
                ) : recording ? (
                  <button
                    type="button"
                    className="primary-btn stop-btn"
                    disabled={c.status === "stopping"}
                    onClick={() => void c.stop()}
                  >
                    <Square size={14} aria-hidden="true" />
                    {c.status === "stopping" ? "正在停止…" : "停止听讲"}
                  </button>
                ) : (
                  <button
                    type="button"
                    className="primary-btn"
                    disabled={startDisabled}
                    onClick={begin}
                  >
                    <Mic size={16} aria-hidden="true" />
                    {c.segments.length && !c.demo ? "继续听讲" : "开始听讲"}
                  </button>
                )}
              </div>
            </footer>
          </section>
          {!assistantCollapsed && (
          <aside id="assistant-panel" className="assistant-panel">
            <div className="panel-heading">
              <h2>
                <Sparkles size={18} aria-hidden="true" />
                学习助手
              </h2>
              <span className="ai-label">内置 AI</span>
            </div>
            <Tabs
              value={activeTab}
              onValueChange={setActiveTab}
              className="assistant-tabs"
            >
              <TabsList className="study-tablist">
                <TabsTrigger value="summary">
                  课堂总结
                  {summary.generating ? (
                    <>
                      <span
                        className="unsaved-dot summary-tab-dot is-generating"
                        aria-hidden="true"
                      />
                      <span className="sr-only">（正在生成）</span>
                    </>
                  ) : summary.error ? (
                    <>
                      <span
                        className="unsaved-dot summary-tab-dot is-error"
                        aria-hidden="true"
                      />
                      <span className="sr-only">（生成失败）</span>
                    </>
                  ) : null}
                </TabsTrigger>
                <TabsTrigger value="chat">
                  AI 问答
                  {chatStatus.sending ? (
                    <>
                      <span
                        className="unsaved-dot summary-tab-dot is-generating"
                        aria-hidden="true"
                      />
                      <span className="sr-only">（正在回答）</span>
                    </>
                  ) : chatStatus.hasError ? (
                    <>
                      <span
                        className="unsaved-dot summary-tab-dot is-error"
                        aria-hidden="true"
                      />
                      <span className="sr-only">（问答失败）</span>
                    </>
                  ) : null}
                </TabsTrigger>
                <TabsTrigger value="notes">
                  我的笔记
                  {c.dirty ||
                  c.notesSaveState === "saving" ||
                  c.notesSaveState === "error"
                    ? " ·"
                    : ""}
                </TabsTrigger>
              </TabsList>
              <TabsContent value="summary">
                {c.analyses.length ? (
                  <div className="summary-existing-wrap">
                    <SummaryActionControls
                      hasAnalyses={true}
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
                      onOpenSettings={openSummarySettings}
                      onOpenMcp={() => openMcp(true)}
                      onOpenNotes={revealNotesPanel}
                      layout="sidebar"
                    />
                    <div
                      className="analysis-list"
                      role="region"
                      aria-label="课堂总结列表"
                      tabIndex={0}
                    >
                      {c.analyses.map((a) => {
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
                            variant="live"
                            onTimestampClick={onSummaryTimestampClick}
                            activeTimestampMs={cardActiveTimestampMs}
                          />
                        );
                      })}
                    </div>
                  </div>
                ) : (
                  <div className="summary-content">
                    <div className="summary-icon">
                      <Sparkles size={26} aria-hidden="true" />
                    </div>
                    <h3>从听懂，到掌握</h3>
                    <p>
                      一键使用已配置的 AI 模型梳理课堂脉络，
                      <br />
                      解释难点，建立知识之间的联系。
                    </p>
                    {[
                      ["提炼核心知识", "重点概念、论点与课堂结论"],
                      ["深入理解难点", "用清晰的解释和例子辅助理解"],
                      ["形成复习笔记", "带时间戳引用，点击跳转原句"],
                    ].map(([a, b]) => (
                      <div className="capability" key={a}>
                        <Check size={16} aria-hidden="true" />
                        <div>
                          <strong>{a}</strong>
                          <span>{b}</span>
                        </div>
                      </div>
                    ))}
                    <SummaryActionControls
                      hasAnalyses={false}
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
                      onOpenSettings={openSummarySettings}
                      onOpenMcp={() => openMcp(true)}
                      onOpenNotes={revealNotesPanel}
                      layout="sidebar"
                    />
                    <small>Gemini 转写 · 所选模型翻译 · 内置 AI 总结</small>
                  </div>
                )}
              </TabsContent>
              <TabsContent
                value="chat"
                forceMount
                className="assistant-chat-tab data-[state=inactive]:hidden"
              >
                <LectureChatContainer
                  classroomId={c.demo ? null : (c.current?.id ?? null)}
                  layout="sidebar"
                  enabled={activeTab === "chat" && !assistantCollapsed}
                  canChat={chatDisabledReason === null}
                  disabledReason={chatDisabledReason}
                  settings={c.settings}
                  configured={configured}
                  activeTimestampMs={activeTimestampMs}
                  onBeforeSend={handleChatBeforeSend}
                  onTimestampClick={onSummaryTimestampClick}
                  onOpenSettings={openSummarySettings}
                  onOpenNotes={handleOpenNotes}
                  onStatusChange={handleChatStatusChange}
                />
              </TabsContent>
              <TabsContent value="notes">
                {c.current && !c.demo ? (
                  <NotesEditor
                    key={c.current.id}
                    value={c.notes}
                    onChange={c.setNotes}
                    saveState={c.notesSaveState}
                    localDraftState={c.notesLocalDraftState}
                    dirty={c.dirty}
                    error={c.notesError}
                    conflict={c.notesConflict}
                    disabled={c.busy}
                    onSave={c.saveNotes}
                    onDiscard={c.discardNotes}
                    onExport={() => void c.exportClassroom()}
                    exporting={c.exporting}
                    getCurrentTimestampMs={getCurrentNotesTimestampMs}
                    bookmarkedSegments={bookmarkedSegments}
                    onBookmarkClick={handleNotesBookmarkClick}
                    onTimestampClick={onSummaryTimestampClick}
                    activeTimestampMs={activeTimestampMs}
                    defaultMode="edit"
                    helpText="AI 助手的分析单独保存在“课堂总结”，不会覆盖你的笔记。"
                  />
                ) : (
                  <div className="notes-placeholder">
                    <BookOpen size={30} aria-hidden="true" />
                    <h3>留住重要的想法</h3>
                    <p>
                      新建或选择课堂后，即可记录笔记。示例课堂不会保存数据。
                    </p>
                    <button
                      className="text-btn"
                      onClick={openNewClassroom}
                    >
                      新建课堂
                      <Plus size={13} aria-hidden="true" />
                    </button>
                  </div>
                )}
              </TabsContent>
            </Tabs>
          </aside>
          )}
          <QuarantineRecoveryDrawer
            open={isRecoveryDrawerOpen}
            onClose={() => setRecoveryDrawerOpen(false)}
            activeRetryableItems={c.activeRetryableQuarantined}
            backgroundRetryableItems={c.backgroundRetryableQuarantined}
            orphaned404Items={c.orphaned404Quarantined}
            classroomTitles={classroomTitles}
            onExportActiveClassroom={() => void c.exportClassroom()}
            exporting={c.exporting}
            onRetryActiveGroup={() => c.retryQuarantinedGroup("active")}
            onExportBackgroundRetryable={c.exportBackgroundRetryableQuarantined}
            onRetryBackgroundGroup={() => c.retryQuarantinedGroup("background")}
            onExportOrphaned404={() => c.exportOrphanedQuarantined()}
            onDismissOrphaned404={() => c.dismissOrphanedQuarantined()}
            onRetryItem={(segmentId, classroomId) =>
              c.retryQuarantinedSegment(segmentId, classroomId)
            }
            onDismissItem={(segmentId, classroomId) =>
              c.dismissQuarantinedSegment(segmentId, classroomId)
            }
          />
        </div>
      </AppShell>
      <Dialog
        open={settingsOpen}
        onOpenChange={(open) => {
          setSettingsOpen(open);
          if (!open) {
            setStartPrompt(null);
            setSummarySettingsIntent(false);
          }
        }}
      >
        <DialogContent className="settings-dialog">
          {settingsOpen && (
            <ConnectionSettings
              settings={c.settings}
              configured={configured}
              missingKeys={startPrompt}
              summaryIntent={summarySettingsIntent}
              onClear={c.clearSettings}
              devices={c.devices}
              locked={recording}
              providerLockReason={
                summary.generating
                  ? "summary"
                  : c.translationPending > 0
                    ? "translation"
                    : null
              }
              geminiKeyRecovery={geminiKeyRecovery}
              onApply={(nextSettings, shouldStart) => {
                if (geminiKeyRecovery) {
                  c.setSettings({
                    ...c.settings,
                    geminiKey: nextSettings.geminiKey,
                  });
                  setSettingsOpen(false);
                  setStartPrompt(null);
                  void c.retryLiveNow();
                  return;
                }
                c.setSettings(nextSettings);
                setSettingsOpen(false);
                const resumeSummary = summarySettingsIntent;
                setStartPrompt(null);
                setSummarySettingsIntent(false);
                if (shouldStart) {
                  if (resumeSummary) {
                    void summary.start(nextSettings);
                  } else {
                    void c.start();
                  }
                }
              }}
            />
          )}
        </DialogContent>
      </Dialog>
      <ImportMediaDialog
        open={importOpen}
        onOpenChange={setImportOpen}
        currentClassroomTitle={c.demo ? null : c.current?.title}
        canAppendCurrent={canAppendImportToCurrent}
        appendCurrentDisabledReason={appendCurrentImportDisabledReason}
        canCreateNew={!locked && !activeSegmentEdit}
        createNewDisabledReason={importTransitionDisabledReason}
        missingConnectionKeys={importMissingKeys}
        defaultRetainLocalAudio={c.settings.retainLocalAudio}
        onOpenSettings={openConnectionSettings}
        onOpenClassroom={(classroomId) => {
          if (c.current?.id !== classroomId || c.demo) {
            void c.loadClassroom(classroomId);
          }
        }}
        resolvePreviewChinese={(segmentId) =>
          c.rawSegments.find((s) => s.id === segmentId)?.chinese
        }
        onRunImport={(params) => {
          if (
            (params.destination === "new" || !canAppendImportToCurrent) &&
            summary.generating
          ) {
            return Promise.reject(new Error(summaryGeneratingGuardMessage));
          }
          if (
            (params.destination === "new" ||
              !c.current ||
              c.demo ||
              !canAppendImportToCurrent) &&
            hasActiveEdit()
          ) {
            c.setError(segmentEditGuardMessage);
            return Promise.reject(new Error(segmentEditGuardMessage));
          }
          if (params.destination === "new" || !c.current || c.demo) {
            setExportDialog({ sessionKey: null, data: null });
          }
          return c.importMedia(params);
        }}
        onCancelImport={c.cancelImport}
      />
      <ClassroomExportDialog
        open={Boolean(
          exportDialog.data &&
            exportDialog.sessionKey === announcementSessionKey,
        )}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) {
            setExportDialog({ sessionKey: null, data: null });
          }
        }}
        data={
          exportDialog.sessionKey === announcementSessionKey
            ? exportDialog.data
            : null
        }
        partial={
          exportDialog.sessionKey === announcementSessionKey
            ? exportDialog.partial
            : undefined
        }
        stale={
          exportDialog.sessionKey === announcementSessionKey
            ? exportDialog.stale
            : undefined
        }
        defaultLanguage={translation ? "bilingual" : "en"}
        onDownload={(data, options) => {
          downloadClassroom(data, options);
          if (
            exportDialog.sessionKey === announcementSessionKey &&
            isCompleteDurableBackupOptions(options)
          ) {
            exportDialog.markBackupExported?.();
          }
        }}
      />
      <McpSummaryDialog
        open={mcpOpen}
        onOpenChange={openMcp}
        classroom={c.current}
        demo={c.demo}
        unsaved={c.unsaved}
        notesDirty={c.dirty}
        notesSaveState={c.notesSaveState}
        notesConflict={c.notesConflict}
        onRetryNotesSave={c.saveNotes}
        onError={c.setError}
      />
      <Dialog open={newOpen} onOpenChange={setNewOpen}>
        <DialogContent>
          <DialogTitle>新建课堂</DialogTitle>
          <DialogDescription>
            用课程名称区分每次听讲，转写与笔记将保存在这堂课中。
          </DialogDescription>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void create();
            }}
          >
            <label className="field">
              课堂名称
              <input
                autoFocus
                maxLength={160}
                required
                placeholder="例如：机器学习 · 第三讲"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
              />
            </label>
            {(folderCatalog.error ||
              folderCatalog.loading ||
              folderCatalog.folders.length > 0) && (
              <label className="field">
                所属课程（可选）
                <select
                  className="field-select"
                  value={folderCatalog.ready ? newFolderId : ""}
                  onChange={(e) => setNewFolderId(e.target.value)}
                  disabled={!folderCatalog.ready}
                >
                  <option value="">
                    {folderCatalog.ready
                      ? "未归类"
                      : folderCatalog.error
                        ? "课程列表加载失败"
                        : "加载课程中..."}
                  </option>
                  {folderCatalog.folders.map((folder) => (
                    <option key={folder.id} value={folder.id}>
                      {folder.name}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {folderCatalog.error && (
              <RecoveryBanner
                error={folderCatalog.error}
                className="dialog-error-banner"
                reconnectHref="/signin-with-chatgpt?return_to=%2F"
                retryLabel={folderCatalog.loading ? "重试中…" : "重试"}
                retryDisabled={folderCatalog.loading}
                onRetry={folderCatalog.retry}
              />
            )}
            <button
              className="primary-btn create-btn"
              disabled={!title.trim() || locked}
              type="submit"
            >
              <Plus size={15} aria-hidden="true" />
              创建课堂
            </button>
          </form>
        </DialogContent>
      </Dialog>
    </>
  );
}
