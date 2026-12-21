"use client";
import { RotateCcw, Save } from "lucide-react";
import { LiveStatusRegion } from "@/components/live-status-region";
import { MAX_NOTES_LENGTH, type NotesSaveState } from "@/lib/notes-autosave";

export type NotesEditorProps = {
  value: string;
  onChange: (value: string) => void;
  saveState: NotesSaveState;
  dirty: boolean;
  error: string;
  conflict?: boolean;
  disabled?: boolean;
  maxLength?: number;
  onSave: () => void | Promise<unknown>;
  onDiscard: () => void;
  helpText?: string;
  ariaLabel?: string;
  placeholder?: string;
};

export function NotesEditor({
  value,
  onChange,
  saveState,
  dirty,
  error,
  conflict = false,
  disabled = false,
  maxLength = MAX_NOTES_LENGTH,
  onSave,
  onDiscard,
  helpText,
  ariaLabel = "我的课堂笔记",
  placeholder = "记下疑问、关键词，或你的理解…",
}: NotesEditorProps) {
  const overLimit = value.length > maxLength;
  const saving = saveState === "saving";
  const hasError = saveState === "error" || overLimit;

  let statusText = "已与课堂同步";
  if (overLimit) {
    statusText = `超出 ${maxLength.toLocaleString("zh-CN")} 字符上限`;
  } else if (conflict) {
    statusText = "检测到版本冲突 · 请整理后保存";
  } else if (saving) {
    statusText = "正在保存笔记…";
  } else if (saveState === "error") {
    statusText = "保存未完成 · 草稿保留在本地";
  } else if (dirty) {
    statusText = "等待自动保存…";
  } else if (saveState === "saved") {
    statusText = "已自动保存";
  }

  const canSave = !disabled && dirty && !saving && !overLimit;

  return (
    <div className="notes-editor-wrap">
      <textarea
        className="notes-editor"
        aria-label={ariaLabel}
        placeholder={placeholder}
        disabled={disabled}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
            e.preventDefault();
            if (canSave) {
              void onSave();
            }
          }
        }}
      />
      <div className="notes-actions">
        <LiveStatusRegion
          as="span"
          className={
            "saved-label" +
            (hasError ? " is-error" : saving ? " is-saving" : "")
          }
        >
          {statusText}
        </LiveStatusRegion>
        <div className="notes-btn-group">
          {dirty && hasError && (
            <button
              type="button"
              className="outline-btn notes-discard-btn"
              disabled={disabled}
              onClick={onDiscard}
            >
              <RotateCcw size={13} aria-hidden="true" />
              放弃更改
            </button>
          )}
          <button
            type="button"
            className="outline-btn"
            disabled={!canSave}
            onClick={() => void onSave()}
          >
            <Save size={14} aria-hidden="true" />
            {saving
              ? "保存中…"
              : saveState === "error" && !conflict && !overLimit
                ? "重试保存"
                : "保存笔记"}
          </button>
        </div>
      </div>
      {error && (
        <div
          className={
            "notes-feedback " + (overLimit ? "is-warning" : "is-error")
          }
          role="alert"
        >
          {error}
        </div>
      )}
      {helpText && <p className="help-text">{helpText}</p>}
    </div>
  );
}
