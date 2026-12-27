"use client";
import { Fragment, useRef, useState, useEffect } from "react";
import { useRouter } from "next/navigation";
import Link from "@/components/classroom-link";
import {
  Search,
  BookOpen,
  Pencil,
  Trash2,
  RotateCcw,
  Download,
  RefreshCw,
  FileUp,
  X,
} from "lucide-react";
import { ImportMediaDialog } from "@/components/import-media-dialog";
import { ClassroomExportDialog } from "@/components/classroom-export-dialog";
import { ConnectionSettings } from "@/components/connection-settings";
import { RecordsShell } from "@/components/records-shell";
import { LiveStatusRegion } from "@/components/live-status-region";
import { RecoveryBanner } from "@/components/recovery-banner";
import {
  Dialog,
  DialogContent,
  DialogTitle,
  DialogDescription,
} from "@/components/ui/dialog";
import {
  api,
  readFullClassroom,
  toRecoveryError,
  type ClassroomExportData,
  type RecoveryError,
} from "@/lib/classroom-client";
import {
  formatTime,
  type ClassroomRecord,
  type SearchMatchSource,
  type SearchScope,
} from "@/lib/classroom-types";
import {
  buildRecordDetailHref,
  buildRecordListUrl,
  parseRecordListSearchParams,
  splitTextByQuery,
  type RecordListView,
} from "@/lib/transcript-search";
import { initialSettings, type Settings } from "@/hooks/use-classroom";
import {
  clearConnectionSettings,
  readConnectionSettings,
  resolveMissingConnectionKeys,
  saveConnectionSettings,
} from "@/lib/connection-preferences";
import { runRecordsMediaImport } from "@/lib/records-media-import";
import {
  formatLocalAudioCleanupError,
  getClassroomAudioStore,
  retryLocalAudioCleanup,
  trashClassroomAndClearLocalAudio,
  type LocalAudioCleanupFailure,
} from "@/lib/audio-store";
import { createSegmentJournal } from "@/lib/segment-journal";
type Page = {
  classrooms: ClassroomRecord[];
  total: number;
  nextOffset: number | null;
};
const SCOPE_OPTIONS: { value: SearchScope; label: string }[] = [
  { value: "all", label: "全部" },
  { value: "transcript", label: "原文/译文" },
  { value: "notes", label: "笔记" },
  { value: "summary", label: "总结" },
];
const SOURCE_LABELS: Record<SearchMatchSource, string> = {
  title: "标题",
  english: "原文",
  chinese: "译文",
  notes: "笔记",
  summary: "总结",
};
function renderHighlightedSnippet(text: string, query: string) {
  const parts = splitTextByQuery(text, query);
  if (parts.length === 1 && !parts[0].match) return text;
  return parts.map((part, idx) =>
    part.match ? (
      <mark key={idx} className="record-snippet-mark">
        {part.text}
      </mark>
    ) : (
      <Fragment key={idx}>{part.text}</Fragment>
    ),
  );
}
function buildRecordHref(
  classroomId: string,
  search: string,
  offsetMs?: number | null,
  source?: SearchMatchSource | null,
  returnTo?: string | null,
) {
  return buildRecordDetailHref(classroomId, {
    search,
    offsetMs,
    source,
    returnTo,
  });
}
export default function RecordsPage() {
  const router = useRouter();
  const importAbortRef = useRef<AbortController | null>(null);
  const lastImportSignalRef = useRef<AbortSignal | null>(null);
  const importAudioWarningRef = useRef("");
  const importingRef = useRef(false);
  const mountedRef = useRef(true);
  const [importing, setImporting] = useState(false);
  const [importAudioWarning, setImportAudioWarning] = useState("");
  const [urlHydrated, setUrlHydrated] = useState(false);
  const [page, setPage] = useState<Page>({
      classrooms: [],
      total: 0,
      nextOffset: null,
    }),
    [view, setView] = useState<RecordListView>("active"),
    [scope, setScope] = useState<SearchScope>("all"),
    [query, setQuery] = useState(""),
    [search, setSearch] = useState(""),
    [offset, setOffset] = useState(0),
    [refresh, setRefresh] = useState(0),
    [loading, setLoading] = useState(true),
    [error, setError] = useState<RecoveryError | null>(null),
    [dialogError, setDialogError] = useState<RecoveryError | null>(null),
    [action, setAction] = useState(false),
    [edit, setEdit] = useState<ClassroomRecord | null>(null),
    [title, setTitle] = useState(""),
    [remove, setRemove] = useState<ClassroomRecord | null>(null),
    [exportData, setExportData] = useState<ClassroomExportData | null>(null),
    [notice, setNotice] = useState(""),
    [audioCleanupFailure, setAudioCleanupFailure] =
      useState<LocalAudioCleanupFailure | null>(null),
    [retryingAudioCleanup, setRetryingAudioCleanup] = useState(false),
    [importOpen, setImportOpen] = useState(false),
    [settingsOpen, setSettingsOpen] = useState(false),
    [configured, setConfigured] = useState({ gemini: false, deepseek: false }),
    [importSettings, setImportSettings] = useState<Settings>(initialSettings);
  useEffect(() => {
    void fetch("/api/config")
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (data) setConfigured(data as { gemini: boolean; deepseek: boolean });
      })
      .catch(() => {});
  }, []);
  function openImportDialog() {
    try {
      setImportSettings(readConnectionSettings(localStorage, initialSettings));
    } catch {
      setImportSettings(initialSettings);
    }
    setExportData(null);
    importAudioWarningRef.current = "";
    setImportAudioWarning("");
    setImportOpen(true);
  }
  function openSettingsDialog() {
    try {
      setImportSettings(readConnectionSettings(localStorage, initialSettings));
    } catch {
      setImportSettings(initialSettings);
    }
    setSettingsOpen(true);
  }
  const currentListUrl = buildRecordListUrl({ view, scope, search, offset });
  function reload() {
    setLoading(true);
    setRefresh((v) => v + 1);
  }
  function clearSearch() {
    setQuery("");
    setSearch("");
    setOffset(0);
    reload();
  }
  useEffect(() => {
    let active = true;
    const next = parseRecordListSearchParams(window.location?.search ?? "");
    void Promise.resolve().then(() => {
      if (!active) return;
      setView(next.view);
      setScope(next.scope);
      setQuery(next.search);
      setSearch(next.search);
      setOffset(next.offset);
      setUrlHydrated(true);
    });
    return () => {
      active = false;
    };
  }, []);
  useEffect(() => {
    if (!urlHydrated || typeof window === "undefined") return;
    const current = `${window.location.pathname}${window.location.search}`;
    if (current !== currentListUrl) {
      window.history.replaceState(null, "", currentListUrl);
    }
  }, [urlHydrated, currentListUrl]);
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onPopState = () => {
      const next = parseRecordListSearchParams(window.location?.search ?? "");
      setView(next.view);
      setScope(next.scope);
      setQuery(next.search);
      setSearch(next.search);
      setOffset(next.offset);
      setLoading(true);
      setRefresh((v) => v + 1);
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);
  const activeQueryScope: SearchScope = search ? scope : "all";
  useEffect(() => {
    if (!urlHydrated) return;
    const abort = new AbortController();
    void api<Page>(
      `/api/classrooms?manage=1&view=${view}&offset=${offset}&q=${encodeURIComponent(search)}&scope=${activeQueryScope}`,
      { signal: abort.signal },
    )
      .then((data) => {
        if (!abort.signal.aborted) {
          setPage(data);
          setError(null);
          if (!data.classrooms.length && offset > 0 && data.total > 0)
            setOffset(Math.floor((data.total - 1) / 30) * 30);
        }
      })
      .catch((e) => {
        if (!abort.signal.aborted) setError(toRecoveryError(e));
      })
      .finally(() => {
        if (!abort.signal.aborted) setLoading(false);
      });
    return () => abort.abort();
  }, [urlHydrated, view, activeQueryScope, offset, search, refresh]);
  async function mutate(
    task: () => Promise<unknown>,
    message: string,
    options?: { inDialog?: boolean },
  ) {
    setAction(true);
    if (options?.inDialog) {
      setDialogError(null);
    } else {
      setError(null);
    }
    try {
      await task();
      setEdit(null);
      setRemove(null);
      setDialogError(null);
      setNotice(message);
      reload();
    } catch (e) {
      const err = toRecoveryError(e);
      if (options?.inDialog) {
        setDialogError(err);
      } else {
        setError(err);
      }
    } finally {
      setAction(false);
    }
  }
  async function handleTrashClassroom(target: ClassroomRecord) {
    setAction(true);
    setDialogError(null);
    try {
      const cleanupResult = await trashClassroomAndClearLocalAudio({
        classroomId: target.id,
        classroomTitle: target.title,
        deleteRemote: () =>
          api(`/api/classrooms/${target.id}`, {
            method: "DELETE",
            body: JSON.stringify({ revision: target.revision }),
          }),
        quarantineJournal: async () => {
          const journal = createSegmentJournal();
          try {
            await journal.quarantinePendingForClassroom(
              target.id,
              404,
              "课堂已移入回收站。",
            );
          } finally {
            journal.close();
          }
        },
        audioStore: getClassroomAudioStore(),
      });
      setRemove(null);
      setDialogError(null);
      if (cleanupResult.audioCleanupFailure) {
        setNotice("");
        setAudioCleanupFailure(cleanupResult.audioCleanupFailure);
      } else {
        setAudioCleanupFailure((prev) =>
          prev?.classroomId === target.id ? null : prev,
        );
        setNotice("课堂已移入回收站，可随时恢复。");
      }
      reload();
    } catch (e) {
      setDialogError(toRecoveryError(e));
    } finally {
      setAction(false);
    }
  }
  async function handleRetryAudioCleanup() {
    if (!audioCleanupFailure || retryingAudioCleanup) return;
    const target = audioCleanupFailure;
    setRetryingAudioCleanup(true);
    try {
      const retryResult = await retryLocalAudioCleanup({
        classroomId: target.classroomId,
        classroomTitle: target.classroomTitle,
        audioStore: getClassroomAudioStore(),
      });
      if (retryResult.audioCleanupFailure) {
        setAudioCleanupFailure(retryResult.audioCleanupFailure);
      } else {
        setAudioCleanupFailure(null);
        setNotice(`「${target.classroomTitle}」的本地音频已清除。`);
      }
    } finally {
      setRetryingAudioCleanup(false);
    }
  }
  const importLeaveBlockedReason =
    "正在导入音视频，请等待完成或取消后再离开当前页面。";
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      importingRef.current = false;
      importAbortRef.current?.abort();
      importAbortRef.current = null;
    };
  }, []);
  useEffect(() => {
    if (typeof window === "undefined") return;
    const unload = (e: BeforeUnloadEvent) => {
      if (importingRef.current) {
        e.preventDefault();
        e.returnValue = "";
      }
    };
    window.addEventListener("beforeunload", unload);
    return () => window.removeEventListener("beforeunload", unload);
  }, []);
  function beforeNavigate(): boolean {
    if (importingRef.current) {
      setError({ message: importLeaveBlockedReason });
      return false;
    }
    return true;
  }
  return (
    <RecordsShell
      onBeforeNavigate={beforeNavigate}
      navigationLocked={importing}
      navigationLockedReason={importing ? importLeaveBlockedReason : undefined}
      onLockedNavigate={() => setError({ message: importLeaveBlockedReason })}
      onOpenSettings={openSettingsDialog}
    >
      <div className="records-heading">
        <div>
          <h1>课堂记录</h1>
          <p>回看每一次听讲，整理你的笔记与总结。</p>
        </div>
        <div className="records-heading-actions">
          <button
            type="button"
            className="primary-btn"
            onClick={openImportDialog}
            disabled={action}
          >
            <FileUp size={16} aria-hidden="true" />
            导入音视频
          </button>
          <button
            type="button"
            className="outline-btn"
            onClick={() => void reload()}
            disabled={loading || action}
          >
            <RefreshCw size={16} aria-hidden="true" />
            刷新
          </button>
        </div>
      </div>
      <div className="records-toolbar">
        <div className="record-view-tabs" role="group" aria-label="记录范围">
          <button
            aria-pressed={view === "active"}
            onClick={() => {
              setView("active");
              setOffset(0);
              setNotice("");
              reload();
            }}
          >
            全部课堂
          </button>
          <button
            aria-pressed={view === "trash"}
            onClick={() => {
              setView("trash");
              setOffset(0);
              setNotice("");
              reload();
            }}
          >
            回收站
          </button>
        </div>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            setSearch(query.trim());
            setOffset(0);
            reload();
          }}
          className="records-search"
        >
          <Search size={17} aria-hidden="true" className="records-search-icon" />
          <input
            aria-label="搜索课堂标题、原文、笔记或总结"
            placeholder="搜索课堂标题、原文、笔记或总结..."
            value={query}
            maxLength={160}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape" && (query || search)) {
                e.preventDefault();
                clearSearch();
              }
            }}
          />
          {(query || search) && (
            <button
              type="button"
              className="records-search-clear"
              aria-label="清空搜索"
              title="清空搜索"
              onClick={clearSearch}
            >
              <X size={15} aria-hidden="true" />
            </button>
          )}
          <button type="submit" className="records-search-submit">
            搜索
          </button>
        </form>
      </div>
      <div className="records-subbar">
        <div
          className="record-scope-chips"
          role="group"
          aria-label="搜索范围筛选"
        >
          {SCOPE_OPTIONS.map((opt) => (
            <button
              key={opt.value}
              type="button"
              className="record-scope-chip"
              aria-pressed={scope === opt.value}
              onClick={() => {
                const nextSearch = query.trim();
                if (scope === opt.value && nextSearch === search) return;
                setScope(opt.value);
                setSearch(nextSearch);
                setOffset(0);
                if (nextSearch || search) reload();
              }}
            >
              {opt.label}
            </button>
          ))}
        </div>
        <LiveStatusRegion as="div" className="records-count">
          {search ? (
            <>
              {view === "trash" ? "回收站中找到 " : "找到 "}
              <strong>{page.total}</strong> 堂匹配课堂 · 按相关度排序
            </>
          ) : (
            <>
              {view === "trash" ? "回收站" : "课堂"} · {page.total} 条
              {view === "trash" && (
                <span>删除的课堂可恢复，原文、笔记和总结会一并保留。</span>
              )}
            </>
          )}
        </LiveStatusRegion>
      </div>
      <RecoveryBanner
        error={error}
        reconnectHref="/signin-with-chatgpt?return_to=%2Frecords"
        onDismiss={() => setError(null)}
      />
      <RecoveryBanner
        error={
          audioCleanupFailure
            ? { message: formatLocalAudioCleanupError(audioCleanupFailure) }
            : null
        }
        retryLabel={retryingAudioCleanup ? "正在清理…" : "重试清理本地音频"}
        retryDisabled={retryingAudioCleanup}
        onRetry={() => void handleRetryAudioCleanup()}
        onDismiss={() => setAudioCleanupFailure(null)}
      />
      {notice && (
        <p className="record-notice" role="status">
          {notice}
        </p>
      )}
      {loading ? (
        <div className="records-empty" role="status">
          正在加载课堂记录…
        </div>
      ) : !page.classrooms.length ? (
        <div className="records-empty">
          <BookOpen size={32} aria-hidden="true" />
          <h2>
            {search
              ? "没有找到匹配的课堂"
              : view === "trash"
                ? "回收站为空"
                : "还没有课堂记录"}
          </h2>
          <p>
            {search
              ? "试试其他中英文关键词或切换搜索范围。"
              : view === "trash"
                ? "移入回收站的课堂会出现在这里。"
                : "开始听讲后，课堂原文和翻译会自动保存。"}
          </p>
          {search ? (
            <button
              type="button"
              className="outline-btn"
              onClick={clearSearch}
            >
              清空搜索
            </button>
          ) : view === "active" ? (
            <Link className="primary-btn" href="/">
              开始听讲
            </Link>
          ) : null}
        </div>
      ) : (
        <div className="records-list">
          {page.classrooms.map((row) => (
            <article className="record-card" key={row.id}>
              <div className="record-card-icon">
                <BookOpen size={23} aria-hidden="true" />
              </div>
              <div className="record-card-body">
                <h2>
                  {view === "active" ? (
                    <Link
                      href={buildRecordHref(
                        row.id,
                        search,
                        null,
                        null,
                        currentListUrl,
                      )}
                    >
                      {search
                        ? renderHighlightedSnippet(row.title, search)
                        : row.title}
                    </Link>
                  ) : search ? (
                    renderHighlightedSnippet(row.title, search)
                  ) : (
                    row.title
                  )}
                </h2>
                <div className="record-meta">
                  <span>
                    {new Date(row.created_at).toLocaleString("zh-CN")}
                  </span>
                  <span>{row.segment_count} 段原文</span>
                  <span>{row.analysis_count} 份总结</span>
                  {!!row.has_notes && <span>有笔记</span>}
                  {search && typeof row.match_count === "number" && (
                    <span className="record-match-count">
                      共 {row.match_count} 处匹配
                    </span>
                  )}
                </div>
                {search && row.matches && row.matches.length > 0 ? (
                  <div className="record-snippets">
                    {row.matches.map((snippet, idx) => {
                      const content = (
                        <>
                          <span className="record-snippet-badge">
                            {SOURCE_LABELS[snippet.source]}
                          </span>
                          {snippet.offset_ms !== null && (
                            <span className="record-snippet-time">
                              {formatTime(snippet.offset_ms)}
                            </span>
                          )}
                          <p className="record-snippet-text">
                            {renderHighlightedSnippet(snippet.text, search)}
                          </p>
                        </>
                      );
                      return view === "active" ? (
                        <Link
                          key={`${snippet.source}-${snippet.offset_ms ?? "na"}-${idx}`}
                          href={buildRecordHref(
                            row.id,
                            search,
                            snippet.offset_ms,
                            snippet.source,
                            currentListUrl,
                          )}
                          className="record-snippet-row"
                        >
                          {content}
                        </Link>
                      ) : (
                        <div
                          key={`${snippet.source}-${snippet.offset_ms ?? "na"}-${idx}`}
                          className="record-snippet-row is-static"
                        >
                          {content}
                        </div>
                      );
                    })}
                  </div>
                ) : (
                  <p className="record-excerpt">
                    {row.excerpt || "这堂课还没有转写内容。"}
                  </p>
                )}
                {row.deleted_at && (
                  <p className="record-meta">
                    删除于 {new Date(row.deleted_at).toLocaleString("zh-CN")}
                  </p>
                )}
              </div>
              <div className="record-card-actions">
                {view === "trash" ? (
                  <button
                    className="outline-btn"
                    disabled={action}
                    onClick={() =>
                      void mutate(
                        () =>
                          api(`/api/classrooms/${row.id}/restore`, {
                            method: "POST",
                          }),
                        "课堂已恢复。",
                      )
                    }
                  >
                    <RotateCcw size={15} aria-hidden="true" />
                    恢复课堂
                  </button>
                ) : (
                  <>
                    <Link
                      className="outline-btn"
                      href={buildRecordHref(
                        row.id,
                        search,
                        null,
                        null,
                        currentListUrl,
                      )}
                    >
                      回看课堂
                    </Link>
                    <button
                      className="icon-btn"
                      aria-label={`重命名 ${row.title}`}
                      disabled={action}
                      onClick={() => {
                        setDialogError(null);
                        setEdit(row);
                        setTitle(row.title);
                      }}
                    >
                      <Pencil size={17} aria-hidden="true" />
                    </button>
                    <button
                      className="icon-btn"
                      aria-label={`导出 ${row.title}`}
                      disabled={action}
                      onClick={async () => {
                        setAction(true);
                        try {
                          const loaded = await readFullClassroom(row.id);
                          setExportData(loaded);
                        } catch (e) {
                          setError(toRecoveryError(e));
                        } finally {
                          setAction(false);
                        }
                      }}
                    >
                      <Download size={17} aria-hidden="true" />
                    </button>
                    <button
                      className="icon-btn delete-record"
                      aria-label={`删除 ${row.title}`}
                      disabled={action}
                      onClick={() => {
                        setDialogError(null);
                        setRemove(row);
                      }}
                    >
                      <Trash2 size={17} aria-hidden="true" />
                    </button>
                  </>
                )}
              </div>
            </article>
          ))}
        </div>
      )}
      {page.total > 30 && (
        <div className="record-pagination">
          <button
            className="outline-btn"
            disabled={offset === 0 || loading || action}
            onClick={() => {
              setOffset(Math.max(0, offset - 30));
              reload();
            }}
          >
            上一页
          </button>
          <span>第 {Math.floor(offset / 30) + 1} 页</span>
          <button
            className="outline-btn"
            disabled={page.nextOffset === null || loading || action}
            onClick={() => {
              setOffset(page.nextOffset!);
              reload();
            }}
          >
            下一页
          </button>
        </div>
      )}
      <Dialog
        open={!!edit}
        onOpenChange={(open) => {
          if (!open && !action) {
            setEdit(null);
            setDialogError(null);
          }
        }}
      >
        <DialogContent>
          <DialogTitle>重命名课堂</DialogTitle>
          <DialogDescription>
            名称会同步显示在课堂和 Agent 的记录列表中。
          </DialogDescription>
          <RecoveryBanner
            error={dialogError}
            className="dialog-error-banner"
            reconnectHref="/signin-with-chatgpt?return_to=%2Frecords"
            onDismiss={() => setDialogError(null)}
          />
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (edit)
                void mutate(
                  () =>
                    api(`/api/classrooms/${edit.id}`, {
                      method: "PUT",
                      body: JSON.stringify({
                        title: title.trim(),
                        revision: edit.revision,
                      }),
                    }),
                  "课堂名称已更新。",
                  { inDialog: true },
                );
            }}
          >
            <label className="field">
              课堂名称
              <input
                autoFocus
                required
                maxLength={160}
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                disabled={action}
              />
            </label>
            <button
              className="primary-btn create-btn"
              disabled={!title.trim() || action}
            >
              保存名称
            </button>
          </form>
        </DialogContent>
      </Dialog>
      <Dialog
        open={!!remove}
        onOpenChange={(open) => {
          if (!open && !action) {
            setRemove(null);
            setDialogError(null);
          }
        }}
      >
        <DialogContent>
          <DialogTitle>将课堂移入回收站？</DialogTitle>
          <DialogDescription>
            「{remove?.title}」将从课堂列表及 Agent
            可读取的记录中隐藏，并清除该课堂的本地音频以释放浏览器存储空间。原文、译文、笔记和总结仍保留，可以在回收站恢复（恢复后可重新关联本地音频）。
          </DialogDescription>
          <RecoveryBanner
            error={dialogError}
            className="dialog-error-banner"
            reconnectHref="/signin-with-chatgpt?return_to=%2Frecords"
            onDismiss={() => setDialogError(null)}
          />
          <div className="record-dialog-actions">
            <button
              className="outline-btn"
              disabled={action}
              onClick={() => {
                setRemove(null);
                setDialogError(null);
              }}
            >
              取消
            </button>
            <button
              className="primary-btn danger-btn"
              disabled={action}
              onClick={() => {
                if (remove) {
                  void handleTrashClassroom(remove);
                }
              }}
            >
              {action ? "处理中…" : "移入回收站"}
            </button>
          </div>
        </DialogContent>
      </Dialog>
      <ImportMediaDialog
        open={importOpen}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) {
            importAudioWarningRef.current = "";
            setImportAudioWarning("");
          }
          setImportOpen(nextOpen);
        }}
        canAppendCurrent={false}
        missingConnectionKeys={resolveMissingConnectionKeys(
          importSettings,
          configured,
        )}
        defaultRetainLocalAudio={importSettings.retainLocalAudio}
        audioWarning={importAudioWarning}
        onOpenSettings={openSettingsDialog}
        onRunImport={async ({
          file,
          title: nextTitle,
          retainLocalAudio,
          onProgress,
        }) => {
          const abort = new AbortController();
          importAbortRef.current = abort;
          lastImportSignalRef.current = abort.signal;
          importAudioWarningRef.current = "";
          setImportAudioWarning("");
          importingRef.current = true;
          setImporting(true);
          let createdClassroomId: string | null = null;
          try {
            const result = await runRecordsMediaImport({
              file,
              title: nextTitle,
              settings: importSettings,
              retainLocalAudio,
              signal: abort.signal,
              onAudioWarning: (message) => {
                if (importAbortRef.current !== abort) return;
                const trimmed = message.trim();
                if (!trimmed || importAudioWarningRef.current) return;
                importAudioWarningRef.current = trimmed;
                if (mountedRef.current) {
                  setImportAudioWarning(trimmed);
                }
              },
              onProgress: (event) => {
                if (event.classroomId) {
                  createdClassroomId = event.classroomId;
                }
                onProgress(event);
              },
            });
            if (result.cancelled && result.classroomId && mountedRef.current) {
              reload();
            }
            return result;
          } catch (err) {
            if (createdClassroomId && mountedRef.current) {
              reload();
            }
            throw err;
          } finally {
            if (importAbortRef.current === abort) {
              importAbortRef.current = null;
              importingRef.current = false;
              if (mountedRef.current) {
                setImporting(false);
              }
            }
          }
        }}
        onCancelImport={() => {
          importAbortRef.current?.abort();
        }}
        onCompleted={(result) => {
          if (
            !mountedRef.current ||
            result.cancelled ||
            lastImportSignalRef.current?.aborted
          ) {
            return;
          }
          reload();
          if (
            result.phase === "completed" &&
            result.classroomId &&
            !importAudioWarningRef.current
          ) {
            setImportOpen(false);
            router.push(`/?classroom=${encodeURIComponent(result.classroomId)}`);
          }
        }}
        onOpenClassroom={(classroomId) => {
          router.push(`/?classroom=${encodeURIComponent(classroomId)}`);
        }}
      />
      <ClassroomExportDialog
        open={exportData !== null}
        onOpenChange={(open) => {
          if (!open) setExportData(null);
        }}
        data={exportData}
      />
      <Dialog open={settingsOpen} onOpenChange={setSettingsOpen}>
        <DialogContent className="settings-dialog">
          {settingsOpen && (
            <ConnectionSettings
              scope="import"
              settings={importSettings}
              configured={configured}
              missingKeys={null}
              devices={[]}
              locked={importing}
              onClear={() => {
                clearConnectionSettings(localStorage);
                const reset = { ...initialSettings, translationKeys: [] };
                setImportSettings(reset);
                return reset;
              }}
              onApply={(nextSettings) => {
                saveConnectionSettings(localStorage, nextSettings);
                setImportSettings(nextSettings);
                setSettingsOpen(false);
              }}
            />
          )}
        </DialogContent>
      </Dialog>
    </RecordsShell>
  );
}
