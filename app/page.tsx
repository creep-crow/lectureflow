"use client";
import { useState, useEffect, useRef, useCallback } from "react";
import { useRouter } from "next/navigation";
import {
  AudioLines,
  Mic,
  Settings2,
  Download,
  Sparkles,
  BookOpen,
  ArrowUpRight,
  Radio,
  Plug,
  Play,
  Check,
  Square,
  Plus,
  Copy,
  X,
  History,
  ArrowDown,
  PanelRightClose,
  PanelRightOpen,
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
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { AppShell } from "@/components/app-shell";
import Link from "@/components/classroom-link";
import { ConnectionSettings } from "@/components/connection-settings";
import { LiveStatusRegion } from "@/components/live-status-region";
import { LevelMeter, RecordingTimer } from "@/components/live-telemetry";
import { NotesEditor } from "@/components/notes-editor";
import { RecoveryBanner } from "@/components/recovery-banner";
import { TranscriptList } from "@/components/transcript-list";
import { usesDefaultTranslationKey } from "@/lib/translation-config";
import {
  missingConnectionKeys,
  type MissingConnectionKeys,
} from "@/lib/connection-preferences";
import {
  resolveFollowOnScroll,
  type ScrollMetrics,
} from "@/lib/transcript-scroll";
import { guardClassroomLeave } from "@/lib/navigation-guard";
import { useClassroom } from "@/hooks/use-classroom";
import { useWebMcp } from "@/hooks/use-webmcp";
import { formatTime } from "@/lib/classroom-types";
import {
  isAuthRecoveryError,
  toRecoveryError,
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
    [mcpOpen, setMcpOpen] = useState(false),
    [newOpen, setNewOpen] = useState(false),
    [activeTab, setActiveTab] = useState("summary"),
    [translation, setTranslation] = useState(true),
    [follow, setFollow] = useState(true),
    [assistantCollapsed, setAssistantCollapsed] = useState(false),
    [title, setTitle] = useState(""),
    [copiedTarget, setCopiedTarget] = useState<"config" | "prompt" | null>(null),
    [copyAnnouncement, setCopyAnnouncement] = useState(""),
    [endpoint, setEndpoint] = useState(""),
    [mcpConfig, setMcpConfig] = useState(""),
    [mcpClient, setMcpClient] = useState("generic"),
    [mcpReadOnly, setMcpReadOnly] = useState(false),
    [mcpPlacement, setMcpPlacement] = useState(""),
    [mcpLoading, setMcpLoading] = useState(false),
    [configured, setConfigured] = useState({ gemini: false, deepseek: false }),
    [dismissedNotesError, setDismissedNotesError] =
      useState<RecoveryError | null>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const followRef = useRef(follow);
  const assistantCollapsedRef = useRef(assistantCollapsed);
  const programmaticScroll = useRef(false);
  const layoutShiftGuard = useRef(false);
  const layoutShiftFrames = useRef<[number | null, number | null]>([
    null,
    null,
  ]);
  const lastScrollMetrics = useRef<ScrollMetrics | null>(null);
  const scrollFrame = useRef<number | null>(null);
  const copyTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    followRef.current = follow;
  }, [follow]);
  useEffect(() => {
    assistantCollapsedRef.current = assistantCollapsed;
  }, [assistantCollapsed]);
  useEffect(() => {
    const frames = layoutShiftFrames.current;
    return () => {
      if (copyTimer.current) clearTimeout(copyTimer.current);
      if (scrollFrame.current !== null) cancelAnimationFrame(scrollFrame.current);
      if (frames[0] !== null) cancelAnimationFrame(frames[0]);
      if (frames[1] !== null) cancelAnimationFrame(frames[1]);
    };
  }, []);
  useEffect(() => {
    if (!mcpOpen) return;
    const controller = new AbortController();
    void fetch(`/api/local/mcp-config?client=${encodeURIComponent(mcpClient)}&readOnly=${mcpReadOnly ? "1" : "0"}`, { signal: controller.signal })
      .then(async response => response.ok ? await response.json() as { content?: string; placement?: string } : null)
      .then(data => { if (!controller.signal.aborted) { setMcpConfig(data?.content || ""); setMcpPlacement(data?.placement || ""); } })
      .catch(() => {})
      .finally(() => { if (!controller.signal.aborted) setMcpLoading(false); });
    return () => controller.abort();
  }, [mcpOpen, mcpClient, mcpReadOnly]);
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
      ignoreProgrammatic: programmaticScroll.current,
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
  function startLayoutShiftGuard() {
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
  }
  function toggleAssistantPanel() {
    const next = !assistantCollapsedRef.current;
    assistantCollapsedRef.current = next;
    startLayoutShiftGuard();
    setAssistantCollapsed(next);
  }
  function revealNotesPanel() {
    if (assistantCollapsedRef.current) {
      assistantCollapsedRef.current = false;
      startLayoutShiftGuard();
      setAssistantCollapsed(false);
    }
    setActiveTab("notes");
  }
  function jumpToLatest() {
    followRef.current = true;
    setFollow(true);
    scrollToBottom();
  }
  const recording = c.status !== "idle",
    locked =
      recording ||
      c.busy ||
      c.unsaved > 0 ||
      c.translationPending > 0,
    canResumeDuringTranslation = Boolean(c.current && !c.demo),
    startDisabled =
      c.busy || (c.translationPending > 0 && !canResumeDuringTranslation),
    recordDisabledReason =
      c.status === "stopping"
        ? "正在收尾当前录音，请稍候…"
        : !recording && c.busy
          ? "正在加载课堂数据，请稍候…"
          : !recording &&
              c.translationPending > 0 &&
              !canResumeDuringTranslation
            ? "正在等待翻译同步完成…"
            : "",
    navigationLockedReason = recording
      ? "正在录音，请先停止听讲再离开当前页面。"
      : c.busy
        ? "正在加载课堂数据，请稍候再离开当前页面。"
        : c.translationPending > 0
          ? "正在等待翻译同步完成，请稍候再离开当前页面。"
          : c.unsaved > 0
            ? "仍有未保存的课堂转写，请等待同步完成后再离开。"
            : "";
  const notesAuthError =
    c.notesErrorInfo &&
    isAuthRecoveryError(c.notesErrorInfo) &&
    c.notesErrorInfo !== dismissedNotesError
      ? c.notesErrorInfo
      : null;
  const bannerError = c.errorInfo ?? notesAuthError;
  const reconnectHref =
    "/signin-with-chatgpt?return_to=" +
    encodeURIComponent(
      c.current && !c.demo ? `/?classroom=${c.current.id}` : "/",
    );
  const prompt = c.current
    ? "请使用 LectureFlow 工具读取课堂「" +
      c.current.title +
      "」（classroom_id: " +
      c.current.id +
      "）的完整转写和已有笔记，按 nextCursor 读取所有分页。请用中文梳理核心概念、论证脉络、难点与复习问题，引用转写时间戳，区分课堂原文与补充解释，并调用 save_classroom_analysis 将总结保存到这堂课。不要修改转写或翻译。"
    : "请使用 LectureFlow 的 list_classrooms 找到最近一堂课，完整读取其转写与笔记，分析核心概念和难点，并调用 save_classroom_analysis 保存总结。";
  const displayedPrompt = mcpReadOnly ? prompt.replace(/并调用 save_classroom_analysis[^。]*。/g, "只在聊天中展示总结，不要保存分析。") : prompt;
  async function copy(text: string, target: "config" | "prompt") {
    try {
      await navigator.clipboard.writeText(text);
      if (copyTimer.current) clearTimeout(copyTimer.current);
      setCopiedTarget(target);
      setCopyAnnouncement(
        target === "config" ? "已复制 MCP 配置" : "已复制总结请求",
      );
      copyTimer.current = setTimeout(() => {
        setCopiedTarget(null);
        setCopyAnnouncement("");
        copyTimer.current = null;
      }, 2000);
    } catch {
      c.setError("复制未成功，请手动选择并复制文字。");
    }
  }
  async function create() {
    if (!(await c.flushNotes())) {
      revealNotesPanel();
      setNewOpen(false);
      return;
    }
    try {
      await c.newClassroom(title.trim());
      setNewOpen(false);
      setTitle("");
    } catch (e) {
      if (c.hasPendingNotes()) {
        revealNotesPanel();
      }
      c.setErrorInfo(toRecoveryError(e));
    }
  }
  function beforeNavigate(): boolean | Promise<boolean> {
    return guardClassroomLeave({
      recording,
      busy: c.busy,
      unsaved: c.unsaved,
      translationPending: c.translationPending,
      hasPendingNotes: c.hasPendingNotes,
      flushSaves: c.drainPendingSaves,
      flushNotes: () => c.flushNotes(),
      onBlocked: c.setError,
      onNotesFailed: () => revealNotesPanel(),
    });
  }
  async function openRecords() {
    const allowed = await guardClassroomLeave({
      recording,
      busy: c.busy,
      unsaved: c.unsaved,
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
    if (value) {
      resetMcpConfig();
      setEndpoint(location.origin + "/mcp");
    } else {
      if (copyTimer.current) {
        clearTimeout(copyTimer.current);
        copyTimer.current = null;
      }
      setCopiedTarget(null);
      setCopyAnnouncement("");
    }
    setMcpOpen(value);
  }
  function resetMcpConfig() {
    setMcpConfig("");
    setMcpPlacement("");
    setMcpLoading(true);
  }
  function begin() {
    let hasServerTranslationKey = false;
    if (configured.deepseek) {
      try {
        hasServerTranslationKey = usesDefaultTranslationKey(
          c.settings.translationProtocol,
          c.settings.translationUrl,
        );
      } catch {
        hasServerTranslationKey = false;
      }
    }
    const missing = missingConnectionKeys(c.settings, {
      gemini: configured.gemini,
      hasServerTranslationKey,
    });
    if (missing) {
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
                onClick={() => {
                  setStartPrompt(null);
                  setSettingsOpen(true);
                  void c.refreshDevices();
                }}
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
            <button className="outline-btn" onClick={() => openMcp(true)}>
              <Plug size={15} aria-hidden="true" />
              连接总结助手
              <ArrowUpRight size={14} aria-hidden="true" />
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
                (c.dirty ||
                  c.notesSaveState === "error" ||
                  c.notesConflict) && (
                  <span
                    className="unsaved-dot"
                    style={
                      c.notesSaveState === "error" || c.notesConflict
                        ? { background: "var(--destructive)" }
                        : undefined
                    }
                    aria-label={
                      c.notesConflict
                        ? "笔记存在版本冲突"
                        : c.notesSaveState === "error"
                          ? "笔记保存失败"
                          : "有未保存笔记"
                    }
                  />
                )}
            </button>
          </div>
        </section>
        <RecoveryBanner
          error={bannerError}
          reconnectHref={reconnectHref}
          reauthenticating={c.reauthenticating}
          onReconnect={() => {
            setDismissedNotesError(null);
            void c.reauthenticate();
          }}
          onDismiss={() => {
            if (c.errorInfo) c.setError("");
            if (notesAuthError) setDismissedNotesError(notesAuthError);
          }}
        />
        {c.journalStorageState === "unavailable" && !c.demo && (
          <div className="storage-warning-banner" role="alert">
            <span>
              浏览器本地存储不可用，离线或刷新页面可能丢失未同步内容，请及时导出 Markdown 备份。
            </span>
            <button
              type="button"
              className="outline-btn"
              onClick={c.exportClassroom}
            >
              <Download size={14} aria-hidden="true" />
              导出 Markdown
            </button>
          </div>
        )}
        <section className="session-bar">
          <div className="session-icon">
            <BookOpen size={21} aria-hidden="true" />
          </div>
          <div className="session-name">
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
                  {c.classrooms.map((x) => (
                    <SelectItem key={x.id} value={x.id}>
                      {x.title}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            ) : (
              <strong>
                {c.demo ? "Introduction to Machine Learning" : "我的英语课堂"}
              </strong>
            )}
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
                  ? "Live 连接异常，已自动降级为分段转写，正在后台检测恢复"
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
            onClick={() => setNewOpen(true)}
          >
            <Plus size={18} aria-hidden="true" />
          </button>
          <button
            className="icon-btn"
            title="导出 Markdown"
            aria-label="导出课堂"
            disabled={!c.segments.length && !c.notes}
            onClick={c.exportClassroom}
          >
            <Download size={18} aria-hidden="true" />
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
              <label className="toggle-label">
                显示中文
                <Switch
                  checked={translation}
                  onCheckedChange={setTranslation}
                />
              </label>
            </div>
            <div className="transcript-toolbar">
              <LiveStatusRegion as="span">
                <span
                  aria-hidden="true"
                  className={
                    recording || c.demo ? "status-dot active" : "status-dot"
                  }
                />
                {c.demo
                  ? "演示模式"
                  : c.capturePaused && recording
                    ? "音频采集已暂停 · 等待恢复"
                    : c.status === "live" && c.fallbackActive
                      ? "自动降级 · 分段转写（后台恢复中）"
                      : {
                        idle: "等待开始",
                        connecting: "连接麦克风与 Gemini…",
                        live: "正在听讲",
                        reconnecting: "正在重连 · 暂存音频",
                        stopping: "正在收尾…",
                      }[c.status]}
              </LiveStatusRegion>
              {!follow && (c.segments.length > 0 || Boolean(c.interim)) && (
                <span className="follow-paused-label">已暂停自动跟随</span>
              )}
            </div>
            <div className="transcript-body">
              <div
                className="transcript-scroll"
                ref={scroll}
                onScroll={handleTranscriptScroll}
                tabIndex={0}
                aria-label="课堂转写"
              >
                <div
                  role="log"
                  aria-label="课堂转写"
                  aria-live="polite"
                  aria-relevant="additions"
                >
                  {c.segments.length ? (
                    <TranscriptList
                      segments={c.segments}
                      showTranslation={translation}
                      onRetryTranslation={c.retryTranslation}
                      scrollContainerRef={scroll}
                      onContentResize={handleTranscriptContentResize}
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
            {(c.unsaved > 0 ||
              c.quarantined.length > 0 ||
              c.hasTranslationErrors ||
              c.translationPending > 0) && (
              <div className="sync-bar" role="status">
                {(c.unsaved > 0 ||
                  c.quarantined.length > 0 ||
                  c.hasTranslationErrors) && (
                  <button onClick={() => void c.flush()}>
                    {c.unsaved > 0
                      ? `${c.unsaved} 段待保存${c.syncPaused ? " · 保存暂停" : ""}`
                      : c.quarantined.length > 0
                        ? `${c.quarantined.length} 段已隔离`
                        : "部分译文待重试"}{" "}
                    · 重试同步
                  </button>
                )}
                {c.quarantined.length > 0 && (
                  <button onClick={c.exportClassroom}>导出备份</button>
                )}
                {c.translationPending > 0 && (
                  <span>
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
            )}
            {c.quarantined.length > 0 && (
              <div className="dead-letter-panel" role="region" aria-label="隔离的转写分段">
                <div className="dead-letter-header">
                  <strong>
                    {c.quarantined.length} 段转写未能同步（已本地隔离，其余内容继续同步）
                  </strong>
                  <button
                    type="button"
                    className="outline-btn"
                    onClick={c.exportClassroom}
                  >
                    <Download size={13} aria-hidden="true" />
                    导出备份
                  </button>
                </div>
                <ul className="dead-letter-list">
                  {c.quarantined.map((item) => (
                    <li key={item.key} className="dead-letter-item">
                      <div className="dead-letter-copy">
                        <span className="timestamp" lang="en">
                          {formatTime(item.segment.offset_ms)}
                        </span>
                        <span className="dead-letter-reason">{item.reason}</span>
                        <p className="dead-letter-preview" lang="en">
                          {item.segment.english.slice(0, 140)}
                          {item.segment.english.length > 140 ? "…" : ""}
                        </p>
                      </div>
                      <div className="dead-letter-actions">
                        <button
                          type="button"
                          className="outline-btn"
                          onClick={() => void c.retryQuarantinedSegment(item.segment.id)}
                        >
                          重试同步
                        </button>
                        <button
                          type="button"
                          className="outline-btn"
                          onClick={() => void c.dismissQuarantinedSegment(item.segment.id)}
                        >
                          移除
                        </button>
                      </div>
                    </li>
                  ))}
                </ul>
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
                <span>{c.captureAlert.message}</span>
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
              <span className="ai-label">Agent + MCP</span>
            </div>
            <Tabs
              value={activeTab}
              onValueChange={setActiveTab}
              className="assistant-tabs"
            >
              <TabsList className="study-tablist">
                <TabsTrigger value="summary">课堂总结</TabsTrigger>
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
                  <div
                    className="analysis-list"
                    role="region"
                    aria-label="课堂总结列表"
                    tabIndex={0}
                  >
                    {c.analyses.map((a) => (
                      <article className="analysis-card" key={a.id}>
                        <div className="analysis-meta">
                          <Sparkles size={13} aria-hidden="true" />
                          AI 助手 ·{" "}
                          {new Date(a.created_at).toLocaleDateString("zh-CN")}
                        </div>
                        <h3>{a.title}</h3>
                        <div className="summary-text">{a.content}</div>
                      </article>
                    ))}
                    <button
                      className="outline-btn"
                      onClick={() => openMcp(true)}
                    >
                      继续深入分析
                      <ArrowUpRight size={14} aria-hidden="true" />
                    </button>
                  </div>
                ) : (
                  <div className="summary-content">
                    <div className="summary-icon">
                      <Sparkles size={26} aria-hidden="true" />
                    </div>
                    <h3>从听懂，到掌握</h3>
                    <p>
                      让 AI 助手帮你梳理课堂脉络，
                      <br />
                      解释难点，建立知识之间的联系。
                    </p>
                    {[
                      ["提炼核心知识", "重点概念、论点与课堂结论"],
                      ["深入理解难点", "用清晰的解释和例子辅助理解"],
                      ["形成复习笔记", "分析结果直接回到课堂空间"],
                    ].map(([a, b]) => (
                      <div className="capability" key={a}>
                        <Check size={16} aria-hidden="true" />
                        <div>
                          <strong>{a}</strong>
                          <span>{b}</span>
                        </div>
                      </div>
                    ))}
                    <button className="dark-btn" onClick={() => openMcp(true)}>
                      <Plug size={16} aria-hidden="true" />
                      通过 Agent 总结
                      <ArrowUpRight size={15} aria-hidden="true" />
                    </button>
                    <small>Gemini 转写 · 所选模型翻译 · Agent 总结</small>
                  </div>
                )}
              </TabsContent>
              <TabsContent value="notes">
                {c.current && !c.demo ? (
                  <NotesEditor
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
                    onExport={c.exportClassroom}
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
                      onClick={() => setNewOpen(true)}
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
        </div>
      </AppShell>
      <Dialog
        open={settingsOpen}
        onOpenChange={(open) => {
          setSettingsOpen(open);
          if (!open) setStartPrompt(null);
        }}
      >
        <DialogContent className="settings-dialog">
          {settingsOpen && (
            <ConnectionSettings
              settings={c.settings}
              configured={configured}
              missingKeys={startPrompt}
              onClear={c.clearSettings}
              devices={c.devices}
              locked={recording}
              translationLocked={recording || c.translationPending > 0}
              onApply={(settings, shouldStart) => {
                c.setSettings(settings);
                setSettingsOpen(false);
                setStartPrompt(null);
                if (shouldStart) void c.start();
              }}
            />
          )}
        </DialogContent>
      </Dialog>
      <Dialog open={mcpOpen} onOpenChange={openMcp}>
        <DialogContent className="mcp-dialog">
          <DialogTitle>连接本地课堂与总结助手</DialogTitle>
          <DialogDescription>
            支持本地 MCP 的桌面助手可以读取课堂和笔记，将总结分析保存回来。
            它不参与转写或翻译。
          </DialogDescription>
          <ol className="mcp-steps">
            <li>
              选择你使用的客户端，将下方 LectureFlow 配置合并进去，保留其他服务。
              配置已填写这台电脑的程序位置。
            </li>
            <li>启用 LectureFlow，发送下方的总结请求。</li>
            <li>完成后回到此处；“课堂总结”会自动同步。</li>
          </ol>
          <label className="field">
            Agent 客户端
            <select aria-label="Agent 客户端" value={mcpClient} onChange={event => { resetMcpConfig(); setMcpClient(event.target.value); }}>
              <option value="generic">通用 MCP / Agent SDK</option>
              <option value="codex">Codex</option>
              <option value="claude-desktop">Claude Desktop</option>
              <option value="claude-code">Claude Code</option>
              <option value="cursor">Cursor</option>
              <option value="vscode">VS Code / Copilot</option>
            </select>
          </label>
          <label className="mcp-access-option">
            <input type="checkbox" checked={mcpReadOnly} onChange={event => { resetMcpConfig(); setMcpReadOnly(event.target.checked); }} />
            只读接入（可总结，不能保存分析）
          </label>
          {mcpPlacement && <p className="settings-help">{mcpPlacement}</p>}
          {mcpConfig ? (
            <details open>
              <summary>查看本地 MCP 配置</summary>
              <pre className="mcp-code">{mcpConfig}</pre>
              <button
                className="outline-btn"
                onClick={() => void copy(mcpConfig, "config")}
              >
                <Copy size={14} aria-hidden="true" />
                {copiedTarget === "config" ? "已复制 MCP 配置" : "复制 MCP 配置"}
              </button>
            </details>
          ) : (
            <p className="settings-help">{mcpLoading ? "正在生成当前电脑的配置…" : "请通过 start.cmd 或 bash start.sh 启动，以获取本地 MCP 配置。"}</p>
          )}
          <div className="mcp-code">{displayedPrompt}</div>
          <button
            className="dark-btn"
            disabled={!!c.unsaved || c.demo}
            onClick={() => void copy(displayedPrompt, "prompt")}
          >
            <Copy size={14} aria-hidden="true" />
            {copiedTarget === "prompt" ? "已复制总结请求" : "复制总结请求"}
          </button>
          <LiveStatusRegion as="div" className="sr-only">
            {copyAnnouncement}
          </LiveStatusRegion>
          {c.demo && (
            <p className="settings-help">
              示例未保存，无法由 MCP 读取。请先创建真实课堂。
            </p>
          )}
          <details>
            <summary>查看 MCP 地址与工具</summary>
            <code className="endpoint">{endpoint}</code>
            <p className="settings-help">
              list_classrooms · read_classroom · read_notes
              {!mcpReadOnly && " · save_classroom_analysis"}
              <br />
              本地桌面客户端使用 stdio 入口。ChatGPT 网页版无法直接执行本机脚本；
              使用网页版时可导出课堂分析，远程 MCP 需另行配置。
            </p>
          </details>
        </DialogContent>
      </Dialog>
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
