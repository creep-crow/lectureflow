"use client";
import { useState, useEffect, useMemo, useRef } from "react";
import { useParams } from "next/navigation";
import Link from "@/components/classroom-link";
import {
  Download,
  Mic,
  BookOpen,
  Sparkles,
} from "lucide-react";
import { Switch } from "@/components/ui/switch";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { ConnectionSettings } from "@/components/connection-settings";
import { InlineTitleRename } from "@/components/inline-title-rename";
import { McpSummaryDialog } from "@/components/mcp-summary-dialog";
import { NotesEditor } from "@/components/notes-editor";
import { RecoveryBanner } from "@/components/recovery-banner";
import { RecordsShell } from "@/components/records-shell";
import { SummaryMarkdown } from "@/components/summary-markdown";
import { SummaryActionControls } from "@/components/summary-panel-actions";
import { TranscriptSearchBar } from "@/components/transcript-search-bar";
import { useNotesAutosave } from "@/hooks/use-notes-autosave";
import { useClassroomSummary } from "@/hooks/use-classroom-summary";
import { initialSettings, type Settings } from "@/hooks/use-classroom";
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
  readFullClassroom,
  downloadClassroom,
  refreshClassroomIfStale,
  isAuthRecoveryError,
  toRecoveryError,
  type RecoveryError,
} from "@/lib/classroom-client";
import { reauthenticateInline } from "@/lib/reauth";
import { displaySegments } from "@/lib/semantic-translation";
import {
  findMatchingSegmentIndices,
  findNearestDisplaySegmentByTimestamp,
  parseRecordDetailSearchParams,
} from "@/lib/transcript-search";
import type { ClassroomData } from "@/lib/classroom-types";
export default function RecordDetail() {
  const { id } = useParams<{ id: string }>();
  const [data, setData] = useState<ClassroomData | null>(null),
    [loading, setLoading] = useState(true),
    [loadingMore, setLoadingMore] = useState(false),
    [error, setError] = useState<RecoveryError | null>(null),
    [dismissedNotesError, setDismissedNotesError] =
      useState<RecoveryError | null>(null),
    [reauthenticating, setReauthenticating] = useState(false),
    [reloadSeq, setReloadSeq] = useState(0),
    [translation, setTranslation] = useState(true),
    [searchQuery, setSearchQuery] = useState(() =>
      typeof window !== "undefined"
        ? parseRecordDetailSearchParams(window.location?.search ?? "").query
        : "",
    ),
    [matchIndex, setMatchIndex] = useState(0),
    [highlightedSegmentId, setHighlightedSegmentId] = useState<string | null>(
      null,
    ),
    [activeTimestampMs, setActiveTimestampMs] = useState<number | null>(null),
    [scrollTarget, setScrollTarget] = useState<TranscriptScrollTarget | null>(
      null,
    ),
    [mcpOpen, setMcpOpen] = useState(false),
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
  const notesLoadedIdRef = useRef<string | null>(null);
  const revisionRef = useRef<number>(0);
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const scrollSeqRef = useRef(0);
  const deepLinkRef = useRef<{
    classroomId: string | null;
    timestampMs: number | null;
    query: string;
    applied: boolean;
  }>({ classroomId: null, timestampMs: null, query: "", applied: false });
  const notes = useNotesAutosave({
    onSaved: (saved) => {
      revisionRef.current = saved.revision;
      setData((prev) =>
        prev
          ? {
              ...prev,
              classroom: {
                ...saved,
                segments_revision: prev.classroom.segments_revision ?? 0,
              },
            }
          : prev,
      );
    },
    onConflictLoaded: (latest) => {
      revisionRef.current = latest.classroom.revision;
      setData((prev) =>
        prev
          ? {
              ...prev,
              classroom: {
                ...latest.classroom,
                segments_revision: prev.classroom.segments_revision ?? 0,
              },
              analyses: latest.analyses,
            }
          : prev,
      );
    },
  });
  const { loadClassroom: loadNotesForClassroom, hasPendingWork } = notes;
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
  useEffect(() => {
    const abort = new AbortController();
    if (deepLinkRef.current.classroomId !== id) {
      const parsed =
        typeof window !== "undefined"
          ? parseRecordDetailSearchParams(window.location?.search ?? "")
          : { query: "", timestampMs: null };
      deepLinkRef.current = {
        classroomId: id,
        timestampMs: parsed.timestampMs,
        query: parsed.query,
        applied: parsed.timestampMs === null && !parsed.query,
      };
    }
    const tryApplyDeepLink = (
      segments: ClassroomData["segments"],
      complete: boolean,
    ) => {
      const deepLink = deepLinkRef.current;
      if (deepLink.applied || deepLink.classroomId !== id) return;
      if (!segments.length) {
        if (complete) deepLink.applied = true;
        return;
      }
      const visSegments = displaySegments(segments);
      if (!visSegments.length) {
        if (complete) deepLink.applied = true;
        return;
      }
      if (deepLink.timestampMs !== null) {
        const maxOffsetMs = segments[segments.length - 1]?.offset_ms ?? 0;
        if (!complete && maxOffsetMs < deepLink.timestampMs) return;
        const target = findNearestDisplaySegmentByTimestamp(
          segments,
          visSegments,
          deepLink.timestampMs,
        );
        deepLink.applied = true;
        if (!target) return;
        if (deepLink.query) {
          const matches = findMatchingSegmentIndices(
            visSegments,
            deepLink.query,
          );
          const matchedPos = matches.findIndex(
            (idx) => visSegments[idx]?.id === target.id,
          );
          if (matchedPos >= 0) setMatchIndex(matchedPos);
        }
        triggerRowHighlight(target.id, deepLink.timestampMs);
        return;
      }
      if (deepLink.query) {
        const matches = findMatchingSegmentIndices(visSegments, deepLink.query);
        if (matches.length > 0) {
          const target = visSegments[matches[0]];
          deepLink.applied = true;
          if (target) {
            setMatchIndex(0);
            triggerRowHighlight(target.id, null);
          }
        } else if (complete) {
          deepLink.applied = true;
        }
      }
    };
    void readFullClassroom(id, abort.signal, {
      onProgress: (partial, { complete }) => {
        if (abort.signal.aborted) return;
        setLoading(false);
        setError(null);
        const isFirstForClassroom = notesLoadedIdRef.current !== id;
        if (isFirstForClassroom) {
          notesLoadedIdRef.current = id;
          revisionRef.current = partial.classroom.revision;
          loadNotesForClassroom(partial.classroom);
        }
        setData((prev) => {
          if (!prev || prev.classroom.id !== partial.classroom.id) {
            return partial;
          }
          const segments =
            complete || partial.segments.length >= prev.segments.length
              ? partial.segments
              : prev.segments;
          return {
            ...prev,
            segments,
            nextCursor: partial.nextCursor,
          };
        });
        setLoadingMore(!complete);
        tryApplyDeepLink(partial.segments, complete);
      },
    })
      .then((result) => {
        if (!abort.signal.aborted) {
          setLoading(false);
          setError(null);
          if (notesLoadedIdRef.current !== id) {
            notesLoadedIdRef.current = id;
            revisionRef.current = result.classroom.revision;
            loadNotesForClassroom(result.classroom);
          }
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
                  segments: result.segments,
                  nextCursor: null,
                }
              : result,
          );
          setLoadingMore(false);
          tryApplyDeepLink(result.segments, true);
        }
      })
      .catch((e) => {
        if (!abort.signal.aborted) {
          setLoading(false);
          setLoadingMore(false);
          setError(toRecoveryError(e));
        }
      });
    return () => abort.abort();
  }, [id, loadNotesForClassroom, reloadSeq]);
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
  useEffect(() => {
    const unload = (e: BeforeUnloadEvent) => {
      if (hasPendingWork() || summary.generating) {
        e.preventDefault();
        e.returnValue = "";
      }
    };
    window.addEventListener("beforeunload", unload);
    return () => window.removeEventListener("beforeunload", unload);
  }, [hasPendingWork, summary.generating]);
  function beforeNavigate(): boolean | Promise<boolean> {
    if (summary.generating) {
      setError({ message: summaryLeaveBlockedReason });
      return false;
    }
    if (!hasPendingWork()) return true;
    return notes.flush();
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
      setDismissedNotesError(null);
      if (!data || isIncomplete) {
        retryLoad();
      }
      if (data) {
        void notes.retryPending();
      }
    } finally {
      setReauthenticating(false);
    }
  }
  async function exportRecord() {
    if (!data || loadingMore) return;
    const snapshot = data;
    const snapshotIncomplete = snapshot.nextCursor !== null;
    try {
      const refreshed = await refreshClassroomIfStale({
        classroom: snapshot.classroom,
        segments: snapshot.segments,
        analyses: snapshot.analyses,
      });
      const nextCursor = refreshed.segmentsReloaded
        ? null
        : snapshot.nextCursor;
      const partial = nextCursor !== null;
      if (refreshed.changed) {
        if (refreshed.segmentsReloaded) {
          setError(null);
        }
        setData((prev) =>
          prev && prev.classroom.id === refreshed.classroom.id
            ? {
                ...prev,
                classroom: {
                  ...prev.classroom,
                  title: refreshed.classroom.title,
                  segments_revision: refreshed.segmentsReloaded
                    ? (refreshed.classroom.segments_revision ?? 0)
                    : (prev.classroom.segments_revision ?? 0),
                },
                segments: refreshed.segments,
                analyses: refreshed.analyses,
                nextCursor: refreshed.segmentsReloaded ? null : prev.nextCursor,
              }
            : prev,
        );
      }
      downloadClassroom(
        {
          classroom: {
            title: refreshed.classroom.title,
            notes: notes.draft,
          },
          segments: refreshed.segments,
          analyses: refreshed.analyses,
          nextCursor,
        },
        { partial },
      );
    } catch {
      downloadClassroom(
        {
          ...snapshot,
          classroom: { ...snapshot.classroom, notes: notes.draft },
        },
        { partial: snapshotIncomplete },
      );
    }
  }
  const rawSegments = data?.segments;
  const visibleSegments = useMemo(
    () => (rawSegments ? displaySegments(rawSegments) : []),
    [rawSegments],
  );
  const trimmedSearch = searchQuery.trim();
  const matchedIndices = useMemo(
    () => findMatchingSegmentIndices(visibleSegments, trimmedSearch),
    [visibleSegments, trimmedSearch],
  );
  const clampedMatchIndex = matchedIndices.length
    ? Math.min(matchIndex, matchedIndices.length - 1)
    : 0;
  useEffect(() => {
    return () => {
      if (highlightTimerRef.current) {
        clearTimeout(highlightTimerRef.current);
        highlightTimerRef.current = null;
      }
    };
  }, []);
  function triggerRowHighlight(segmentId: string, timestampMs: number | null) {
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
  }
  function handleTimestampJump(offsetMs: number) {
    deepLinkRef.current.applied = true;
    const target = findNearestDisplaySegmentByTimestamp(
      rawSegments ?? [],
      visibleSegments,
      offsetMs,
    );
    if (!target) return;
    triggerRowHighlight(target.id, offsetMs);
  }
  function handleSearchChange(nextQuery: string) {
    deepLinkRef.current.applied = true;
    setSearchQuery(nextQuery);
    setMatchIndex(0);
    const nextTrimmed = nextQuery.trim();
    if (!nextTrimmed) {
      setHighlightedSegmentId(null);
      setActiveTimestampMs(null);
      return;
    }
    const nextMatches = findMatchingSegmentIndices(
      visibleSegments,
      nextTrimmed,
    );
    if (nextMatches.length > 0) {
      const target = visibleSegments[nextMatches[0]];
      if (target) {
        triggerRowHighlight(target.id, null);
      }
    }
  }
  function stepSearchMatch(delta: number) {
    if (!matchedIndices.length) return;
    const nextPos =
      (clampedMatchIndex + delta + matchedIndices.length) %
      matchedIndices.length;
    setMatchIndex(nextPos);
    const target = visibleSegments[matchedIndices[nextPos]];
    if (target) {
      triggerRowHighlight(target.id, null);
    }
  }
  const isIncomplete = data !== null && data.nextCursor !== null;
  const exportDisabled = loadingMore;
  const notesAuthError =
    notes.errorInfo &&
    isAuthRecoveryError(notes.errorInfo) &&
    notes.errorInfo !== dismissedNotesError
      ? notes.errorInfo
      : null;
  const bannerError = error ?? notesAuthError;
  const canRetryLoad = Boolean(error && !loadingMore && (!data || isIncomplete));
  const reconnectHref =
    "/signin-with-chatgpt?return_to=" + encodeURIComponent(`/records/${id}`);
  return (
    <RecordsShell
      onBeforeNavigate={beforeNavigate}
      navigationLocked={summary.generating}
      navigationLockedReason={
        summary.generating ? summaryLeaveBlockedReason : undefined
      }
      onLockedNavigate={() => setError({ message: summaryLeaveBlockedReason })}
    >
      <Link href="/records" className="record-back">
        返回课堂记录
      </Link>
      <RecoveryBanner
        error={bannerError}
        reconnectHref={reconnectHref}
        reauthenticating={reauthenticating}
        onReconnect={() => void handleReauth()}
        retryLabel={isIncomplete ? "重试加载完整内容" : "重试加载"}
        onRetry={canRetryLoad ? retryLoad : undefined}
        onDismiss={() => {
          if (error) setError(null);
          if (notesAuthError) setDismissedNotesError(notesAuthError);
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
        <>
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
                  notes.syncFromServer(updated);
                  setData((prev) =>
                    prev && prev.classroom.id === updated.id
                      ? {
                          ...prev,
                          classroom: {
                            ...updated,
                            segments_revision:
                              prev.classroom.segments_revision ?? 0,
                          },
                        }
                      : prev,
                  );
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
                title={
                  loadingMore
                    ? "正在分页读取完整转写，读取完成后可导出完整 Markdown"
                    : isIncomplete
                      ? "后续转写未加载完成，将导出当前已加载的部分内容"
                      : undefined
                }
                onClick={() => void exportRecord()}
              >
                <Download size={16} aria-hidden="true" />
                {loadingMore
                  ? "导出 Markdown（读取中）"
                  : isIncomplete
                    ? "导出部分 Markdown"
                    : "导出 Markdown"}
              </button>
              <Link className="primary-btn" href={`/?classroom=${id}`}>
                <Mic size={16} aria-hidden="true" />
                打开课堂
              </Link>
            </div>
          </div>
          <div className="record-detail-grid">
            <section className="record-detail-panel">
              <div className="record-panel-heading">
                <h2>
                  <BookOpen size={18} aria-hidden="true" />
                  课堂原文
                </h2>
                <label className="toggle-label">
                  显示中文
                  <Switch
                    checked={translation}
                    onCheckedChange={setTranslation}
                  />
                </label>
              </div>
              {data.segments.length > 0 && (
                <TranscriptSearchBar
                  query={searchQuery}
                  onQueryChange={handleSearchChange}
                  matchCount={matchedIndices.length}
                  activeMatchIndex={clampedMatchIndex}
                  onStepMatch={stepSearchMatch}
                />
              )}
              {loadingMore && (
                <p role="status" className="record-loading-more">
                  正在分页读取完整转写，已加载 {data.segments.length} 段…
                </p>
              )}
              {data.segments.length ? (
                <div
                  className="record-transcript-scroll"
                  ref={archiveScrollRef}
                  role="region"
                  tabIndex={0}
                  aria-label="课堂原文"
                >
                  <TranscriptList
                    segments={visibleSegments}
                    showTranslation={translation}
                    variant="archive"
                    scrollContainerRef={archiveScrollRef}
                    highlightedSegmentId={highlightedSegmentId}
                    searchQuery={trimmedSearch}
                    scrollTarget={scrollTarget}
                  />
                </div>
              ) : (
                <p className="record-placeholder">这堂课还没有转写内容。</p>
              )}
            </section>
            <aside className="record-review">
              <section className="record-detail-panel">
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
                  onGenerate={() => void summary.start()}
                  onStop={summary.stop}
                  onOpenSettings={() => {
                    setSummarySettingsIntent(true);
                    setSettingsOpen(true);
                  }}
                  onOpenMcp={() => setMcpOpen(true)}
                  layout="record"
                />
                {data.analyses.length ? (
                  data.analyses.map((a) => (
                    <article className="record-analysis" key={a.id}>
                      <h3>{a.title}</h3>
                      <p className="record-meta">
                        AI 助手 ·{" "}
                        {new Date(a.created_at).toLocaleString("zh-CN")}
                      </p>
                      <SummaryMarkdown
                        content={a.content}
                        onTimestampClick={handleTimestampJump}
                        activeTimestampMs={activeTimestampMs}
                      />
                    </article>
                  ))
                ) : (
                  <div className="record-summary-empty">
                    <p className="record-placeholder">
                      还没有保存的课堂总结。点击上方“生成总结”即可用已配置的 AI
                      模型一键梳理本堂课转写与笔记，也可连接外部 AI 助手。
                    </p>
                  </div>
                )}
              </section>
              <section className="record-detail-panel">
                <h2>
                  <BookOpen size={18} aria-hidden="true" />
                  我的笔记
                </h2>
                <NotesEditor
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
                  helpText="修改后暂停输入将自动保存，也可按 Ctrl/Cmd + S 立即保存。"
                />
              </section>
            </aside>
          </div>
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
        </>
      ) : null}
    </RecordsShell>
  );
}
