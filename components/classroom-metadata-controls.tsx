"use client";

import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
} from "react";
import { Check, ChevronDown, Folder as FolderIcon, Loader2, Plus, X } from "lucide-react";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { RecoveryBanner } from "@/components/recovery-banner";
import {
  api,
  toRecoveryError,
  type RecoveryError,
} from "@/lib/classroom-client";
import {
  MAX_CLASSROOM_TAG_LENGTH,
  MAX_CLASSROOM_TAGS_COUNT,
  validateClassroomTagsInput,
  type Classroom,
  type ClassroomData,
  type Folder,
} from "@/lib/classroom-types";

export type ClassroomMetadataControlsProps = {
  classroom: Pick<
    Classroom,
    "id" | "title" | "revision" | "folder_id" | "folder_name" | "tags"
  >;
  folders: readonly Folder[];
  availableTags: readonly string[];
  foldersLoading: boolean;
  foldersReady: boolean;
  foldersError: RecoveryError | null;
  onRetryFolders: () => void;
  reconnectHref?: string;
  onBeforeUpdate?: () => Promise<number | null | undefined>;
  onUpdated: (updated: Classroom) => void;
};

type PendingMetadataPatch =
  | { kind: "folder"; folderId: string | null }
  | { kind: "add_tags"; addedTags: string[]; tags: string[] }
  | { kind: "remove_tag"; removedTag: string; tags: string[] };

export function validateInlineTagAddition(
  currentTags: readonly string[],
  rawInput: string,
): { nextTags: string[]; addedTags: string[]; error: string | null } {
  const inputValidation = validateClassroomTagsInput(rawInput);
  if (inputValidation.error) {
    return {
      nextTags: [...currentTags],
      addedTags: [],
      error: inputValidation.error,
    };
  }
  if (inputValidation.tags.length === 0) {
    return {
      nextTags: [...currentTags],
      addedTags: [],
      error: null,
    };
  }
  const existingKeys = new Set(currentTags.map((t) => t.toLowerCase()));
  const addedTags = inputValidation.tags.filter(
    (t) => !existingKeys.has(t.toLowerCase()),
  );
  if (addedTags.length === 0) {
    return {
      nextTags: [...currentTags],
      addedTags: [],
      error: "该标签已存在。",
    };
  }
  const combined = [...currentTags, ...addedTags];
  if (combined.length > MAX_CLASSROOM_TAGS_COUNT) {
    return {
      nextTags: [...currentTags],
      addedTags: [],
      error: `最多只能添加 ${MAX_CLASSROOM_TAGS_COUNT} 个标签（当前 ${combined.length} 个），请删减后再保存。`,
    };
  }
  return {
    nextTags: combined,
    addedTags,
    error: null,
  };
}

