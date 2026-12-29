"use client";

import {
  memo,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
} from "react";
import {
  AlertCircle,
  Loader2,
  MessageSquare,
  RefreshCw,
  Send,
  Settings2,
  Square,
  Trash2,
} from "lucide-react";
import type { ChatMessage } from "@/lib/classroom-types";
import type { RecoveryError } from "@/lib/classroom-client";
import { collectSummaryMarkdownTimestampOffsets } from "@/lib/summary-markdown";
import type { ChatSendOutcome } from "@/hooks/use-classroom-chat";
import { NOTES_SYNC_BLOCKED_CODE } from "@/hooks/use-classroom-summary";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { buttonVariants } from "@/components/ui/button";
import { SummaryMarkdown } from "./summary-markdown";

export const LECTURE_CHAT_STARTER_PROMPTS = [
  "总结这堂课最核心的 3 个概念，并标注时间戳。",
  "老师刚才提到的关键例子、公式或结论是什么？",
  "结合我的笔记，有哪些容易混淆的考点需要重点复习？",
];

export const LECTURE_CHAT_DISCLOSURE =
  "AI 问答会将本堂课转写、最新总结与笔记发送至当前已配置的翻译 / LLM 服务商，并自动附带可点击的时间戳引用。";

export interface LectureChatPanelProps {
  classroomId?: string | null;
  layout?: "sidebar" | "record";
  visible?: boolean;
  messages: ChatMessage[];
  loadingHistory: boolean;
  historyError?: RecoveryError | null;
  sending: boolean;
  clearing: boolean;
  pendingQuestion: string | null;
  streamingContent: string;
  thinking: boolean;
  disabled: boolean;
  disabledReason?: string | null;
  error: RecoveryError | null;
  missingKeyPrompt: boolean;
  activeTimestampMs?: number | null;
  onSend: (
    question: string,
  ) => Promise<ChatSendOutcome | boolean> | ChatSendOutcome | boolean | void;
  onStop: () => void;
  onClear: () => Promise<unknown> | void;
  onRetryHistory?: () => Promise<unknown> | void;
  onTimestampClick?: (offsetMs: number) => void;
  onOpenSettings: () => void;
  onOpenNotes?: () => void;
}

interface LectureChatMessageItemProps {
  message: ChatMessage;
  onTimestampClick?: (offsetMs: number) => void;
  activeTimestampMs: number | null;
}

const LectureChatMessageItem = memo(function LectureChatMessageItem({
  message,
  onTimestampClick,
  activeTimestampMs,
}: LectureChatMessageItemProps) {
  return (
    <article
      className={
        message.role === "user"
          ? "lecture-chat-bubble is-user"
          : "lecture-chat-bubble is-assistant"
      }
    >
      <div className="lecture-chat-bubble-role">
        {message.role === "user" ? "我" : "AI 助手"}
      </div>
      {message.role === "user" ? (
        <p className="lecture-chat-user-text">{message.content}</p>
      ) : (
        <SummaryMarkdown
          content={message.content}
          className="lecture-chat-markdown"
          onTimestampClick={onTimestampClick}
          activeTimestampMs={activeTimestampMs}
        />
      )}
    </article>
  );
});

