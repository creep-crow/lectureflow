"use client";
import {
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { Check, Pencil, X } from "lucide-react";
import { RecoveryBanner } from "@/components/recovery-banner";
import {
  api,
  toRecoveryError,
  type RecoveryError,
} from "@/lib/classroom-client";
import type { Classroom, ClassroomData } from "@/lib/classroom-types";

export type InlineTitleRenameProps = {
  classroomId: string | null;
  title: string;
  revision: number;
  disabled?: boolean;
  disabledReason?: string;
  reconnectHref?: string;
  onBeforeRename?: () => Promise<number | null | undefined>;
  onRenamed: (updated: Classroom) => void;
  children: ReactNode;
  className?: string;
};

export function InlineTitleRename({
  classroomId,
  title,
  revision,
  disabled = false,
  disabledReason,
  reconnectHref = "/signin-with-chatgpt?return_to=%2F",
  onBeforeRename,
  onRenamed,
  children,
  className,
}: InlineTitleRenameProps) {
  const [editingForId, setEditingForId] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<RecoveryError | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const classroomIdRef = useRef<string | null>(classroomId);

  useEffect(() => {
    classroomIdRef.current = classroomId;
  }, [classroomId]);

  const canEdit = Boolean(classroomId) && !disabled;
  const isEditing = canEdit && editingForId !== null && editingForId === classroomId;
  const activeError =
    classroomId && editingForId === classroomId ? error : null;

  function focusTrigger() {
    requestAnimationFrame(() => {
      triggerRef.current?.focus();
    });
  }

  function startEditing() {
    if (!canEdit || !classroomId) return;
    setDraft(title);
    setError(null);
    setEditingForId(classroomId);
    requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    });
  }

  function cancelEditing() {
    if (saving) return;
    setEditingForId(null);
    setError(null);
    focusTrigger();
  }

  async function submitTitle(targetRevision: number) {
    const activeId = classroomId;
    if (!activeId || saving) return;
    const trimmed = draft.trim();
    if (!trimmed) return;
    if (trimmed === title.trim() && targetRevision === revision) {
      setEditingForId(null);
      setError(null);
      focusTrigger();
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const preparedRevision = onBeforeRename
        ? await onBeforeRename()
        : undefined;
      if (classroomIdRef.current !== activeId) return;
      const effectiveRevision =
        typeof preparedRevision === "number" ? preparedRevision : targetRevision;
      const updated = await api<Classroom>(
        `/api/classrooms/${encodeURIComponent(activeId)}`,
        {
          method: "PUT",
          body: JSON.stringify({
            title: trimmed,
            revision: effectiveRevision,
          }),
        },
      );
      if (classroomIdRef.current !== activeId) return;
      onRenamed(updated);
      setEditingForId(null);
      setError(null);
      focusTrigger();
    } catch (e) {
      if (classroomIdRef.current === activeId) {
        setError(toRecoveryError(e, "重命名课堂失败，请重试。"));
      }
    } finally {
      setSaving(false);
    }
  }

  async function handleRetry() {
    const activeId = classroomId;
    if (!activeId || saving) return;
    const trimmed = draft.trim();
    if (!trimmed) return;
    if (activeError?.status === 409) {
      setSaving(true);
      setError(null);
      try {
        if (onBeforeRename) {
          await onBeforeRename();
          if (classroomIdRef.current !== activeId) return;
        }
        const latest = await api<ClassroomData>(
          `/api/classrooms/${encodeURIComponent(activeId)}?segments=0`,
        );
        if (classroomIdRef.current !== activeId) return;
        onRenamed(latest.classroom);
        const updated = await api<Classroom>(
          `/api/classrooms/${encodeURIComponent(activeId)}`,
          {
            method: "PUT",
            body: JSON.stringify({
              title: trimmed,
              revision: latest.classroom.revision,
            }),
          },
        );
        if (classroomIdRef.current !== activeId) return;
        onRenamed(updated);
        setEditingForId(null);
        setError(null);
        focusTrigger();
      } catch (e) {
        if (classroomIdRef.current === activeId) {
          setError(toRecoveryError(e, "刷新并重试重命名失败，请重试。"));
        }
      } finally {
        setSaving(false);
      }
      return;
    }
    await submitTitle(revision);
  }

  function handleFormSubmit(e: FormEvent) {
    e.preventDefault();
    void submitTitle(revision);
  }

  function handleKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === "Escape") {
      e.preventDefault();
      cancelEditing();
    }
  }

  const wrapperClassName = className
    ? `inline-title-rename ${className}`
    : "inline-title-rename";

  return (
    <div className={wrapperClassName}>
      {isEditing ? (
        <form className="inline-title-form" onSubmit={handleFormSubmit}>
          <input
            ref={inputRef}
            type="text"
            className="inline-title-input"
            aria-label="课堂标题"
            value={draft}
            maxLength={160}
            disabled={saving}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={handleKeyDown}
          />
          <div className="inline-title-actions">
            <button
              type="submit"
              className="primary-btn inline-title-save-btn"
              disabled={!draft.trim() || saving}
              title="保存"
            >
              <Check size={14} aria-hidden="true" />
              {saving ? "保存中…" : "保存"}
            </button>
            <button
              type="button"
              className="outline-btn inline-title-cancel-btn"
              disabled={saving}
              title="取消"
              onClick={cancelEditing}
            >
              <X size={14} aria-hidden="true" />
              取消
            </button>
          </div>
        </form>
      ) : (
        <div className="inline-title-display">
          {children}
          <button
            ref={triggerRef}
            type="button"
            className="icon-btn inline-title-trigger"
            aria-label="重命名课堂"
            title={disabled && disabledReason ? disabledReason : "重命名课堂"}
            disabled={!canEdit}
            onClick={startEditing}
          >
            <Pencil size={15} aria-hidden="true" />
          </button>
        </div>
      )}
      {isEditing && activeError && (
        <RecoveryBanner
          error={activeError}
          className="inline-rename-banner"
          reconnectHref={reconnectHref}
          retryLabel={activeError.status === 409 ? "刷新并重试" : "重试"}
          onRetry={() => void handleRetry()}
          onDismiss={() => setError(null)}
        />
      )}
    </div>
  );
}