export function ClassroomMetadataControls({
  classroom,
  folders,
  availableTags,
  foldersLoading,
  foldersReady,
  foldersError,
  onRetryFolders,
  reconnectHref = "/signin-with-chatgpt?return_to=%2Frecords",
  onBeforeUpdate,
  onUpdated,
}: ClassroomMetadataControlsProps) {
  const [folderMenuOpen, setFolderMenuOpen] = useState(false);
  const [addingTag, setAddingTag] = useState(false);
  const [tagDraft, setTagDraft] = useState("");
  const [tagValidationError, setTagValidationError] = useState<string | null>(
    null,
  );
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<RecoveryError | null>(null);
  const [pendingPatch, setPendingPatch] = useState<PendingMetadataPatch | null>(
    null,
  );

  const classroomIdRef = useRef(classroom.id);
  const tagInputRef = useRef<HTMLInputElement>(null);
  const addTagTriggerRef = useRef<HTMLButtonElement>(null);
  const isComposingRef = useRef(false);

  useEffect(() => {
    classroomIdRef.current = classroom.id;
  }, [classroom.id]);

  const currentTags = useMemo(
    () => (Array.isArray(classroom.tags) ? classroom.tags : []),
    [classroom.tags],
  );

  const currentFolderId = classroom.folder_id ?? null;
  const currentFolderLabel = useMemo(() => {
    if (!currentFolderId) return "未归类";
    const matched = folders.find((f) => f.id === currentFolderId);
    return matched?.name || classroom.folder_name || "当前课程";
  }, [currentFolderId, folders, classroom.folder_name]);

  const tagSuggestions = useMemo(() => {
    const existingKeys = new Set(currentTags.map((t) => t.toLowerCase()));
    const query = tagDraft.trim().replace(/^#+/, "").toLowerCase();
    const unique: string[] = [];
    const seen = new Set<string>();
    for (const item of availableTags) {
      const key = item.toLowerCase();
      if (existingKeys.has(key) || seen.has(key)) continue;
      if (query && !key.includes(query)) continue;
      seen.add(key);
      unique.push(item);
      if (unique.length >= 8) break;
    }
    return unique;
  }, [availableTags, currentTags, tagDraft]);

  const atTagLimit = currentTags.length >= MAX_CLASSROOM_TAGS_COUNT;
  const folderDisabled = saving || !foldersReady;

  async function persistPatch(
    patch: PendingMetadataPatch,
    options?: { refreshOnConflict?: boolean },
  ) {
    const activeId = classroom.id;
    if (!activeId || saving) return;
    setSaving(true);
    setSaveError(null);
    setPendingPatch(patch);
    try {
      const preparedRevision = onBeforeUpdate
        ? await onBeforeUpdate()
        : undefined;
      if (classroomIdRef.current !== activeId) return;

      let baseTitle = classroom.title;
      let effectiveRevision =
        typeof preparedRevision === "number"
          ? preparedRevision
          : classroom.revision;
      let payloadBody: {
        title: string;
        revision: number;
        folder_id?: string | null;
        tags?: string[];
      };

      if (options?.refreshOnConflict) {
        const latest = await api<ClassroomData>(
          `/api/classrooms/${encodeURIComponent(activeId)}?segments=0`,
        );
        if (classroomIdRef.current !== activeId) return;
        onUpdated(latest.classroom);
        baseTitle = latest.classroom.title;
        effectiveRevision = latest.classroom.revision;
        if (patch.kind === "folder") {
          payloadBody = {
            title: baseTitle,
            revision: effectiveRevision,
            folder_id: patch.folderId,
          };
        } else if (patch.kind === "add_tags") {
          const merged = validateInlineTagAddition(
            latest.classroom.tags ?? [],
            patch.addedTags.join(", "),
          );
          if (merged.error) {
            setTagValidationError(merged.error);
            setPendingPatch(null);
            return;
          }
          payloadBody = {
            title: baseTitle,
            revision: effectiveRevision,
            tags: merged.nextTags,
          };
        } else {
          const remaining = (latest.classroom.tags ?? []).filter(
            (t) => t.toLowerCase() !== patch.removedTag.toLowerCase(),
          );
          payloadBody = {
            title: baseTitle,
            revision: effectiveRevision,
            tags: remaining,
          };
        }
      } else if (patch.kind === "folder") {
        payloadBody = {
          title: baseTitle,
          revision: effectiveRevision,
          folder_id: patch.folderId,
        };
      } else {
        payloadBody = {
          title: baseTitle,
          revision: effectiveRevision,
          tags: patch.tags,
        };
      }

      const updated = await api<Classroom>(
        `/api/classrooms/${encodeURIComponent(activeId)}`,
        {
          method: "PUT",
          body: JSON.stringify(payloadBody),
        },
      );
      if (classroomIdRef.current !== activeId) return;
      onUpdated(updated);
      setSaveError(null);
      setPendingPatch(null);
      if (patch.kind === "add_tags") {
        setTagDraft("");
        setTagValidationError(null);
        setAddingTag(false);
      }
    } catch (err) {
      if (classroomIdRef.current === activeId) {
        setSaveError(
          toRecoveryError(
            err,
            patch.kind === "folder"
              ? "更新所属课程失败，请重试。"
              : "更新课堂标签失败，请重试。",
          ),
        );
      }
    } finally {
      setSaving(false);
    }
  }

  function handleSelectFolder(nextFolderId: string | null) {
    setFolderMenuOpen(false);
    if (!foldersReady || saving) return;
    if (nextFolderId === currentFolderId) return;
    void persistPatch({ kind: "folder", folderId: nextFolderId });
  }

  function handleRemoveTag(targetTag: string) {
    if (saving) return;
    const nextTags = currentTags.filter(
      (item) => item.toLowerCase() !== targetTag.toLowerCase(),
    );
    setTagValidationError(null);
    void persistPatch({
      kind: "remove_tag",
      removedTag: targetTag,
      tags: nextTags,
    });
  }

  function commitTagInput(rawValue: string) {
    if (saving) return;
    if (!rawValue.trim()) {
      setAddingTag(false);
      setTagDraft("");
      setTagValidationError(null);
      return;
    }
    const validation = validateInlineTagAddition(currentTags, rawValue);
    if (validation.error) {
      setTagValidationError(validation.error);
      return;
    }
    if (validation.addedTags.length === 0) {
      setAddingTag(false);
      setTagDraft("");
      setTagValidationError(null);
      return;
    }
    setTagValidationError(null);
    void persistPatch({
      kind: "add_tags",
      addedTags: validation.addedTags,
      tags: validation.nextTags,
    });
  }

  function handleTagFormSubmit(e: FormEvent) {
    e.preventDefault();
    if (isComposingRef.current) return;
    commitTagInput(tagDraft);
  }

  function handleTagKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (e.nativeEvent.isComposing || isComposingRef.current) return;
    if (e.key === "Escape") {
      e.preventDefault();
      setAddingTag(false);
      setTagDraft("");
      setTagValidationError(null);
      requestAnimationFrame(() => {
        addTagTriggerRef.current?.focus();
      });
    }
  }

  function openAddTag() {
    if (saving || atTagLimit) return;
    setTagValidationError(null);
    setAddingTag(true);
    requestAnimationFrame(() => {
      tagInputRef.current?.focus();
    });
  }

  function closeAddTag() {
    if (saving) return;
    setAddingTag(false);
    setTagDraft("");
    setTagValidationError(null);
    requestAnimationFrame(() => {
      addTagTriggerRef.current?.focus();
    });
  }

  return (
    <div className="detail-metadata-block">
      <div
        className="detail-metadata-strip"
        aria-label="课堂课程与标签"
      >
        <Popover
          open={folderMenuOpen && foldersReady}
          onOpenChange={(open) => {
            if (open && folderDisabled) return;
            setFolderMenuOpen(open);
          }}
        >
          <PopoverTrigger asChild>
            <button
              type="button"
              className={`detail-folder-trigger${currentFolderId ? "" : " is-unfiled"}`}
              disabled={folderDisabled}
              aria-label={`所属课程：${currentFolderLabel}`}
              title={
                foldersError
                  ? "课程列表加载失败，请点击下方重试后再修改所属课程"
                  : !foldersReady
                    ? "正在加载课程列表…"
                    : "切换所属课程"
              }
            >
              {foldersLoading && !foldersReady ? (
                <Loader2
                  size={13}
                  className="summary-spinner"
                  aria-hidden="true"
                />
              ) : (
                <FolderIcon size={13} aria-hidden="true" />
              )}
              <span className="detail-folder-label">{currentFolderLabel}</span>
              <ChevronDown size={14} aria-hidden="true" />
            </button>
          </PopoverTrigger>
          <PopoverContent
            align="start"
            sideOffset={6}
            className="detail-folder-popover"
          >
            <div role="menu" aria-label="选择所属课程">
              {folders.map((folder) => {
                const selected = currentFolderId === folder.id;
                return (
                  <button
                    key={folder.id}
                    type="button"
                    role="menuitemradio"
                    aria-checked={selected}
                    className={`detail-folder-option${selected ? " is-selected" : ""}`}
                    onClick={() => handleSelectFolder(folder.id)}
                  >
                    <span className="detail-folder-option-name">
                      {folder.name}
                    </span>
                    {selected && <Check size={14} aria-hidden="true" />}
                  </button>
                );
              })}
              {folders.length > 0 && (
                <div className="detail-folder-divider" role="separator" />
              )}
              <button
                type="button"
                role="menuitemradio"
                aria-checked={currentFolderId === null}
                className={`detail-folder-option is-unfiled${currentFolderId === null ? " is-selected" : ""}`}
                onClick={() => handleSelectFolder(null)}
              >
                <span className="detail-folder-option-name">未归类</span>
                {currentFolderId === null && (
                  <Check size={14} aria-hidden="true" />
                )}
              </button>
            </div>
          </PopoverContent>
        </Popover>

        {currentTags.map((tag) => (
          <span key={tag} className="detail-tag-chip">
            <span>#{tag}</span>
            <button
              type="button"
              className="detail-tag-remove"
              aria-label={`移除标签 ${tag}`}
              disabled={saving}
              onClick={() => handleRemoveTag(tag)}
            >
              <X size={12} aria-hidden="true" />
            </button>
          </span>
        ))}

        {addingTag ? (
          <div className="detail-tag-editor-wrap">
            <form
              className="detail-tag-editor"
              onSubmit={handleTagFormSubmit}
            >
              <input
                ref={tagInputRef}
                type="text"
                className="detail-tag-input"
                aria-label="添加课堂标签"
                aria-invalid={Boolean(tagValidationError)}
                placeholder="输入标签，回车添加"
                value={tagDraft}
                disabled={saving}
                maxLength={MAX_CLASSROOM_TAG_LENGTH * 2}
                onCompositionStart={() => {
                  isComposingRef.current = true;
                }}
                onCompositionEnd={() => {
                  isComposingRef.current = false;
                }}
                onChange={(e) => {
                  setTagDraft(e.target.value);
                  if (tagValidationError) setTagValidationError(null);
                }}
                onKeyDown={handleTagKeyDown}
              />
              <button
                type="submit"
                className="detail-tag-confirm-btn"
                aria-label="确认添加标签"
                disabled={saving || !tagDraft.trim()}
              >
                <Check size={13} aria-hidden="true" />
              </button>
              <button
                type="button"
                className="detail-tag-cancel-btn"
                aria-label="取消添加标签"
                disabled={saving}
                onClick={closeAddTag}
              >
                <X size={13} aria-hidden="true" />
              </button>
            </form>
            {tagSuggestions.length > 0 && (
              <div
                className="detail-tag-suggestions"
                role="listbox"
                aria-label="已有标签建议"
              >
                {tagSuggestions.map((suggestion) => (
                  <button
                    key={suggestion}
                    type="button"
                    role="option"
                    aria-selected={false}
                    className="detail-tag-suggestion-btn"
                    disabled={saving}
                    onClick={() => commitTagInput(suggestion)}
                  >
                    #{suggestion}
                  </button>
                ))}
              </div>
            )}
          </div>
        ) : (
          <button
            ref={addTagTriggerRef}
            type="button"
            className="detail-add-tag-btn"
            disabled={saving || atTagLimit}
            title={
              atTagLimit
                ? `最多可添加 ${MAX_CLASSROOM_TAGS_COUNT} 个标签`
                : "添加标签"
            }
            onClick={openAddTag}
          >
            <Plus size={12} aria-hidden="true" />
            <span>添加标签</span>
          </button>
        )}
      </div>

      {tagValidationError && (
        <p className="detail-metadata-field-error" role="alert">
          {tagValidationError}
        </p>
      )}

      {foldersError && (
        <RecoveryBanner
          error={foldersError}
          className="detail-metadata-banner"
          reconnectHref={reconnectHref}
          retryLabel={foldersLoading ? "重试中…" : "重试"}
          retryDisabled={foldersLoading}
          onRetry={onRetryFolders}
        />
      )}

      {saveError && (
        <RecoveryBanner
          error={saveError}
          className="detail-metadata-banner"
          reconnectHref={reconnectHref}
          retryLabel={saveError.status === 409 ? "刷新并重试" : "重试"}
          retryDisabled={saving}
          onRetry={
            pendingPatch
              ? () =>
                  void persistPatch(pendingPatch, {
                    refreshOnConflict: saveError.status === 409,
                  })
              : undefined
          }
          onDismiss={() => {
            setSaveError(null);
            setPendingPatch(null);
          }}
        />
      )}
    </div>
  );
}
