"use client";

import { memo, useCallback, useEffect, useRef } from "react";
import type { SummarySettingsInput } from "@/lib/summary-client";
import { useClassroomChat } from "@/hooks/use-classroom-chat";
import { LectureChatPanel } from "./lecture-chat-panel";

export interface LectureChatStatus {
  sending: boolean;
  hasError: boolean;
}

export interface LectureChatContainerProps {
  classroomId: string | null | undefined;
  layout?: "sidebar" | "record";
  enabled?: boolean;
  canChat: boolean;
  disabledReason?: string | null;
  settings: SummarySettingsInput;
  configured: { deepseek: boolean };
  activeTimestampMs?: number | null;
  onBeforeSend?: () => Promise<boolean | void> | boolean | void;
  onTimestampClick?: (offsetMs: number) => void;
  onOpenSettings: () => void;
  onOpenNotes?: () => void;
  onStatusChange?: (status: LectureChatStatus) => void;
}

export const LectureChatContainer = memo(function LectureChatContainer({
  classroomId,
  layout = "sidebar",
  enabled = true,
  canChat,
  disabledReason = null,
  settings,
  configured,
  activeTimestampMs = null,
  onBeforeSend,
  onTimestampClick,
  onOpenSettings,
  onOpenNotes,
  onStatusChange,
}: LectureChatContainerProps) {
  const normalizedClassroomId = classroomId ?? null;
  const chat = useClassroomChat({
    classroomId: normalizedClassroomId,
    canChat,
    enabled,
    settings,
    configured,
    onBeforeSend,
  });

  const hasError = chat.error !== null || chat.historyError !== null;
  const onStatusChangeRef = useRef(onStatusChange);
  const lastStatusRef = useRef<LectureChatStatus | null>(null);

  useEffect(() => {
    onStatusChangeRef.current = onStatusChange;
  }, [onStatusChange]);

  useEffect(() => {
    const prev = lastStatusRef.current;
    if (prev && prev.sending === chat.sending && prev.hasError === hasError) {
      return;
    }
    const next: LectureChatStatus = { sending: chat.sending, hasError };
    lastStatusRef.current = next;
    onStatusChangeRef.current?.(next);
  }, [chat.sending, hasError]);

  useEffect(() => {
    return () => {
      const prev = lastStatusRef.current;
      if (prev && (prev.sending || prev.hasError)) {
        onStatusChangeRef.current?.({ sending: false, hasError: false });
      }
      lastStatusRef.current = null;
    };
  }, []);

  const { clear, reloadHistory } = chat;
  const handleClear = useCallback(() => clear(), [clear]);
  const handleRetryHistory = useCallback(
    () => reloadHistory(),
    [reloadHistory],
  );

  return (
    <LectureChatPanel
      classroomId={normalizedClassroomId}
      layout={layout}
      visible={enabled}
      messages={chat.messages}
      loadingHistory={chat.loadingHistory}
      historyError={chat.historyError}
      sending={chat.sending}
      clearing={chat.clearing}
      pendingQuestion={chat.pendingQuestion}
      streamingContent={chat.streamingContent}
      thinking={chat.thinking}
      disabled={!canChat}
      disabledReason={disabledReason}
      error={chat.error}
      missingKeyPrompt={chat.missingKeyPrompt}
      activeTimestampMs={activeTimestampMs}
      onSend={chat.send}
      onStop={chat.stop}
      onClear={handleClear}
      onRetryHistory={handleRetryHistory}
      onTimestampClick={onTimestampClick}
      onOpenSettings={onOpenSettings}
      onOpenNotes={onOpenNotes}
    />
  );
});
