"use client";

import { useEffect, useRef, useState } from "react";
import { Check, ChevronRight, Copy } from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import { LiveStatusRegion } from "@/components/live-status-region";
import { buildWorkspaceSummaryPrompt } from "@/lib/mcp-prompt";

export type McpSummaryDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  classroom?: { id: string; title: string } | null;
  demo?: boolean;
  unsaved?: number;
  onError?: (message: string) => void;
};

const ASSISTANT_OPTIONS = [
  { id: "claude", label: "Claude", defaultClient: "claude-desktop" },
  { id: "chatgpt", label: "ChatGPT", defaultClient: "generic" },
  { id: "cursor", label: "Cursor", defaultClient: "cursor" },
  { id: "other", label: "其他助手", defaultClient: "generic" },
] as const;

type AssistantChoice = (typeof ASSISTANT_OPTIONS)[number]["id"];

const SUMMARY_PREVIEW_ITEMS = [
  "核心概念与论证脉络",
  "难点中文解析与示例",
  "带 [MM:SS] 时间戳的复习要点与复习问题",
];

export function McpSummaryDialog({
  open,
  onOpenChange,
  classroom,
  demo = false,
  unsaved = 0,
  onError,
}: McpSummaryDialogProps) {
  const [assistantChoice, setAssistantChoice] =
    useState<AssistantChoice>("claude");
  const [mcpClient, setMcpClient] = useState("claude-desktop");
  const [mcpReadOnly, setMcpReadOnly] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [mcpConfig, setMcpConfig] = useState("");
  const [mcpPlacement, setMcpPlacement] = useState("");
  const [loadedKey, setLoadedKey] = useState("");
  const [endpoint, setEndpoint] = useState("/mcp");
  const [copiedTarget, setCopiedTarget] = useState<"config" | "prompt" | null>(
    null,
  );
  const [copyAnnouncement, setCopyAnnouncement] = useState("");
  const copyTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pillRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const requestKey = `${mcpClient}:${mcpReadOnly ? "1" : "0"}`;
  const mcpLoading = open && advancedOpen && loadedKey !== requestKey;

  useEffect(() => {
    return () => {
      if (copyTimer.current) {
        clearTimeout(copyTimer.current);
        copyTimer.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (!open || !advancedOpen) return;
    const controller = new AbortController();
    void fetch(
      `/api/local/mcp-config?client=${encodeURIComponent(mcpClient)}&readOnly=${mcpReadOnly ? "1" : "0"}`,
      { signal: controller.signal },
    )
      .then(async (response) =>
        response.ok
          ? ((await response.json()) as {
              content?: string;
              placement?: string;
            })
          : null,
      )
      .then((data) => {
        if (!controller.signal.aborted) {
          setMcpConfig(data?.content || "");
          setMcpPlacement(data?.placement || "");
          setEndpoint(window.location.origin + "/mcp");
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setMcpConfig("");
          setMcpPlacement("");
          setEndpoint(window.location.origin + "/mcp");
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setLoadedKey(requestKey);
        }
      });
    return () => controller.abort();
  }, [open, advancedOpen, mcpClient, mcpReadOnly, requestKey]);

  const displayedPrompt = buildWorkspaceSummaryPrompt(classroom, mcpReadOnly);
  const isSyncing = !demo && unsaved > 0;
  const copyDisabled = demo || unsaved > 0;

  function handleOpenChange(nextOpen: boolean) {
    if (!nextOpen) {
      if (copyTimer.current) {
        clearTimeout(copyTimer.current);
        copyTimer.current = null;
      }
      setCopiedTarget(null);
      setCopyAnnouncement("");
      setAdvancedOpen(false);
    }
    onOpenChange(nextOpen);
  }

  function selectAssistant(option: (typeof ASSISTANT_OPTIONS)[number]) {
    setAssistantChoice(option.id);
    if (option.defaultClient !== mcpClient) {
      setMcpConfig("");
      setMcpPlacement("");
      setMcpClient(option.defaultClient);
    }
  }

  function handleClientChange(nextClient: string) {
    setMcpConfig("");
    setMcpPlacement("");
    setMcpClient(nextClient);
    if (nextClient === "claude-desktop" || nextClient === "claude-code") {
      setAssistantChoice("claude");
    } else if (nextClient === "cursor") {
      setAssistantChoice("cursor");
    } else if (assistantChoice !== "chatgpt") {
      setAssistantChoice("other");
    }
  }

  function handleAssistantKeyDown(
    event: React.KeyboardEvent<HTMLButtonElement>,
    index: number,
  ) {
    let nextIndex: number | null = null;
    if (event.key === "ArrowRight" || event.key === "ArrowDown") {
      nextIndex = (index + 1) % ASSISTANT_OPTIONS.length;
    } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
      nextIndex =
        (index - 1 + ASSISTANT_OPTIONS.length) % ASSISTANT_OPTIONS.length;
    }
    if (nextIndex === null) return;
    event.preventDefault();
    selectAssistant(ASSISTANT_OPTIONS[nextIndex]);
    pillRefs.current[nextIndex]?.focus();
  }

  async function copy(text: string, target: "config" | "prompt") {
    try {
      await navigator.clipboard.writeText(text);
      if (copyTimer.current) clearTimeout(copyTimer.current);
      setCopiedTarget(target);
      setCopyAnnouncement(
        target === "config" ? "已复制 MCP 配置" : "已复制课堂总结指令",
      );
      copyTimer.current = setTimeout(() => {
        setCopiedTarget(null);
        setCopyAnnouncement("");
        copyTimer.current = null;
      }, 2000);
    } catch {
      onError?.("复制未成功，请手动选择并复制文字。");
    }
  }

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className="mcp-dialog">
        <div className="mcp-dialog-header">
          <DialogTitle className="mcp-dialog-title">AI 课堂总结</DialogTitle>
          <DialogDescription className="mcp-dialog-desc">
            把本堂课的英文转写和你的笔记整理成结构化中文复习总结，不修改原文。
          </DialogDescription>
        </div>

        <div className="mcp-dialog-body">
          <section className="mcp-step-section">
            <h3 className="mcp-step-heading">步骤 1：连接 AI 助手</h3>
            <div
              className="mcp-assistant-grid"
              role="radiogroup"
              aria-label="选择常用 AI 助手"
            >
              {ASSISTANT_OPTIONS.map((option, index) => {
                const selected = assistantChoice === option.id;
                return (
                  <button
                    key={option.id}
                    ref={(el) => {
                      pillRefs.current[index] = el;
                    }}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    tabIndex={selected ? 0 : -1}
                    className={
                      "mcp-assistant-pill" + (selected ? " is-selected" : "")
                    }
                    onClick={() => selectAssistant(option)}
                    onKeyDown={(event) => handleAssistantKeyDown(event, index)}
                  >
                    {option.label}
                  </button>
                );
              })}
            </div>
            <p className="mcp-step-hint">
              首次使用可展开下方高级配置完成一次连接。
            </p>
          </section>

          <section className="mcp-step-section">
            <h3 className="mcp-step-heading">步骤 2：复制总结指令并发送</h3>
            <div className="mcp-preview-card">
              <div className="mcp-preview-label">将为本堂课生成：</div>
              <ul className="mcp-preview-list">
                {SUMMARY_PREVIEW_ITEMS.map((item) => (
                  <li key={item} className="mcp-preview-item">
                    <span className="mcp-preview-check" aria-hidden="true">
                      <Check size={11} strokeWidth={3} />
                    </span>
                    <span>{item}</span>
                  </li>
                ))}
              </ul>
            </div>
          </section>

          <section className="mcp-cta-section">
            {demo ? (
              <p id="summary-sync-status" className="mcp-sync-status is-demo">
                <span className="mcp-status-dot is-demo" aria-hidden="true" />
                <span>
                  当前为示例课堂，暂未保存。请先创建真实课堂后再生成总结。
                </span>
              </p>
            ) : (
              <LiveStatusRegion
                as="div"
                className={
                  "mcp-sync-status" + (isSyncing ? " is-syncing" : " is-ready")
                }
              >
                <span
                  className={
                    "mcp-status-dot" + (isSyncing ? " is-syncing" : " is-ready")
                  }
                  aria-hidden="true"
                />
                <span id="summary-sync-status">
                  {isSyncing
                    ? `还有 ${unsaved} 条课堂记录正在同步，完成后将自动启用复制按钮。`
                    : "课堂记录已全部同步，可直接复制。"}
                </span>
              </LiveStatusRegion>
            )}
            <button
              type="button"
              className="dark-btn mcp-copy-btn"
              disabled={copyDisabled}
              aria-describedby="summary-sync-status"
              onClick={() => void copy(displayedPrompt, "prompt")}
            >
              {copiedTarget === "prompt" ? (
                <Check size={15} aria-hidden="true" />
              ) : (
                <Copy size={15} aria-hidden="true" />
              )}
              {copiedTarget === "prompt"
                ? "已复制课堂总结指令"
                : isSyncing
                  ? `等待同步（剩余 ${unsaved} 条）`
                  : "复制课堂总结指令"}
            </button>
          </section>
        </div>

        <LiveStatusRegion as="div" className="sr-only">
          {copyAnnouncement}
        </LiveStatusRegion>

        <Collapsible
          open={advancedOpen}
          onOpenChange={setAdvancedOpen}
          className="mcp-advanced-disclosure"
        >
          <CollapsibleTrigger asChild>
            <button type="button" className="mcp-advanced-trigger">
              <span>高级：开发者 MCP 配置</span>
              <ChevronRight
                size={15}
                className={
                  "mcp-advanced-chevron" + (advancedOpen ? " open" : "")
                }
                aria-hidden="true"
              />
            </button>
          </CollapsibleTrigger>
          <CollapsibleContent className="mcp-advanced-content">
            <p className="settings-help">
              选择你使用的客户端，将下方 LectureFlow
              配置合并进去并保留其他服务。配置已填写这台电脑的程序位置。
            </p>
            <label className="field">
              Agent 客户端
              <select
                aria-label="Agent 客户端"
                value={mcpClient}
                onChange={(event) => handleClientChange(event.target.value)}
              >
                <option value="generic">通用 MCP / Agent SDK</option>
                <option value="codex">Codex</option>
                <option value="claude-desktop">Claude Desktop</option>
                <option value="claude-code">Claude Code</option>
                <option value="cursor">Cursor</option>
                <option value="vscode">VS Code / Copilot</option>
              </select>
            </label>
            <label className="mcp-access-option">
              <input
                type="checkbox"
                checked={mcpReadOnly}
                onChange={(event) => {
                  setMcpConfig("");
                  setMcpPlacement("");
                  setMcpReadOnly(event.target.checked);
                }}
              />
              只读接入（可总结，不能保存分析）
            </label>
            {mcpPlacement && <p className="settings-help">{mcpPlacement}</p>}
            {mcpConfig ? (
              <div className="mcp-config-block">
                <pre className="mcp-code">{mcpConfig}</pre>
                <button
                  type="button"
                  className="outline-btn"
                  onClick={() => void copy(mcpConfig, "config")}
                >
                  <Copy size={14} aria-hidden="true" />
                  {copiedTarget === "config"
                    ? "已复制 MCP 配置"
                    : "复制 MCP 配置"}
                </button>
              </div>
            ) : (
              <p className="settings-help">
                {mcpLoading
                  ? "正在生成当前电脑的配置…"
                  : "请通过 start.cmd 或 bash start.sh 启动，以获取本地 MCP 配置。"}
              </p>
            )}
            <div className="mcp-endpoint-block">
              <div className="mcp-endpoint-title">MCP 地址与工具</div>
              <code className="endpoint">{endpoint}</code>
              <p className="settings-help">
                list_classrooms · read_classroom · read_notes
                {!mcpReadOnly && " · save_classroom_analysis"}
                <br />
                本地桌面客户端使用 stdio 入口。ChatGPT
                网页版无法直接执行本机脚本；使用网页版时可导出课堂分析，远程 MCP
                需另行配置。
              </p>
            </div>
          </CollapsibleContent>
        </Collapsible>
      </DialogContent>
    </Dialog>
  );
}
