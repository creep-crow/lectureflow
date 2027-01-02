"use client";

import { useId, useState } from "react";
import {
  AlertCircle,
  ArrowDown,
  ArrowUp,
  FileText,
  Loader2,
  Pencil,
  Plug,
  Plus,
  RefreshCw,
  Settings2,
  Sparkles,
  Square,
  Trash2,
} from "lucide-react";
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
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";
import type { RecoveryError } from "@/lib/classroom-client";
import {
  BUILT_IN_SUMMARY_TEMPLATES,
  calculateCustomTemplateChars,
  DEFAULT_SUMMARY_TEMPLATE_ID,
  MAX_CUSTOM_TEMPLATE_TOTAL_CHARS,
  MAX_CUSTOM_TEMPLATES,
  MAX_SECTION_INSTRUCTION_CHARS,
  MAX_SECTION_TITLE_CHARS,
  MAX_TEMPLATE_GUIDANCE_CHARS,
  MAX_TEMPLATE_NAME_CHARS,
  MAX_TEMPLATE_SECTIONS,
  type CustomSummaryTemplate,
  type SummaryTemplateSection,
  type SummaryTemplateSelection,
} from "@/lib/summary-templates";
import { useSummaryTemplates } from "@/hooks/use-summary-templates";
import {
  NOTES_SYNC_BLOCKED_CODE,
  type SummaryProgressState,
} from "@/hooks/use-classroom-summary";

export const SUMMARY_DATA_DISCLOSURE =
  "生成总结会将本堂课的转写内容与个人笔记发送至当前已配置的翻译 / LLM 服务商。";

export function formatSummaryProgressText(
  progress: SummaryProgressState,
): string {
  if (
    progress.stage === "chunk" &&
    progress.chunkIndex &&
    progress.chunkTotal
  ) {
    return progress.thinking
      ? `正在思考分段要点（第 ${progress.chunkIndex}/${progress.chunkTotal} 段）…`
      : `正在分段梳理（第 ${progress.chunkIndex}/${progress.chunkTotal} 段）…`;
  }
  if (progress.stage === "synthesize") {
    return progress.thinking
      ? "正在思考最终总结…"
      : "正在汇总完整课堂总结…";
  }
  if (progress.thinking) {
    return "正在深度思考课堂脉络…";
  }
  if (progress.characters > 0) {
    return `正在生成课堂总结（已接收 ${progress.characters} 字）…`;
  }
  return "正在连接内置 AI 生成课堂总结…";
}

function emptyDraftSections(): SummaryTemplateSection[] {
  return [
    { title: "核心要点", instruction: "提炼本堂课最关键的结论、定义或论点。" },
    { title: "关键例证与讨论", instruction: "整理课堂中的案例、引证或推导过程。" },
  ];
}

export interface SummaryActionControlsProps {
  hasAnalyses: boolean;
  generating: boolean;
  disabled: boolean;
  disabledReason?: string | null;
  progress: SummaryProgressState;
  error: RecoveryError | null;
  missingKeyPrompt: boolean;
  onGenerate: (templateSelection?: SummaryTemplateSelection) => void;
  onStop: () => void;
  onOpenSettings: () => void;
  onOpenMcp: () => void;
  onOpenNotes?: () => void;
  layout?: "sidebar" | "record";
}

