"use client";
import { useEffect, useMemo, useRef, useState } from "react";
import { Loader2, X } from "lucide-react";
import ClassroomLink from "@/components/classroom-link";
import type { QuarantinedSegment } from "@/lib/segment-journal";
import { formatTime } from "@/lib/classroom-types";

export type QuarantineRecoveryDrawerProps = {
  open: boolean;
  onClose: () => void;
  activeRetryableItems: QuarantinedSegment[];
  backgroundRetryableItems: QuarantinedSegment[];
  orphaned404Items: QuarantinedSegment[];
  classroomTitles?: Record<string, string>;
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

type ClassroomItemGroup = {
  classroomId: string;
  items: QuarantinedSegment[];
};

function previewEnglish(text: string): string {
  const trimmed = text.trim();
  return trimmed.length > 140 ? `${trimmed.slice(0, 140)}…` : trimmed;
}

function resolveClassroomLabel(
  classroomId: string,
  classroomTitles?: Record<string, string>,
): string {
  const title = classroomTitles?.[classroomId]?.trim();
  if (title) return title;
  const shortId = classroomId.length > 8 ? classroomId.slice(0, 8) : classroomId;
  return `未命名课堂 (${shortId})`;
}

function groupItemsByClassroom(
  items: QuarantinedSegment[],
): ClassroomItemGroup[] {
  const byClassroom = new Map<string, QuarantinedSegment[]>();
  for (const item of items) {
    const existing = byClassroom.get(item.classroomId);
    if (existing) {
      existing.push(item);
    } else {
      byClassroom.set(item.classroomId, [item]);
    }
  }
  return [...byClassroom.entries()].map(([classroomId, groupItems]) => ({
    classroomId,
    items: [...groupItems].sort(
      (a, b) =>
        a.segment.offset_ms - b.segment.offset_ms ||
        a.quarantinedAt - b.quarantinedAt,
    ),
  }));
}

export function QuarantineRecoveryDrawer(props: QuarantineRecoveryDrawerProps) {
  if (!props.open) return null;
  return <QuarantineRecoveryDrawerContent {...props} />;
}

function QuarantineRecoveryDrawerContent({
  onClose,
  activeRetryableItems,
  backgroundRetryableItems,
  orphaned404Items,
  classroomTitles,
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
  const [confirmingItemKey, setConfirmingItemKey] = useState<string | null>(
    null,
  );
  const [busyActions, setBusyActions] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const busyActionsRef = useRef<Set<string>>(new Set());
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setConfirmingOrphanDismiss(false);
        setConfirmingItemKey(null);
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  const backgroundGroups = useMemo(
    () => groupItemsByClassroom(backgroundRetryableItems),
    [backgroundRetryableItems],
  );
  const orphanedGroups = useMemo(
    () => groupItemsByClassroom(orphaned404Items),
    [orphaned404Items],
  );

  async function runBusyAction(
    actionKey: string,
    action: () => void | Promise<unknown>,
    onSettled?: () => void,
  ) {
    if (busyActionsRef.current.has(actionKey)) return;
    busyActionsRef.current.add(actionKey);
    setBusyActions(new Set(busyActionsRef.current));
    try {
      await action();
    } catch {
      // Errors are surfaced by workspace recovery handlers.
    } finally {
      busyActionsRef.current.delete(actionKey);
      if (mountedRef.current) {
        setBusyActions(new Set(busyActionsRef.current));
        onSettled?.();
      }
    }
  }

  const activeRetryBusy = busyActions.has("retry:active");
  const backgroundRetryBusy = busyActions.has("retry:background");
  const orphanedDismissBusy = busyActions.has("dismiss:orphaned");

  const showOrphanConfirm =
    confirmingOrphanDismiss && orphaned404Items.length > 0;
  const totalCount =
    activeRetryableItems.length +
    backgroundRetryableItems.length +
    orphaned404Items.length;

  function renderCard(item: QuarantinedSegment, isOrphaned: boolean) {
    const retryKey = `retry:${item.key}`;
    const dismissKey = `dismiss:${item.key}`;
    const retryBusy = busyActions.has(retryKey);
    const dismissBusy = busyActions.has(dismissKey);
    const isConfirming = confirmingItemKey === item.key;

    return (
      <li key={item.key} className="recovery-card">
        <div className="recovery-card-meta">
          <span className="recovery-time-badge" lang="en">
            {formatTime(item.segment.offset_ms)}
          </span>
          {isOrphaned ? (
            <span className="recovery-reason-orphaned" title={item.reason}>
              对应课堂已移入回收站，可在回收站恢复后重试
            </span>
          ) : (
            <span className="recovery-reason-pill" title={item.reason}>
              {item.reason}
            </span>
          )}
        </div>
        <p className="recovery-card-preview" lang="en">
          {previewEnglish(item.segment.english)}
        </p>
        {isConfirming ? (
          <div
            className="recovery-confirm-bar is-inline"
            role="alertdialog"
            aria-label="确认移除此异常分段"
          >
            <p>永久移除此段？移除后无法恢复。</p>
            <div className="recovery-confirm-actions">
              <button
                type="button"
                className="recovery-btn"
                disabled={dismissBusy}
                onClick={() => setConfirmingItemKey(null)}
              >
                取消
              </button>
              <button
                type="button"
                className="recovery-btn is-danger-solid"
                disabled={dismissBusy}
                aria-busy={dismissBusy || undefined}
                onClick={() =>
                  void runBusyAction(
                    dismissKey,
                    () => onDismissItem(item.segment.id, item.classroomId),
                    () => {
                      setConfirmingItemKey((prev) =>
                        prev === item.key ? null : prev,
                      );
                    },
                  )
                }
              >
                {dismissBusy ? (
                  <>
                    <Loader2
                      size={12}
                      className="recovery-btn-spinner"
                      aria-hidden="true"
                    />
                    移除中…
                  </>
                ) : (
                  "确认移除"
                )}
              </button>
            </div>
          </div>
        ) : (
          <div className="recovery-card-actions">
            <button
              type="button"
              className="recovery-btn is-forest"
              disabled={retryBusy || dismissBusy}
              aria-busy={retryBusy || undefined}
              onClick={() =>
                void runBusyAction(retryKey, () =>
                  onRetryItem(item.segment.id, item.classroomId),
                )
              }
            >
              {retryBusy ? (
                <>
                  <Loader2
                    size={12}
                    className="recovery-btn-spinner"
                    aria-hidden="true"
                  />
                  重试中…
                </>
              ) : (
                "重试同步"
              )}
            </button>
            <button
              type="button"
              className="recovery-btn is-muted"
              disabled={retryBusy || dismissBusy}
              onClick={() => {
                setConfirmingOrphanDismiss(false);
                setConfirmingItemKey(item.key);
              }}
            >
              移除
            </button>
          </div>
        )}
      </li>
    );
  }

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
            setConfirmingItemKey(null);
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
                  onClick={onExportActiveClassroom}
                >
                  {exporting ? "正在导出…" : "导出备份"}
                </button>
                <button
                  type="button"
                  className="recovery-btn is-forest"
                  disabled={activeRetryBusy}
                  aria-busy={activeRetryBusy || undefined}
                  onClick={() =>
                    void runBusyAction("retry:active", onRetryActiveGroup)
                  }
                >
                  {activeRetryBusy ? (
                    <>
                      <Loader2
                        size={12}
                        className="recovery-btn-spinner"
                        aria-hidden="true"
                      />
                      重试中…
                    </>
                  ) : (
                    "全部重试"
                  )}
                </button>
              </div>
            </div>
            <ul className="recovery-card-list">
              {activeRetryableItems.map((item) => renderCard(item, false))}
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
                  onClick={onExportBackgroundRetryable}
                >
                  导出备份
                </button>
                <button
                  type="button"
                  className="recovery-btn is-forest"
                  disabled={backgroundRetryBusy}
                  aria-busy={backgroundRetryBusy || undefined}
                  onClick={() =>
                    void runBusyAction(
                      "retry:background",
                      onRetryBackgroundGroup,
                    )
                  }
                >
                  {backgroundRetryBusy ? (
                    <>
                      <Loader2
                        size={12}
                        className="recovery-btn-spinner"
                        aria-hidden="true"
                      />
                      重试中…
                    </>
                  ) : (
                    "全部重试"
                  )}
                </button>
              </div>
            </div>
            <div className="recovery-subgroup-list">
              {backgroundGroups.map((group) => {
                const label = resolveClassroomLabel(
                  group.classroomId,
                  classroomTitles,
                );
                return (
                  <div key={group.classroomId} className="recovery-subgroup">
                    <div
                      className="recovery-subgroup-header"
                      title={`${label} · ${group.items.length} 段`}
                    >
                      <span className="recovery-subgroup-title">{label}</span>
                      <span className="recovery-subgroup-count">
                        · {group.items.length} 段
                      </span>
                    </div>
                    <ul className="recovery-card-list">
                      {group.items.map((item) => renderCard(item, false))}
                    </ul>
                  </div>
                );
              })}
            </div>
          </section>
        )}

        {orphaned404Items.length > 0 && (
          <section
            className="recovery-group"
            aria-label="已移入回收站或删除的课堂分段"
          >
            <div className="recovery-group-header is-orphaned">
              <h4>
                已移入回收站或删除的课堂 · {orphaned404Items.length} 段
              </h4>
              <div className="recovery-orphaned-bar">
                <ClassroomLink
                  href="/records?view=trash"
                  className="recovery-trash-link"
                >
                  前往回收站恢复
                </ClassroomLink>
                <div className="recovery-group-actions">
                  <button
                    type="button"
                    className="recovery-btn"
                    onClick={onExportOrphaned404}
                  >
                    导出全部备份
                  </button>
                  <button
                    type="button"
                    className="recovery-btn is-danger"
                    disabled={orphanedDismissBusy}
                    aria-busy={orphanedDismissBusy || undefined}
                    onClick={() => {
                      setConfirmingItemKey(null);
                      setConfirmingOrphanDismiss(true);
                    }}
                  >
                    {orphanedDismissBusy ? (
                      <>
                        <Loader2
                          size={12}
                          className="recovery-btn-spinner"
                          aria-hidden="true"
                        />
                        移除中…
                      </>
                    ) : (
                      "全部移除"
                    )}
                  </button>
                </div>
              </div>
            </div>

            {showOrphanConfirm && (
              <div
                className="recovery-confirm-bar"
                role="alertdialog"
                aria-label="确认全部移除已移入回收站或删除的课堂分段"
              >
                <p>
                  确认永久移除这 {orphaned404Items.length}{" "}
                  段转写？移除后将无法恢复，建议先导出备份。
                </p>
                <div className="recovery-confirm-actions">
                  <button
                    type="button"
                    className="recovery-btn"
                    disabled={orphanedDismissBusy}
                    onClick={() => setConfirmingOrphanDismiss(false)}
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    className="recovery-btn is-danger-solid"
                    disabled={orphanedDismissBusy}
                    aria-busy={orphanedDismissBusy || undefined}
                    onClick={() =>
                      void runBusyAction(
                        "dismiss:orphaned",
                        onDismissOrphaned404,
                        () => setConfirmingOrphanDismiss(false),
                      )
                    }
                  >
                    {orphanedDismissBusy ? (
                      <>
                        <Loader2
                          size={12}
                          className="recovery-btn-spinner"
                          aria-hidden="true"
                        />
                        移除中…
                      </>
                    ) : (
                      "确认全部移除"
                    )}
                  </button>
                </div>
              </div>
            )}

            <div className="recovery-subgroup-list">
              {orphanedGroups.map((group) => {
                const label = resolveClassroomLabel(
                  group.classroomId,
                  classroomTitles,
                );
                return (
                  <div key={group.classroomId} className="recovery-subgroup">
                    <div
                      className="recovery-subgroup-header"
                      title={`${label} · ${group.items.length} 段`}
                    >
                      <span className="recovery-subgroup-title">{label}</span>
                      <span className="recovery-subgroup-count">
                        · {group.items.length} 段
                      </span>
                    </div>
                    <ul className="recovery-card-list">
                      {group.items.map((item) => renderCard(item, true))}
                    </ul>
                  </div>
                );
              })}
            </div>
          </section>
        )}
      </div>
    </aside>
  );
}