export const LectureChatPanel = memo(function LectureChatPanel({
  classroomId = null,
  layout = "sidebar",
  visible = true,
  messages,
  loadingHistory,
  historyError = null,
  sending,
  clearing,
  pendingQuestion,
  streamingContent,
  thinking,
  disabled,
  disabledReason,
  error,
  missingKeyPrompt,
  activeTimestampMs = null,
  onSend,
  onStop,
  onClear,
  onRetryHistory,
  onTimestampClick,
  onOpenSettings,
  onOpenNotes,
}: LectureChatPanelProps) {
  const normalizedClassroomId = classroomId ?? null;
  const [draftState, setDraftState] = useState<{
    classroomId: string | null;
    value: string;
  }>(() => ({ classroomId: normalizedClassroomId, value: "" }));
  const [clearConfirmState, setClearConfirmState] = useState<{
    classroomId: string | null;
    open: boolean;
  }>(() => ({ classroomId: normalizedClassroomId, open: false }));
  const [confirmingClearClassroomId, setConfirmingClearClassroomId] = useState<
    string | null
  >(null);
  const activeClassroomIdRef = useRef<string | null>(normalizedClassroomId);
  const confirmingClearRef = useRef(false);
  const listRef = useRef<HTMLDivElement>(null);
  const pendingScrollToBottomRef = useRef(false);
  const visibleRef = useRef(visible);

  useEffect(() => {
    activeClassroomIdRef.current = normalizedClassroomId;
    confirmingClearRef.current = false;
  }, [normalizedClassroomId]);

  const draft =
    draftState.classroomId === normalizedClassroomId ? draftState.value : "";
  const clearConfirmOpen =
    clearConfirmState.classroomId === normalizedClassroomId &&
    clearConfirmState.open;
  const confirmingClear =
    confirmingClearClassroomId === normalizedClassroomId;
  const isClearInFlight = clearing || confirmingClear;

  useEffect(() => {
    visibleRef.current = visible;
    if (!visible || !pendingScrollToBottomRef.current) return;
    const el = listRef.current;
    if (!el || el.scrollHeight === 0) return;
    pendingScrollToBottomRef.current = false;
    el.scrollTop = el.scrollHeight;
  }, [visible]);

  useEffect(() => {
    const el = listRef.current;
    if (!el) return;
    if (!visibleRef.current || el.scrollHeight === 0) {
      pendingScrollToBottomRef.current = true;
      return;
    }
    pendingScrollToBottomRef.current = false;
    el.scrollTop = el.scrollHeight;
  }, [messages.length, pendingQuestion, streamingContent, thinking]);

  async function submitQuestion(text: string) {
    const trimmed = text.trim();
    if (!trimmed || disabled || sending || clearing) return;
    const targetClassroomId = activeClassroomIdRef.current;
    setDraftState({ classroomId: targetClassroomId, value: "" });
    const outcome = await onSend(trimmed);
    const shouldRestore = outcome === "failed" || outcome === false;
    if (shouldRestore && activeClassroomIdRef.current === targetClassroomId) {
      setDraftState((prev) => {
        const currentValue =
          prev.classroomId === targetClassroomId ? prev.value : "";
        return {
          classroomId: targetClassroomId,
          value: currentValue || trimmed,
        };
      });
    }
  }

  function handleSubmit(e: FormEvent) {
    e.preventDefault();
    void submitQuestion(draft);
  }

  function handleKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void submitQuestion(draft);
    }
  }

  async function handleConfirmClear() {
    if (sending || clearing || confirmingClearRef.current) return;
    const targetClassroomId = activeClassroomIdRef.current;
    confirmingClearRef.current = true;
    setConfirmingClearClassroomId(targetClassroomId);
    try {
      await onClear();
    } finally {
      if (activeClassroomIdRef.current === targetClassroomId) {
        confirmingClearRef.current = false;
      }
      setConfirmingClearClassroomId((prev) =>
        prev === targetClassroomId ? null : prev,
      );
      setClearConfirmState((prev) =>
        prev.classroomId === targetClassroomId
          ? { classroomId: targetClassroomId, open: false }
          : prev,
      );
    }
  }

  const hasHistory = messages.length > 0;
  const showHistoryError =
    !loadingHistory && !hasHistory && !pendingQuestion && Boolean(historyError);
  const showEmptyState =
    !loadingHistory && !hasHistory && !pendingQuestion && !historyError;
  const messageTimestampOffsets = useMemo(() => {
    const map = new Map<string, Set<number>>();
    for (const msg of messages) {
      if (msg.role === "assistant") {
        map.set(msg.id, collectSummaryMarkdownTimestampOffsets(msg.content));
      }
    }
    return map;
  }, [messages]);
  const streamingTimestampOffsets = useMemo(
    () =>
      sending && streamingContent
        ? collectSummaryMarkdownTimestampOffsets(streamingContent)
        : null,
    [sending, streamingContent],
  );
  const streamingActiveTimestampMs =
    activeTimestampMs !== null &&
    streamingTimestampOffsets?.has(activeTimestampMs)
      ? activeTimestampMs
      : null;

  return (
    <div
      className={
        layout === "record"
          ? "lecture-chat-panel is-record"
          : "lecture-chat-panel is-sidebar"
      }
    >
      <div className="lecture-chat-toolbar">
        <span className="lecture-chat-disclosure">{LECTURE_CHAT_DISCLOSURE}</span>
        {hasHistory && (
          <AlertDialog
            open={clearConfirmOpen}
            onOpenChange={(nextOpen) => {
              if (!nextOpen && isClearInFlight) return;
              setClearConfirmState({
                classroomId: normalizedClassroomId,
                open: nextOpen,
              });
            }}
          >
            <AlertDialogTrigger asChild>
              <button
                type="button"
                className="outline-btn lecture-chat-clear-btn"
                disabled={sending || isClearInFlight}
                title="清空本堂课的 AI 对话记录"
              >
                <Trash2 size={13} aria-hidden="true" />
                {isClearInFlight ? "清空中…" : "清空对话"}
              </button>
            </AlertDialogTrigger>
            <AlertDialogContent>
              <AlertDialogHeader>
                <AlertDialogTitle>确认清空本堂课的 AI 对话？</AlertDialogTitle>
                <AlertDialogDescription>
                  清空后将永久删除本堂课已保存的 {messages.length} 条 AI
                  问答记录，且无法恢复。课堂转写、总结与个人笔记不会受影响。
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel disabled={isClearInFlight}>
                  取消
                </AlertDialogCancel>
                <AlertDialogAction
                  className={buttonVariants({ variant: "destructive" })}
                  disabled={sending || isClearInFlight}
                  onClick={(e) => {
                    e.preventDefault();
                    void handleConfirmClear();
                  }}
                >
                  {isClearInFlight ? "清空中…" : "确认清空"}
                </AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
        )}
      </div>

      <div
        ref={listRef}
        className="lecture-chat-messages"
        role="log"
        aria-label="课堂 AI 问答记录"
        aria-live="polite"
      >
        {loadingHistory ? (
          <div className="lecture-chat-loading" role="status">
            <Loader2 size={15} className="summary-spinner" aria-hidden="true" />
            <span>正在加载历史对话…</span>
          </div>
        ) : showHistoryError && historyError ? (
          <div className="lecture-chat-history-error" role="alert">
            <div className="lecture-chat-history-error-icon">
              <AlertCircle size={20} aria-hidden="true" />
            </div>
            <h3>历史对话加载失败</h3>
            <p>{historyError.message}</p>
            {onRetryHistory && (
              <button
                type="button"
                className="outline-btn lecture-chat-retry-btn"
                disabled={loadingHistory || sending || isClearInFlight}
                onClick={() => void onRetryHistory()}
              >
                <RefreshCw size={13} aria-hidden="true" />
                重新加载历史对话
              </button>
            )}
          </div>
        ) : showEmptyState ? (
          <div className="lecture-chat-empty">
            <div className="lecture-chat-empty-icon">
              <MessageSquare size={22} aria-hidden="true" />
            </div>
            <h3>围绕本堂课随时追问</h3>
            <p>
              结合双语转写、课堂总结与你的笔记回答问题，点击回答中的
              <code>[MM:SS]</code> 即可跳回原句。
            </p>
            <div className="lecture-chat-starters">
              {LECTURE_CHAT_STARTER_PROMPTS.map((prompt) => (
                <button
                  key={prompt}
                  type="button"
                  className="lecture-chat-starter-btn"
                  disabled={disabled || sending || clearing}
                  onClick={() => void submitQuestion(prompt)}
                >
                  {prompt}
                </button>
              ))}
            </div>
          </div>
        ) : (
          <>
            {messages.map((msg) => {
              const messageActiveTimestampMs =
                msg.role === "assistant" &&
                activeTimestampMs !== null &&
                messageTimestampOffsets.get(msg.id)?.has(activeTimestampMs)
                  ? activeTimestampMs
                  : null;
              return (
                <LectureChatMessageItem
                  key={msg.id}
                  message={msg}
                  onTimestampClick={onTimestampClick}
                  activeTimestampMs={messageActiveTimestampMs}
                />
              );
            })}

            {pendingQuestion && (
              <article className="lecture-chat-bubble is-user is-pending">
                <div className="lecture-chat-bubble-role">我</div>
                <p className="lecture-chat-user-text">{pendingQuestion}</p>
              </article>
            )}

            {sending && (
              <article className="lecture-chat-bubble is-assistant is-streaming">
                <div className="lecture-chat-bubble-role">
                  <span>AI 助手</span>
                  <span className="lecture-chat-stream-status">
                    <Loader2
                      size={12}
                      className="summary-spinner"
                      aria-hidden="true"
                    />
                    {thinking
                      ? "思考中…"
                      : streamingContent
                        ? "生成中…"
                        : "连接中…"}
                  </span>
                </div>
                {streamingContent ? (
                  <SummaryMarkdown
                    content={streamingContent}
                    className="lecture-chat-markdown"
                    onTimestampClick={onTimestampClick}
                    activeTimestampMs={streamingActiveTimestampMs}
                  />
                ) : (
                  <p className="lecture-chat-stream-placeholder">
                    {thinking
                      ? "正在结合课堂转写与笔记进行推理…"
                      : "正在检索课堂内容并组织回答…"}
                  </p>
                )}
              </article>
            )}
          </>
        )}
      </div>

      {disabled && disabledReason && !sending && (
        <p className="summary-helper-text" role="status">
          {disabledReason}
        </p>
      )}

      {missingKeyPrompt && !sending && (
        <div className="summary-inline-alert" role="alert">
          <div className="summary-inline-alert-body">
            <AlertCircle size={15} aria-hidden="true" />
            <span>
              尚未配置翻译 / LLM API Key。请先在连接设置中填写 DeepSeek 或
              OpenAI 兼容接口密钥，保存后即可使用课堂 AI 问答。
            </span>
          </div>
          <button
            type="button"
            className="outline-btn summary-settings-btn"
            onClick={onOpenSettings}
          >
            <Settings2 size={14} aria-hidden="true" />
            打开连接设置
          </button>
        </div>
      )}

      {error && !sending && (
        <div className="summary-inline-alert is-error" role="alert">
          <div className="summary-inline-alert-body">
            <AlertCircle size={15} aria-hidden="true" />
            <span>{error.message}</span>
          </div>
          {onOpenNotes && error.code === NOTES_SYNC_BLOCKED_CODE && (
            <button
              type="button"
              className="outline-btn summary-settings-btn"
              onClick={onOpenNotes}
            >
              前往我的笔记
            </button>
          )}
        </div>
      )}

      <form className="lecture-chat-composer" onSubmit={handleSubmit}>
        <textarea
          value={draft}
          onChange={(e) =>
            setDraftState({
              classroomId: normalizedClassroomId,
              value: e.target.value,
            })
          }
          onKeyDown={handleKeyDown}
          rows={2}
          maxLength={4000}
          disabled={disabled || sending || clearing}
          placeholder={
            disabled
              ? "有已保存的转写内容后即可提问…"
              : "针对本堂课提问（Enter 发送，Shift+Enter 换行）"
          }
          aria-label="向课堂 AI 助手提问"
        />
        <div className="lecture-chat-composer-actions">
          {sending ? (
            <button
              type="button"
              className="primary-btn stop-btn lecture-chat-send-btn"
              onClick={onStop}
            >
              <Square size={13} aria-hidden="true" />
              停止生成
            </button>
          ) : (
            <button
              type="submit"
              className="primary-btn lecture-chat-send-btn"
              disabled={disabled || clearing || !draft.trim()}
            >
              <Send size={13} aria-hidden="true" />
              发送
            </button>
          )}
        </div>
      </form>
    </div>
  );
});