export function SummaryActionControls({
  hasAnalyses,
  generating,
  disabled,
  disabledReason,
  progress,
  error,
  missingKeyPrompt,
  onGenerate,
  onStop,
  onOpenSettings,
  onOpenMcp,
  onOpenNotes,
  layout = "sidebar",
}: SummaryActionControlsProps) {
  const selectId = useId();
  const templates = useSummaryTemplates();
  const [editorOpen, setEditorOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draftName, setDraftName] = useState("");
  const [draftSections, setDraftSections] = useState<SummaryTemplateSection[]>(
    emptyDraftSections,
  );
  const [draftGuidance, setDraftGuidance] = useState("");
  const [editorError, setEditorError] = useState<string | null>(null);
  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false);

  const selectedCustomTemplate: CustomSummaryTemplate | null =
    templates.customTemplates.find(
      (item) => item.id === templates.selectedTemplateId,
    ) ?? null;

  const editingTemplate: CustomSummaryTemplate | null = editingId
    ? (templates.customTemplates.find((item) => item.id === editingId) ?? null)
    : null;

  const defaultTemplateName =
    BUILT_IN_SUMMARY_TEMPLATES.find(
      (item) => item.id === DEFAULT_SUMMARY_TEMPLATE_ID,
    )?.name ?? "通用课堂（默认）";

  const deleteTargetName =
    editingTemplate?.name ?? (draftName.trim() || "未命名模板");
  const deleteTargetSectionCount =
    editingTemplate?.sections.length ?? draftSections.length;

  const isEmpty = !hasAnalyses;
  const barClass = isEmpty
    ? `summary-action-stack ${layout === "record" ? "is-record" : ""}`
    : `summary-action-bar ${layout === "record" ? "is-record" : ""}`;

  const handleEditorOpenChange = (nextOpen: boolean) => {
    if (!nextOpen) {
      setDeleteConfirmOpen(false);
    }
    setEditorOpen(nextOpen);
  };

  const openCreateEditor = () => {
    setDeleteConfirmOpen(false);
    setEditingId(null);
    setDraftName("");
    setDraftSections(emptyDraftSections());
    setDraftGuidance("");
    setEditorError(null);
    setEditorOpen(true);
  };

  const openEditEditor = (template: CustomSummaryTemplate) => {
    setDeleteConfirmOpen(false);
    setEditingId(template.id);
    setDraftName(template.name);
    setDraftSections(
      template.sections.map((section) => ({
        title: section.title,
        instruction: section.instruction,
      })),
    );
    setDraftGuidance(template.guidance ?? "");
    setEditorError(null);
    setEditorOpen(true);
  };

  const applyBuiltInStartingSections = (builtInId: string) => {
    const preset = BUILT_IN_SUMMARY_TEMPLATES.find(
      (item) => item.id === builtInId,
    );
    if (!preset) return;
    setDraftSections(
      preset.sections.map((section) => ({
        title: section.title,
        instruction: section.instruction,
      })),
    );
    setEditorError(null);
  };

  const updateSection = (
    index: number,
    field: keyof SummaryTemplateSection,
    value: string,
  ) => {
    setDraftSections((prev) =>
      prev.map((section, i) =>
        i === index ? { ...section, [field]: value } : section,
      ),
    );
    setEditorError(null);
  };

  const moveSection = (index: number, delta: -1 | 1) => {
    const targetIndex = index + delta;
    setDraftSections((prev) => {
      if (targetIndex < 0 || targetIndex >= prev.length) return prev;
      const next = [...prev];
      const [moved] = next.splice(index, 1);
      next.splice(targetIndex, 0, moved);
      return next;
    });
  };

  const removeSection = (index: number) => {
    setDraftSections((prev) =>
      prev.length <= 1 ? prev : prev.filter((_, i) => i !== index),
    );
    setEditorError(null);
  };

  const addSection = () => {
    setDraftSections((prev) =>
      prev.length >= MAX_TEMPLATE_SECTIONS
        ? prev
        : [...prev, { title: "", instruction: "" }],
    );
    setEditorError(null);
  };

  const handleSaveTemplate = () => {
    const result = templates.saveCustomTemplate(
      {
        name: draftName,
        sections: draftSections,
        ...(draftGuidance.trim() ? { guidance: draftGuidance } : {}),
      },
      editingId,
    );
    if (!result.ok) {
      setEditorError(result.error);
      return;
    }
    setDeleteConfirmOpen(false);
    setEditorOpen(false);
    setEditorError(null);
  };

  const handleConfirmDeleteTemplate = () => {
    setDeleteConfirmOpen(false);
    if (!editingId) return;
    const result = templates.deleteCustomTemplate(editingId);
    if (!result.ok) {
      setEditorError(result.error);
      return;
    }
    setEditorOpen(false);
    setEditorError(null);
  };

  const draftTotalChars = calculateCustomTemplateChars({
    name: draftName.trim(),
    sections: draftSections.map((section) => ({
      title: section.title.trim(),
      instruction: section.instruction.trim(),
    })),
    ...(draftGuidance.trim() ? { guidance: draftGuidance.trim() } : {}),
  });

  const sectionPreview = templates.selectedTemplate.sections
    .map((section) => section.title)
    .join(" · ");

  return (
    <div className="summary-controls-wrap">
      <div
        className={`summary-template-picker ${layout === "record" ? "is-record" : ""}`}
      >
        <div className="summary-template-row">
          <label className="summary-template-label" htmlFor={selectId}>
            <FileText size={13} aria-hidden="true" />
            <span>总结模板</span>
          </label>
          <div className="summary-template-actions">
            {selectedCustomTemplate && (
              <button
                type="button"
                className="outline-btn summary-template-btn"
                disabled={generating}
                onClick={() => openEditEditor(selectedCustomTemplate)}
              >
                <Pencil size={12} aria-hidden="true" />
                编辑
              </button>
            )}
            <button
              type="button"
              className="outline-btn summary-template-btn"
              disabled={generating}
              onClick={openCreateEditor}
            >
              <Plus size={12} aria-hidden="true" />
              自定义
            </button>
          </div>
        </div>
        <select
          id={selectId}
          aria-label="选择总结模板"
          className="summary-template-select"
          value={templates.selectedTemplateId}
          disabled={generating}
          onChange={(e) => templates.selectTemplate(e.target.value)}
        >
          <optgroup label="内置课程模板">
            {BUILT_IN_SUMMARY_TEMPLATES.map((preset) => (
              <option key={preset.id} value={preset.id}>
                {preset.name}
              </option>
            ))}
          </optgroup>
          {templates.customTemplates.length > 0 && (
            <optgroup label="我的自定义模板">
              {templates.customTemplates.map((custom) => (
                <option key={custom.id} value={custom.id}>
                  {custom.name}
                </option>
              ))}
            </optgroup>
          )}
        </select>
        <p className="summary-template-preview" title={sectionPreview}>
          章节结构：{sectionPreview}
        </p>
      </div>

      <div className={barClass}>
        {generating ? (
          <button
            type="button"
            className="primary-btn summary-primary-btn stop-btn"
            onClick={onStop}
          >
            <Square size={14} aria-hidden="true" />
            停止生成
          </button>
        ) : (
          <button
            type="button"
            className="primary-btn summary-primary-btn"
            disabled={disabled}
            onClick={() => onGenerate(templates.templateSelection)}
          >
            {hasAnalyses ? (
              <RefreshCw size={14} aria-hidden="true" />
            ) : (
              <Sparkles size={15} aria-hidden="true" />
            )}
            {hasAnalyses ? "重新生成" : "生成总结"}
          </button>
        )}
        <button
          type="button"
          className="outline-btn summary-mcp-btn"
          onClick={onOpenMcp}
        >
          <Plug size={14} aria-hidden="true" />
          连接外部 AI 助手
        </button>
      </div>

      <p className="summary-disclosure-text">{SUMMARY_DATA_DISCLOSURE}</p>

      {disabled && disabledReason && !generating && (
        <p className="summary-helper-text" role="status">
          {disabledReason}
        </p>
      )}

      {generating && (
        <div
          className="summary-progress-banner"
          role="status"
          aria-live="polite"
        >
          <Loader2
            size={14}
            className="summary-spinner"
            aria-hidden="true"
          />
          <span>{formatSummaryProgressText(progress)}</span>
        </div>
      )}

      {missingKeyPrompt && !generating && (
        <div className="summary-inline-alert" role="alert">
          <div className="summary-inline-alert-body">
            <AlertCircle size={15} aria-hidden="true" />
            <span>
              尚未配置翻译 / LLM API Key。请先在连接设置中填写 DeepSeek 或
              OpenAI 兼容接口密钥，保存后即可一键生成总结。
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

      {error && !generating && (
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

      {editorOpen && (
        <Dialog open={editorOpen} onOpenChange={handleEditorOpenChange}>
          <DialogContent className="summary-template-dialog">
            <DialogTitle className="summary-template-dialog-title">
              {editingId ? "编辑自定义总结模板" : "新建自定义总结模板"}
            </DialogTitle>
            <DialogDescription className="summary-template-dialog-desc">
              按课程需求自定义章节顺序与整理侧重点。模板仅保存在当前浏览器本地（最多{" "}
              {MAX_CUSTOM_TEMPLATES} 个），系统仍会自动保留时间戳引用与笔记关联规则。
            </DialogDescription>

            <div className="summary-template-form">
              <div className="summary-template-field">
                <div className="summary-template-field-head">
                  <label htmlFor={`${selectId}-name`}>模板名称</label>
                  <span className="summary-template-counter">
                    {draftName.trim().length}/{MAX_TEMPLATE_NAME_CHARS}
                  </span>
                </div>
                <input
                  id={`${selectId}-name`}
                  type="text"
                  className="summary-template-input"
                  value={draftName}
                  maxLength={MAX_TEMPLATE_NAME_CHARS}
                  placeholder="例如：文学研讨课 · 论文精读"
                  onChange={(e) => {
                    setDraftName(e.target.value);
                    setEditorError(null);
                  }}
                />
              </div>

              {!editingId && (
                <div className="summary-template-preset-bar">
                  <span>快速套用内置结构：</span>
                  {BUILT_IN_SUMMARY_TEMPLATES.map((preset) => (
                    <button
                      key={preset.id}
                      type="button"
                      className="outline-btn summary-template-chip"
                      onClick={() => applyBuiltInStartingSections(preset.id)}
                    >
                      {preset.name}
                    </button>
                  ))}
                </div>
              )}

              <div className="summary-template-field">
                <div className="summary-template-field-head">
                  <span>
                    章节顺序（{draftSections.length}/{MAX_TEMPLATE_SECTIONS}）
                  </span>
                  <button
                    type="button"
                    className="outline-btn summary-template-btn"
                    disabled={draftSections.length >= MAX_TEMPLATE_SECTIONS}
                    onClick={addSection}
                  >
                    <Plus size={12} aria-hidden="true" />
                    添加章节
                  </button>
                </div>

                <div className="summary-template-sections-list">
                  {draftSections.map((section, index) => (
                    <div
                      key={index}
                      className="summary-template-section-card"
                    >
                      <div className="summary-template-section-head">
                        <span className="summary-template-section-index">
                          第 {index + 1} 节
                        </span>
                        <div className="summary-template-section-tools">
                          <button
                            type="button"
                            className="outline-btn summary-template-icon-btn"
                            aria-label={`上移第 ${index + 1} 节`}
                            disabled={index === 0}
                            onClick={() => moveSection(index, -1)}
                          >
                            <ArrowUp size={12} aria-hidden="true" />
                          </button>
                          <button
                            type="button"
                            className="outline-btn summary-template-icon-btn"
                            aria-label={`下移第 ${index + 1} 节`}
                            disabled={index === draftSections.length - 1}
                            onClick={() => moveSection(index, 1)}
                          >
                            <ArrowDown size={12} aria-hidden="true" />
                          </button>
                          <button
                            type="button"
                            className="outline-btn summary-template-icon-btn"
                            aria-label={`删除第 ${index + 1} 节`}
                            disabled={draftSections.length <= 1}
                            onClick={() => removeSection(index)}
                          >
                            <Trash2 size={12} aria-hidden="true" />
                          </button>
                        </div>
                      </div>
                      <input
                        type="text"
                        aria-label={`第 ${index + 1} 节标题`}
                        className="summary-template-input"
                        value={section.title}
                        maxLength={MAX_SECTION_TITLE_CHARS}
                        placeholder="章节标题（例如：核心论点与文本引证）"
                        onChange={(e) =>
                          updateSection(index, "title", e.target.value)
                        }
                      />
                      <textarea
                        aria-label={`第 ${index + 1} 节说明`}
                        className="summary-template-textarea"
                        rows={2}
                        value={section.instruction}
                        maxLength={MAX_SECTION_INSTRUCTION_CHARS}
                        placeholder="这一节希望 AI 重点整理什么内容（可选）"
                        onChange={(e) =>
                          updateSection(index, "instruction", e.target.value)
                        }
                      />
                    </div>
                  ))}
                </div>
              </div>

              <div className="summary-template-field">
                <div className="summary-template-field-head">
                  <label htmlFor={`${selectId}-guidance`}>
                    附加格式要求（可选）
                  </label>
                  <span className="summary-template-counter">
                    {draftGuidance.trim().length}/{MAX_TEMPLATE_GUIDANCE_CHARS}
                  </span>
                </div>
                <textarea
                  id={`${selectId}-guidance`}
                  className="summary-template-textarea"
                  rows={2}
                  value={draftGuidance}
                  maxLength={MAX_TEMPLATE_GUIDANCE_CHARS}
                  placeholder="例如：优先保留英文原词对照，每条结论控制在 2 句以内。"
                  onChange={(e) => {
                    setDraftGuidance(e.target.value);
                    setEditorError(null);
                  }}
                />
              </div>

              <div className="summary-template-budget">
                总字数预算：{draftTotalChars}/{MAX_CUSTOM_TEMPLATE_TOTAL_CHARS}
              </div>

              {editorError && (
                <div className="summary-inline-alert is-error" role="alert">
                  <div className="summary-inline-alert-body">
                    <AlertCircle size={15} aria-hidden="true" />
                    <span>{editorError}</span>
                  </div>
                </div>
              )}
            </div>

            <div className="summary-template-dialog-footer">
              {editingId ? (
                <AlertDialog
                  open={Boolean(editingId && deleteConfirmOpen)}
                  onOpenChange={setDeleteConfirmOpen}
                >
                  <AlertDialogTrigger asChild>
                    <button
                      type="button"
                      className="outline-btn summary-template-delete-btn"
                    >
                      <Trash2 size={13} aria-hidden="true" />
                      删除模板
                    </button>
                  </AlertDialogTrigger>
                  <AlertDialogContent>
                    <AlertDialogHeader>
                      <AlertDialogTitle>
                        确认删除自定义模板「{deleteTargetName}」？
                      </AlertDialogTitle>
                      <AlertDialogDescription>
                        删除后将永久移除该模板的 {deleteTargetSectionCount}{" "}
                        个自定义章节与格式要求，且无法恢复。当前选择将恢复为「
                        {defaultTemplateName}」，已生成的课堂总结不受影响。
                      </AlertDialogDescription>
                    </AlertDialogHeader>
                    <AlertDialogFooter>
                      <AlertDialogCancel>取消</AlertDialogCancel>
                      <AlertDialogAction
                        className={buttonVariants({ variant: "destructive" })}
                        onClick={handleConfirmDeleteTemplate}
                      >
                        确认删除
                      </AlertDialogAction>
                    </AlertDialogFooter>
                  </AlertDialogContent>
                </AlertDialog>
              ) : (
                <span />
              )}
              <div className="summary-template-footer-right">
                <button
                  type="button"
                  className="outline-btn"
                  onClick={() => handleEditorOpenChange(false)}
                >
                  取消
                </button>
                <button
                  type="button"
                  className="primary-btn"
                  onClick={handleSaveTemplate}
                >
                  保存模板
                </button>
              </div>
            </div>
          </DialogContent>
        </Dialog>
      )}
    </div>
  );
}
