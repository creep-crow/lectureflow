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
  Folder as FolderIcon,
  FolderPlus,
  Tag,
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
  MAX_CLASSROOM_TAGS_COUNT,
  MAX_CLASSROOM_TAG_LENGTH,
  MAX_FOLDER_NAME_LENGTH,
  UNFILED_FOLDER_ID,
  validateClassroomTagsInput,
  type ClassroomRecord,
  type Folder,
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
import { useArchiveJournalCounts } from "@/hooks/use-archive-journal";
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
type FoldersResponse = {
  folders: Folder[];
  unfiled_count: number;
  available_tags?: string[];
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
    [folderId, setFolderId] = useState(""),
    [tag, setTag] = useState(""),
    [folders, setFolders] = useState<Folder[]>([]),
    [foldersLoaded, setFoldersLoaded] = useState(false),
    [unfiledCount, setUnfiledCount] = useState(0),
    [availableTags, setAvailableTags] = useState<string[]>([]),
    [foldersRefresh, setFoldersRefresh] = useState(0),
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
    [editFolderId, setEditFolderId] = useState(""),
    [editTagsInput, setEditTagsInput] = useState(""),
    [folderCreateOpen, setFolderCreateOpen] = useState(false),
    [newFolderName, setNewFolderName] = useState(""),
    [folderRenameTarget, setFolderRenameTarget] = useState<Folder | null>(null),
    [renameFolderName, setRenameFolderName] = useState(""),
    [folderDeleteTarget, setFolderDeleteTarget] = useState<Folder | null>(null),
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
  const {
    countsByClassroom: journalCountsByClassroom,
    mergeForExport: mergeClassroomJournalForExport,
  } = useArchiveJournalCounts(refresh);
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
  const currentListUrl = buildRecordListUrl({
    view,
    scope,
    search,
    offset,
    folderId,
    tag,
  });
  function reload() {
    setLoading(true);
    setRefresh((v) => v + 1);
  }
  function reloadAll() {
    setFoldersRefresh((v) => v + 1);
    reload();
  }
  function clearSearch() {
    setQuery("");
    setSearch("");
    setOffset(0);
    reload();
  }
  function clearAllFilters() {
    setQuery("");
    setSearch("");
    setScope("all");
    setFolderId("");
    setTag("");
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
      setFolderId(next.folderId ?? "");
      setTag(next.tag ?? "");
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
      setFolderId(next.folderId ?? "");
      setTag(next.tag ?? "");
      setQuery(next.search);
      setSearch(next.search);
      setOffset(next.offset);
      setLoading(true);
      setRefresh((v) => v + 1);
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);
  useEffect(() => {
    if (!urlHydrated) return;
    const abort = new AbortController();
    void api<FoldersResponse>("/api/folders", { signal: abort.signal })
      .then((data) => {
        if (!abort.signal.aborted) {
          setFolders(data.folders);
          setUnfiledCount(data.unfiled_count);
          setAvailableTags(data.available_tags ?? []);
          setFoldersLoaded(true);
        }
      })
      .catch(() => {
        if (!abort.signal.aborted) {
          setFoldersLoaded(true);
        }
      });
    return () => abort.abort();
  }, [urlHydrated, foldersRefresh]);
  const activeQueryScope: SearchScope = search ? scope : "all";
  useEffect(() => {
    if (!urlHydrated) return;
    const abort = new AbortController();
    const params = new URLSearchParams({
      manage: "1",
      view,
      offset: String(offset),
      q: search,
      scope: activeQueryScope,
    });
    if (folderId) params.set("folderId", folderId);
    if (tag) params.set("tag", tag);
    void api<Page>(`/api/classrooms?${params.toString()}`, {
      signal: abort.signal,
    })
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
  }, [urlHydrated, view, activeQueryScope, folderId, tag, offset, search, refresh]);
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
      setFolderCreateOpen(false);
      setFolderRenameTarget(null);
      setFolderDeleteTarget(null);
      setDialogError(null);
      setNotice(message);
      reloadAll();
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
      reloadAll();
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
            onClick={() => void reloadAll()}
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
      {(() => {
        const selectedFolder = folders.find((f) => f.id === folderId) ?? null;
        const tagMap = new Map<string, string>();
        for (const item of availableTags) {
          tagMap.set(item.toLowerCase(), item);
        }
        for (const row of page.classrooms) {
          for (const item of row.tags ?? []) {
            if (!tagMap.has(item.toLowerCase())) {
              tagMap.set(item.toLowerCase(), item);
            }
          }
        }
        if (tag && !tagMap.has(tag.toLowerCase())) {
          tagMap.set(tag.toLowerCase(), tag);
        }
        const tagChoices = [...tagMap.values()].sort((a, b) =>
          a.localeCompare(b, undefined, { sensitivity: "base" }),
        );
        return (
          <>
            <div className="records-folder-bar">
              <div
                className="record-folder-chips"
                role="group"
                aria-label="课程文件夹筛选"
              >
                <button
                  type="button"
                  className="record-folder-chip"
                  aria-pressed={folderId === ""}
                  onClick={() => {
                    if (folderId === "") return;
                    setFolderId("");
                    setOffset(0);
                    reload();
                  }}
                >
                  <FolderIcon size={14} aria-hidden="true" />
                  全部课程
                </button>
                {folders.map((folder) => (
                  <button
                    key={folder.id}
                    type="button"
                    className="record-folder-chip"
                    aria-pressed={folderId === folder.id}
                    onClick={() => {
                      if (folderId === folder.id) return;
                      setFolderId(folder.id);
                      setOffset(0);
                      reload();
                    }}
                  >
                    <FolderIcon size={14} aria-hidden="true" />
                    <span>{folder.name}</span>
                    <span className="record-folder-count">
                      {folder.classroom_count}
                    </span>
                  </button>
                ))}
                <button
                  type="button"
                  className="record-folder-chip"
                  aria-pressed={folderId === UNFILED_FOLDER_ID}
                  onClick={() => {
                    if (folderId === UNFILED_FOLDER_ID) return;
                    setFolderId(UNFILED_FOLDER_ID);
                    setOffset(0);
                    reload();
                  }}
                >
                  <span>未归类</span>
                  <span className="record-folder-count">{unfiledCount}</span>
                </button>
              </div>
              <div className="records-folder-actions">
                {selectedFolder && (
                  <>
                    <button
                      type="button"
                      className="outline-btn record-folder-action-btn"
                      disabled={action}
                      onClick={() => {
                        setDialogError(null);
                        setFolderRenameTarget(selectedFolder);
                        setRenameFolderName(selectedFolder.name);
                      }}
                    >
                      <Pencil size={14} aria-hidden="true" />
                      重命名课程
                    </button>
                    <button
                      type="button"
                      className="outline-btn record-folder-action-btn delete-record"
                      disabled={action}
                      onClick={() => {
                        setDialogError(null);
                        setFolderDeleteTarget(selectedFolder);
                      }}
                    >
                      <Trash2 size={14} aria-hidden="true" />
                      删除课程
                    </button>
                  </>
                )}
                <button
                  type="button"
                  className="outline-btn record-folder-action-btn"
                  disabled={action}
                  onClick={() => {
                    setDialogError(null);
                    setNewFolderName("");
                    setFolderCreateOpen(true);
                  }}
                >
                  <FolderPlus size={14} aria-hidden="true" />
                  新建课程
                </button>
              </div>
            </div>
            {tagChoices.length > 0 && (
              <div
                className="records-tag-bar"
                role="group"
                aria-label="标签筛选"
              >
                <span className="records-tag-label">
                  <Tag size={13} aria-hidden="true" />
                  标签
                </span>
                <button
                  type="button"
                  className="record-tag-chip"
                  aria-pressed={tag === ""}
                  onClick={() => {
                    if (tag === "") return;
                    setTag("");
                    setOffset(0);
                    reload();
                  }}
                >
                  全部标签
                </button>
                {tagChoices.map((item) => {
                  const active =
                    tag.toLowerCase() === item.toLowerCase();
                  return (
                    <button
                      key={item}
                      type="button"
                      className="record-tag-chip"
                      aria-pressed={active}
                      onClick={() => {
                        setTag(active ? "" : item);
                        setOffset(0);
                        reload();
                      }}
                    >
                      #{item}
                    </button>
                  );
                })}
              </div>
            )}
          </>
        );
      })()}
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
            {search || folderId || tag
              ? "没有找到匹配的课堂"
              : view === "trash"
                ? "回收站为空"
                : "还没有课堂记录"}
          </h2>
          <p>
            {search || folderId || tag
              ? "试试调整课程文件夹、标签筛选，或更换中英文关键词。"
              : view === "trash"
                ? "移入回收站的课堂会出现在这里。"
                : "开始听讲后，课堂原文和翻译会自动保存。"}
          </p>
          {search || folderId || tag ? (
            <button
              type="button"
              className="outline-btn"
              onClick={clearAllFilters}
            >
              清空筛选
            </button>
          ) : view === "active" ? (
            <Link className="primary-btn" href="/">
              开始听讲
            </Link>
          ) : null}
        </div>
      ) : (
        <div className="records-list">
          {page.classrooms.map((row) => {
            const journalCounts =
              view === "active" ? journalCountsByClassroom[row.id] : undefined;
            const hasJournalBadges = Boolean(
              journalCounts &&
                (journalCounts.pending > 0 || journalCounts.quarantined > 0),
            );
            return (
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
                {(row.folder_name ||
                  (row.tags && row.tags.length > 0) ||
                  hasJournalBadges) && (
                  <div className="record-badges">
                    {journalCounts && journalCounts.pending > 0 && (
                      <span className="record-journal-badge is-pending">
                        待同步 {journalCounts.pending} 段
                      </span>
                    )}
                    {journalCounts && journalCounts.quarantined > 0 && (
                      <span className="record-journal-badge is-quarantined">
                        异常隔离 {journalCounts.quarantined} 段
                      </span>
                    )}
                    {row.folder_id && row.folder_name && (
                      <button
                        type="button"
                        className="record-folder-badge"
                        onClick={() => {
                          setFolderId(row.folder_id ?? "");
                          setOffset(0);
                          reload();
                        }}
                      >
                        <FolderIcon size={12} aria-hidden="true" />
                        {row.folder_name}
                      </button>
                    )}
                    {(row.tags ?? []).map((item) => (
                      <button
                        key={item}
                        type="button"
                        className="record-tag-badge"
                        onClick={() => {
                          setTag(item);
                          setOffset(0);
                          reload();
                        }}
                      >
                        #{item}
                      </button>
                    ))}
                  </div>
                )}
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
                      aria-label={`编辑 ${row.title}`}
                      disabled={action}
                      onClick={() => {
                        setDialogError(null);
                        setEdit(row);
                        setTitle(row.title);
                        setEditFolderId(row.folder_id ?? "");
                        setEditTagsInput((row.tags ?? []).join(", "));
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
                          const mergedSegments =
                            await mergeClassroomJournalForExport(
                              row.id,
                              loaded.segments,
                              loaded.retired_segment_ids,
                            );
                          setExportData({
                            ...loaded,
                            segments: mergedSegments,
                          });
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
            );
          })}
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
          <DialogTitle>编辑课堂</DialogTitle>
          <DialogDescription>
            修改课堂名称、所属课程文件夹和标签，保存后将同步更新列表与实时切换器。
          </DialogDescription>
          <RecoveryBanner
            error={dialogError}
            className="dialog-error-banner"
            reconnectHref="/signin-with-chatgpt?return_to=%2Frecords"
            onDismiss={() => setDialogError(null)}
          />
          {(() => {
            const editTagsValidation = validateClassroomTagsInput(editTagsInput);
            const hasUnloadedSelectedFolder =
              !foldersLoaded &&
              Boolean(editFolderId) &&
              !folders.some((f) => f.id === editFolderId);
            return (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (edit && !editTagsValidation.error) {
                void mutate(
                  () =>
                    api(`/api/classrooms/${edit.id}`, {
                      method: "PUT",
                      body: JSON.stringify({
                        title: title.trim(),
                        revision: edit.revision,
                        folder_id: editFolderId || null,
                        tags: editTagsValidation.tags,
                      }),
                    }),
                  "课堂信息已更新。",
                  { inDialog: true },
                );
              }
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
            <label className="field">
              所属课程
              <select
                className="field-select"
                value={editFolderId}
                onChange={(e) => setEditFolderId(e.target.value)}
                disabled={action || !foldersLoaded}
              >
                {hasUnloadedSelectedFolder && (
                  <option value={editFolderId}>
                    {edit?.folder_name || "加载课程中..."}
                  </option>
                )}
                <option value="">
                  {foldersLoaded ? "未归类" : "加载课程中..."}
                </option>
                {folders.map((folder) => (
                  <option key={folder.id} value={folder.id}>
                    {folder.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="field">
              标签（逗号分隔，最多 {MAX_CLASSROOM_TAGS_COUNT} 个，每个不超过{" "}
              {MAX_CLASSROOM_TAG_LENGTH} 字）
              <input
                placeholder="例如：midterm, week-3, review"
                value={editTagsInput}
                onChange={(e) => setEditTagsInput(e.target.value)}
                disabled={action}
                aria-invalid={Boolean(editTagsValidation.error)}
              />
            </label>
            {editTagsValidation.error && (
              <p className="field-error" role="alert">
                {editTagsValidation.error}
              </p>
            )}
            {editTagsValidation.tags.length > 0 && (
              <div className="record-edit-tag-preview" aria-label="标签预览">
                {editTagsValidation.tags.map((item, idx) => {
                  const isInvalid =
                    idx >= MAX_CLASSROOM_TAGS_COUNT ||
                    item.length > MAX_CLASSROOM_TAG_LENGTH;
                  return (
                  <span
                    key={item}
                    className={`record-tag-badge is-static${isInvalid ? " is-invalid" : ""}`}
                  >
                    #{item}
                    <button
                      type="button"
                      className="record-tag-remove"
                      aria-label={`移除标签 ${item}`}
                      disabled={action}
                      onClick={() => {
                        const remaining = editTagsValidation.tags.filter(
                          (t) => t.toLowerCase() !== item.toLowerCase(),
                        );
                        setEditTagsInput(remaining.join(", "));
                      }}
                    >
                      <X size={11} aria-hidden="true" />
                    </button>
                  </span>
                  );
                })}
              </div>
            )}
            <button
              className="primary-btn create-btn"
              disabled={!title.trim() || Boolean(editTagsValidation.error) || action}
            >
              保存修改
            </button>
          </form>
            );
          })()}
        </DialogContent>
      </Dialog>
      <Dialog
        open={folderCreateOpen}
        onOpenChange={(open) => {
          if (!open && !action) {
            setFolderCreateOpen(false);
            setDialogError(null);
          }
        }}
      >
        <DialogContent>
          <DialogTitle>新建课程文件夹</DialogTitle>
          <DialogDescription>
            按课程归类整学期的课堂记录，方便复习与切换。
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
              void mutate(
                () =>
                  api<Folder>("/api/folders", {
                    method: "POST",
                    body: JSON.stringify({ name: newFolderName.trim() }),
                  }).then((created) => {
                    setFolderId(created.id);
                    setOffset(0);
                    setNewFolderName("");
                  }),
                "课程文件夹已创建。",
                { inDialog: true },
              );
            }}
          >
            <label className="field">
              课程名称
              <input
                autoFocus
                required
                maxLength={MAX_FOLDER_NAME_LENGTH}
                placeholder="例如：CS 229 Machine Learning"
                value={newFolderName}
                onChange={(e) => setNewFolderName(e.target.value)}
                disabled={action}
              />
            </label>
            <button
              className="primary-btn create-btn"
              disabled={!newFolderName.trim() || action}
            >
              创建课程
            </button>
          </form>
        </DialogContent>
      </Dialog>
      <Dialog
        open={!!folderRenameTarget}
        onOpenChange={(open) => {
          if (!open && !action) {
            setFolderRenameTarget(null);
            setDialogError(null);
          }
        }}
      >
        <DialogContent>
          <DialogTitle>重命名课程文件夹</DialogTitle>
          <DialogDescription>
            重命名后，该课程下的所有课堂都会自动显示新名称。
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
              if (folderRenameTarget) {
                void mutate(
                  () =>
                    api<Folder>(`/api/folders/${folderRenameTarget.id}`, {
                      method: "PUT",
                      body: JSON.stringify({ name: renameFolderName.trim() }),
                    }),
                  "课程名称已更新。",
                  { inDialog: true },
                );
              }
            }}
          >
            <label className="field">
              课程名称
              <input
                autoFocus
                required
                maxLength={MAX_FOLDER_NAME_LENGTH}
                value={renameFolderName}
                onChange={(e) => setRenameFolderName(e.target.value)}
                disabled={action}
              />
            </label>
            <button
              className="primary-btn create-btn"
              disabled={!renameFolderName.trim() || action}
            >
              保存课程名称
            </button>
          </form>
        </DialogContent>
      </Dialog>
      <Dialog
        open={!!folderDeleteTarget}
        onOpenChange={(open) => {
          if (!open && !action) {
            setFolderDeleteTarget(null);
            setDialogError(null);
          }
        }}
      >
        <DialogContent>
          <DialogTitle>删除课程文件夹？</DialogTitle>
          <DialogDescription>
            删除「{folderDeleteTarget?.name}
            」不会删除其中的任何课堂。该课程下的课堂会自动移动到「未归类」视图中保留。
          </DialogDescription>
          <RecoveryBanner
            error={dialogError}
            className="dialog-error-banner"
            reconnectHref="/signin-with-chatgpt?return_to=%2Frecords"
            onDismiss={() => setDialogError(null)}
          />
          <div className="record-dialog-actions">
            <button
              type="button"
              className="outline-btn"
              disabled={action}
              onClick={() => {
                setFolderDeleteTarget(null);
                setDialogError(null);
              }}
            >
              取消
            </button>
            <button
              type="button"
              className="primary-btn danger-btn"
              disabled={action}
              onClick={() => {
                if (folderDeleteTarget) {
                  const deletingId = folderDeleteTarget.id;
                  void mutate(
                    () =>
                      api(`/api/folders/${deletingId}`, {
                        method: "DELETE",
                      }).then(() => {
                        if (folderId === deletingId) {
                          setFolderId("");
                          setOffset(0);
                        }
                      }),
                    "课程文件夹已删除，原课堂已移至未归类。",
                    { inDialog: true },
                  );
                }
              }}
            >
              {action ? "处理中…" : "确认删除"}
            </button>
          </div>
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
