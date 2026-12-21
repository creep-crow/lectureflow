"use client";

import { useEffect, useRef, useState } from "react";
import { Copy } from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";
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

export function McpSummaryDialog({
  open,
  onOpenChange,
  classroom,
  demo = false,
  unsaved = 0,
  onError,
}: McpSummaryDialogProps) {
  const [mcpClient, setMcpClient] = useState("generic");
  const [mcpReadOnly, setMcpReadOnly] = useState(false);
  const [mcpConfig, setMcpConfig] = useState("");
  const [mcpPlacement, setMcpPlacement] = useState("");
  const [loadedKey, setLoadedKey] = useState("");
  const [endpoint, setEndpoint] = useState("/mcp");
  const [copiedTarget, setCopiedTarget] = useState<"config" | "prompt" | null>(
    null,
  );
  const [copyAnnouncement, setCopyAnnouncement] = useState("");
  const copyTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const requestKey = `${mcpClient}:${mcpReadOnly ? "1" : "0"}`;
  const mcpLoading = open && loadedKey !== requestKey;

  useEffect(() => {
    return () => {
      if (copyTimer.current) {
        clearTimeout(copyTimer.current);
        copyTimer.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (!open) return;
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
  }, [open, mcpClient, mcpReadOnly, requestKey]);

  const displayedPrompt = buildWorkspaceSummaryPrompt(classroom, mcpReadOnly);

  function handleOpenChange(nextOpen: boolean) {
    if (!nextOpen) {
      if (copyTimer.current) {
        clearTimeout(copyTimer.current);
        copyTimer.current = null;
      }
      setCopiedTarget(null);
      setCopyAnnouncement("");
    }
    onOpenChange(nextOpen);
  }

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
      onError?.("复制未成功，请手动选择并复制文字。");
    }
  }

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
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
          <select
            aria-label="Agent 客户端"
            value={mcpClient}
            onChange={(event) => {
              setMcpConfig("");
              setMcpPlacement("");
              setMcpClient(event.target.value);
            }}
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
          <details open>
            <summary>查看本地 MCP 配置</summary>
            <pre className="mcp-code">{mcpConfig}</pre>
            <button
              type="button"
              className="outline-btn"
              onClick={() => void copy(mcpConfig, "config")}
            >
              <Copy size={14} aria-hidden="true" />
              {copiedTarget === "config" ? "已复制 MCP 配置" : "复制 MCP 配置"}
            </button>
          </details>
        ) : (
          <p className="settings-help">
            {mcpLoading
              ? "正在生成当前电脑的配置…"
              : "请通过 start.cmd 或 bash start.sh 启动，以获取本地 MCP 配置。"}
          </p>
        )}
        <div className="mcp-code">{displayedPrompt}</div>
        <button
          type="button"
          className="dark-btn"
          disabled={!!unsaved || demo}
          onClick={() => void copy(displayedPrompt, "prompt")}
        >
          <Copy size={14} aria-hidden="true" />
          {copiedTarget === "prompt" ? "已复制总结请求" : "复制总结请求"}
        </button>
        <LiveStatusRegion as="div" className="sr-only">
          {copyAnnouncement}
        </LiveStatusRegion>
        {demo && (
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
  );
}
