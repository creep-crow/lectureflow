"use client";
import { useState, useEffect, useMemo, useRef } from "react";
import { useParams } from "next/navigation";
import Link from "@/components/classroom-link";
import { Download, Mic, BookOpen, Sparkles } from "lucide-react";
import { NotesEditor } from "@/components/notes-editor";
import { RecoveryBanner } from "@/components/recovery-banner";
import { RecordsShell } from "@/components/records-shell";
import { useNotesAutosave } from "@/hooks/use-notes-autosave";
import { TranscriptList } from "@/components/transcript-list";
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
    [translation, setTranslation] = useState(true);
  const archiveScrollRef = useRef<HTMLDivElement>(null);
  const notesLoadedIdRef = useRef<string | null>(null);
  const notes = useNotesAutosave({
    onSaved: (saved) => {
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
  useEffect(() => {
    const abort = new AbortController();
    void readFullClassroom(id, abort.signal, {
      onProgress: (partial, { complete }) => {
        if (abort.signal.aborted) return;
        setLoading(false);
        setError(null);
        const isFirstForClassroom = notesLoadedIdRef.current !== id;
        if (isFirstForClassroom) {
          notesLoadedIdRef.current = id;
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
      },
    })
      .then((result) => {
        if (!abort.signal.aborted) {
          setLoading(false);
          setError(null);
          if (notesLoadedIdRef.current !== id) {
            notesLoadedIdRef.current = id;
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
  useEffect(() => {
    const unload = (e: BeforeUnloadEvent) => {
      if (hasPendingWork()) {
        e.preventDefault();
        e.returnValue = "";
      }
    };
    window.addEventListener("beforeunload", unload);
    return () => window.removeEventListener("beforeunload", unload);
  }, [hasPendingWork]);
  function beforeNavigate(): boolean | Promise<boolean> {
    if (!hasPendingWork()) return true;
    return notes.flush();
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
    <RecordsShell onBeforeNavigate={beforeNavigate}>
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
            <div>
              <h1>{data.classroom.title}</h1>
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
                <label>
                  <input
                    type="checkbox"
                    checked={translation}
                    onChange={(e) => setTranslation(e.target.checked)}
                  />
                  显示中文
                </label>
              </div>
              {loadingMore && (
                <p role="status" className="record-loading-more">
                  正在分页读取完整转写，已加载 {data.segments.length} 段…
                </p>
              )}
              {data.segments.length ? (
                <div
                  className="record-transcript-scroll"
                  ref={archiveScrollRef}
                  tabIndex={0}
                  aria-label="课堂原文"
                >
                  <TranscriptList
                    segments={visibleSegments}
                    showTranslation={translation}
                    variant="archive"
                    scrollContainerRef={archiveScrollRef}
                  />
                </div>
              ) : (
                <p className="record-placeholder">这堂课还没有转写内容。</p>
              )}
            </section>
            <aside className="record-review">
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
              <section className="record-detail-panel">
                <h2>
                  <Sparkles size={18} aria-hidden="true" />
                  课堂总结
                </h2>
                {data.analyses.length ? (
                  data.analyses.map((a) => (
                    <article className="record-analysis" key={a.id}>
                      <h3>{a.title}</h3>
                      <p className="record-meta">
                        AI 助手 ·{" "}
                        {new Date(a.created_at).toLocaleString("zh-CN")}
                      </p>
                      <div>{a.content}</div>
                    </article>
                  ))
                ) : (
                  <p className="record-placeholder">
                    打开课堂后，可以通过支持 MCP 的 AI 助手生成总结。
                  </p>
                )}
              </section>
            </aside>
          </div>
        </>
      ) : null}
    </RecordsShell>
  );
}
