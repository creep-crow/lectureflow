"use client";
import { useEffect, useState } from "react";
import { X } from "lucide-react";
import type { QuarantinedSegment } from "@/lib/segment-journal";
import { formatTime } from "@/lib/classroom-types";

export type QuarantineRecoveryDrawerProps = {
  open: boolean;
  onClose: () => void;
  activeRetryableItems: QuarantinedSegment[];
  backgroundRetryableItems: QuarantinedSegment[];
  orphaned404Items: QuarantinedSegment[];
  onExportActiveClassroom: () => void;
  exporting?: boolean;
  onRetryActiveGroup: () => void | Promise<unknown>;
  onExportBackgroundRetryable: () => void;
  onRetryBackgroundGroup: () => void | Promise<unknown>;
  onExportOrphaned404: () => void;
  onDismissOrphaned404: () => void | Promise<unknown>;
  onRetryItem: (segmentId: string, classroomId: string) => void | Promise<unknown>;
  onDismissItem: (segmentId: string, classroomId: string) => void | Promise<unknown>;
};

function previewEnglish(text: string): string {
  const trimmed = text.trim();
  return trimmed.length > 140 ? `${trimmed.slice(0, 140)}…` : trimmed;
}

export function QuarantineRecoveryDrawer({
  open,
  onClose,
  activeRetryableItems,
  backgroundRetryableItems,
  orphaned404Items,
  onExportActiveClassroom,
  exporting = false,
  onRetryActiveGroup,
  onExportBackgroundRetryable,
  onRetryBackgroundGroup,
  onExportOrphaned404,
  onDismissOrphaned404,
  onRetryItem,
  onDismissItem,
}: QuarantineRecoveryDrawerProps) {
  const [confirmingOrphanDismiss, setConfirmingOrphanDismiss] = useState(false);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setConfirmingOrphanDismiss(false);
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  const showOrphanConfirm =
    confirmingOrphanDismiss && orphaned404Items.length > 0;
  const totalCount =
    activeRetryableItems.length +
    backgroundRetryableItems.length +
    orphaned404Items.length;

  return (
    <aside
      id="quarantine-recovery-drawer"
      className="recovery-drawer"
      role="region"
      aria-label="异常分段管理"
    >
      <div className="recovery-drawer-header">
        <div>
          <h3>异常分段管理</h3>
          <p>按课堂分组处理未同步转写，避免遗漏备份</p>
        </div>
        <button
          type="button"
          className="icon-btn recovery-drawer-close"
          aria-label="关闭异常分段管理"
          onClick={() => {
            setConfirmingOrphanDismiss(false);
            onClose();
          }}
        >
          <X size={16} aria-hidden="true" />
        </button>
      </div>

      <div className="recovery-drawer-body">
        {totalCount === 0 && (
          <p className="recovery-drawer-empty">当前没有已隔离的异常分段。</p>
        )}

        {activeRetryableItems.length > 0 && (
          <section
            className="recovery-group"
            aria-label="当前课堂可重试分段"
          >
            <div className="recovery-group-header">
              <h4>当前课堂 · {activeRetryableItems.length} 段可重试</h4>
              <div className="recovery-group-actions">
                <button
                  type="button"
                  className="recovery-btn"
                  disabled={exporting}
                  aria-busy={exporting || undefined}
                  onClick={() => onExportActiveClassroom()}
                >
                  {exporting ? "正在导出…" : "导出备份"}
                </button>
                <button
                  type="button"
                  className="recovery-btn is-forest"
                  onClick={() => void onRetryActiveGroup()}
                >
                  全部重试
                </button>
              </div>
            </div>
            <ul className="recovery-card-list">
              {activeRetryableItems.map((item) => (
                <li key={item.key} className="recovery-card">
                  <div className="recovery-card-meta">
                    <span className="recovery-time-badge" lang="en">
                      {formatTime(item.segment.offset_ms)}
                    </span>
                    <span className="recovery-reason-pill" title={item.reason}>
                      {item.reason}
                    </span>
                  </div>
                  <p className="recovery-card-preview" lang="en">
                    {previewEnglish(item.segment.english)}
                  </p>
                  <div className="recovery-card-actions">
                    <button
                      type="button"
                      className="recovery-btn is-forest"
                      onClick={() =>
                        void onRetryItem(item.segment.id, item.classroomId)
                      }
                    >
                      重试同步
                    </button>
                    <button
                      type="button"
                      className="recovery-btn is-muted"
                      onClick={() =>
                        void onDismissItem(item.segment.id, item.classroomId)
                      }
                    >
                      移除
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          </section>
        )}

        {backgroundRetryableItems.length > 0 && (
          <section
            className="recovery-group"
            aria-label="其他课堂可重试分段"
          >
            <div className="recovery-group-header">
              <h4>其他课堂 · {backgroundRetryableItems.length} 段可重试</h4>
              <div className="recovery-group-actions">
                <button
                  type="button"
                  className="recovery-btn"
                  onClick={() => onExportBackgroundRetryable()}
                >
                  导出备份
                </button>
                <button
                  type="button"
                  className="recovery-btn is-forest"
                  onClick={() => void onRetryBackgroundGroup()}
                >
                  全部重试
                </button>
              </div>
            </div>
            <ul className="recovery-card-list">
              {backgroundRetryableItems.map((item) => (
                <li key={item.key} className="recovery-card">
                  <div className="recovery-card-meta">
                    <span className="recovery-time-badge" lang="en">
                      {formatTime(item.segment.offset_ms)}
                    </span>
                    <span className="recovery-reason-pill" title={item.reason}>
                      {item.reason}
                    </span>
                  </div>
                  <p className="recovery-card-preview" lang="en">
                    {previewEnglish(item.segment.english)}
                  </p>
                  <div className="recovery-card-actions">
                    <button
                      type="button"
                      className="recovery-btn is-forest"
                      onClick={() =>
                        void onRetryItem(item.segment.id, item.classroomId)
                      }
                    >
                      重试同步
                    </button>
                    <button
                      type="button"
                      className="recovery-btn is-muted"
                      onClick={() =>
                        void onDismissItem(item.segment.id, item.classroomId)
                      }
                    >
                      移除
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          </section>
        )}

        {orphaned404Items.length > 0 && (
          <section
            className="recovery-group"
            aria-label="已删除或回收站课堂分段"
          >
            <div className="recovery-group-header is-orphaned">
              <h4>
                已删除或回收站课堂 (404) · {orphaned404Items.length} 段
              </h4>
              <div className="recovery-group-actions">
                <button
                  type="button"
                  className="recovery-btn"
                  onClick={() => onExportOrphaned404()}
                >
                  导出全部备份
                </button>
                <button
                  type="button"
                  className="recovery-btn is-danger"
                  onClick={() => setConfirmingOrphanDismiss(true)}
                >
                  全部移除
                </button>
              </div>
            </div>

            {showOrphanConfirm && (
              <div
                className="recovery-confirm-bar"
                role="alertdialog"
                aria-label="确认全部移除已删除课堂分段"
              >
                <p>
                  确认永久移除这 {orphaned404Items.length}{" "}
                  段转写？移除后将无法恢复，建议先导出备份。
                </p>
                <div className="recovery-confirm-actions">
                  <button
                    type="button"
                    className="recovery-btn"
                    onClick={() => setConfirmingOrphanDismiss(false)}
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    className="recovery-btn is-danger-solid"
                    onClick={() => {
                      setConfirmingOrphanDismiss(false);
                      void onDismissOrphaned404();
                    }}
                  >
                    确认全部移除
                  </button>
                </div>
              </div>
            )}

            <ul className="recovery-card-list">
              {orphaned404Items.map((item) => (
                <li key={item.key} className="recovery-card">
                  <div className="recovery-card-meta">
                    <span className="recovery-time-badge" lang="en">
                      {formatTime(item.segment.offset_ms)}
                    </span>
                    <span
                      className="recovery-reason-orphaned"
                      title={item.reason}
                    >
                      对应课堂已移入回收站，可在课堂记录中恢复后重试
                    </span>
                  </div>
                  <p className="recovery-card-preview" lang="en">
                    {previewEnglish(item.segment.english)}
                  </p>
                  <div className="recovery-card-actions">
                    <button
                      type="button"
                      className="recovery-btn is-forest"
                      onClick={() =>
                        void onRetryItem(item.segment.id, item.classroomId)
                      }
                    >
                      重试同步
                    </button>
                    <button
                      type="button"
                      className="recovery-btn is-muted"
                      onClick={() =>
                        void onDismissItem(item.segment.id, item.classroomId)
                      }
                    >
                      移除
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          </section>
        )}
      </div>
    </aside>
  );
}
