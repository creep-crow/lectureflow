"use client";
import { useState, useEffect, useMemo } from "react";
import { useParams } from "next/navigation";
import Link from "@/components/classroom-link";
import { Download, Mic, BookOpen, Sparkles } from "lucide-react";
import { NotesEditor } from "@/components/notes-editor";
import { RecordsShell } from "@/components/records-shell";
import { useNotesAutosave } from "@/hooks/use-notes-autosave";
import { BilingualTranscriptRow } from "@/components/bilingual-transcript-row";
import { readFullClassroom, downloadClassroom } from "@/lib/classroom-client";
import { isAuthErrorMessage, reauthenticateInline } from "@/lib/reauth";
import { displaySegments } from "@/lib/semantic-translation";
import type { ClassroomData } from "@/lib/classroom-types";
export default function RecordDetail() {
  const { id } = useParams<{ id: string }>();
  const [data, setData] = useState<ClassroomData | null>(null),
    [error, setError] = useState(""),
    [reauthenticating, setReauthenticating] = useState(false),
    [translation, setTranslation] = useState(true);
  const notes = useNotesAutosave({
    onSaved: (saved) => {
      setData((prev) => (prev ? { ...prev, classroom: saved } : prev));
    },
    onConflictLoaded: (latest) => {
      setData((prev) =>
        prev
          ? { ...prev, classroom: latest.classroom, analyses: latest.analyses }
          : prev,
      );
    },
  });
  const { loadClassroom: loadNotesForClassroom, hasPendingWork } = notes;
  useEffect(() => {
    const abort = new AbortController();
    void readFullClassroom(id, abort.signal)
      .then((result) => {
        if (!abort.signal.aborted) {
          setData(result);
          loadNotesForClassroom(result.classroom);
        }
      })
      .catch((e) => {
        if (!abort.signal.aborted) setError((e as Error).message);
      });
    return () => abort.abort();
  }, [id, loadNotesForClassroom]);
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
        setError(result.message);
        return;
      }
      setError("");
      if (!data) {
        try {
          const loaded = await readFullClassroom(id);
          setData(loaded);
          loadNotesForClassroom(loaded.classroom);
        } catch (e) {
          setError((e as Error).message);
        }
      } else {
        void notes.retryPending();
      }
    } finally {
      setReauthenticating(false);
    }
  }
  const exportCurrent = () => {
    if (!data) return;
    downloadClassroom({
      ...data,
      classroom: { ...data.classroom, notes: notes.draft },
    });
  };
  const rawSegments = data?.segments;
  const visibleSegments = useMemo(
    () => (rawSegments ? displaySegments(rawSegments) : []),
    [rawSegments],
  );
  return (
    <RecordsShell onBeforeNavigate={beforeNavigate}>
      <Link href="/records" className="record-back">
        返回课堂记录
      </Link>
      {error || (notes.error && isAuthErrorMessage(notes.error)) ? (
        <div role="alert" className="error-banner">
          <span>
            {error || notes.error}
            {isAuthErrorMessage(error || notes.error) && (
              <button
                type="button"
                className="login-link"
                disabled={reauthenticating}
                onClick={() => void handleReauth()}
              >
                {reauthenticating ? "正在重新连接…" : "重新连接登录"}
              </button>
            )}
          </span>
        </div>
      ) : null}
      {!data ? (
        !error ? (
          <div role="status" className="records-empty">
            正在读取完整课堂…
          </div>
        ) : null
      ) : (
        <>
          <div className="records-heading">
            <div>
              <h1>{data.classroom.title}</h1>
              <p>
                {new Date(data.classroom.created_at).toLocaleString("zh-CN")} ·{" "}
                {data.segments.length} 段原文 · {data.analyses.length} 份总结
              </p>
            </div>
            <div className="record-detail-actions">
              <button
                className="outline-btn"
                onClick={() =>
                  downloadClassroom({
                    ...data,
                    classroom: { ...data.classroom, notes: notes.draft },
                  })
                }
              >
                <Download size={16} aria-hidden="true" />
                导出 Markdown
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
              {data.segments.length ? (
                visibleSegments.map((segment) => (
                  <BilingualTranscriptRow
                    key={segment.id}
                    segment={segment}
                    showTranslation={translation}
                    variant="archive"
                  />
                ))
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
                  onExport={exportCurrent}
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
      )}
    </RecordsShell>
  );
}
