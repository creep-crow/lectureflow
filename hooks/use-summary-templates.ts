"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import {
  createCustomTemplateId,
  defaultSummaryTemplatePreferences,
  findSelectedSummaryTemplate,
  readSummaryTemplatePreferences,
  resolveActiveTemplateSelection,
  saveSummaryTemplatePreferences,
  SUMMARY_TEMPLATES_CHANGED_EVENT,
  SUMMARY_TEMPLATES_STORAGE_KEY,
  validateCustomTemplateDraft,
  type CustomSummaryTemplate,
  type CustomSummaryTemplateInput,
  type SummaryTemplatePreferences,
} from "@/lib/summary-templates";

function readBrowserPreferences(): SummaryTemplatePreferences {
  if (typeof localStorage === "undefined") {
    return defaultSummaryTemplatePreferences();
  }
  return readSummaryTemplatePreferences(localStorage);
}

function formatStorageWriteError(err: unknown): string {
  const errObj = err as { name?: unknown; code?: unknown; message?: unknown } | null;
  const name = typeof errObj?.name === "string" ? errObj.name : "";
  const code = typeof errObj?.code === "number" ? errObj.code : null;
  const message = typeof errObj?.message === "string" ? errObj.message : "";
  if (
    name === "QuotaExceededError" ||
    name === "NS_ERROR_DOM_QUOTA_REACHED" ||
    code === 22 ||
    code === 1014 ||
    /quota/i.test(message)
  ) {
    return "浏览器本地存储空间已满，无法保存模板更改。请清理浏览器存储空间或删除部分旧模板后重试。";
  }
  return "无法写入浏览器本地存储（可能处于隐私模式或存储受限），模板更改未保存。";
}

function persistBrowserPreferences(
  next: SummaryTemplatePreferences,
): { ok: true } | { ok: false; error: string } {
  if (typeof localStorage === "undefined") {
    return {
      ok: false,
      error: "当前浏览器环境不支持本地存储，模板更改未保存。",
    };
  }
  try {
    saveSummaryTemplatePreferences(localStorage, next);
  } catch (err) {
    return {
      ok: false,
      error: formatStorageWriteError(err),
    };
  }
  if (typeof window !== "undefined" && typeof CustomEvent !== "undefined") {
    try {
      window.dispatchEvent(new CustomEvent(SUMMARY_TEMPLATES_CHANGED_EVENT));
    } catch {
      // Ignore synthetic test window environments without dispatchEvent.
    }
  }
  return { ok: true };
}

export function useSummaryTemplates() {
  const [prefs, setPrefs] = useState<SummaryTemplatePreferences>(
    defaultSummaryTemplatePreferences,
  );

  useEffect(() => {
    const syncFromStorage = () => {
      setPrefs(readBrowserPreferences());
    };
    syncFromStorage();

    if (typeof window === "undefined") return;
    const onStorage = (event: StorageEvent) => {
      if (!event.key || event.key === SUMMARY_TEMPLATES_STORAGE_KEY) {
        syncFromStorage();
      }
    };
    window.addEventListener("storage", onStorage);
    window.addEventListener(SUMMARY_TEMPLATES_CHANGED_EVENT, syncFromStorage);
    return () => {
      window.removeEventListener("storage", onStorage);
      window.removeEventListener(
        SUMMARY_TEMPLATES_CHANGED_EVENT,
        syncFromStorage,
      );
    };
  }, []);

  const selectTemplate = useCallback(
    (templateId: string): { ok: true } | { ok: false; error: string } => {
      const current = readBrowserPreferences();
      const next: SummaryTemplatePreferences = {
        ...current,
        selectedTemplateId: templateId,
      };
      const persisted = persistBrowserPreferences(next);
      if (persisted.ok) {
        setPrefs(readBrowserPreferences());
        return { ok: true };
      }
      setPrefs(next);
      return persisted;
    },
    [],
  );

  const saveCustomTemplate = useCallback(
    (
      draft: CustomSummaryTemplateInput,
      editingId?: string | null,
    ):
      | { ok: true; template: CustomSummaryTemplate }
      | { ok: false; error: string } => {
      const current = readBrowserPreferences();
      const exists = Boolean(
        editingId &&
          current.customTemplates.some((item) => item.id === editingId),
      );
      if (editingId && !exists) {
        setPrefs(current);
        return {
          ok: false,
          error:
            "该自定义模板已在其他标签页中被删除，无法保存修改。请关闭弹窗或新建模板。",
        };
      }
      const isEditing = Boolean(editingId && exists);
      const validated = validateCustomTemplateDraft(
        draft,
        current.customTemplates.length,
        isEditing,
      );
      if (!validated.ok) {
        return validated;
      }

      const id = isEditing && editingId ? editingId : createCustomTemplateId();
      const saved: CustomSummaryTemplate = {
        id,
        ...validated.value,
        updatedAt: new Date().toISOString(),
      };
      const customTemplates = isEditing
        ? current.customTemplates.map((item) => (item.id === id ? saved : item))
        : [saved, ...current.customTemplates];

      const next: SummaryTemplatePreferences = {
        selectedTemplateId: id,
        customTemplates,
      };
      const persisted = persistBrowserPreferences(next);
      if (!persisted.ok) {
        return persisted;
      }
      setPrefs(next);
      return { ok: true, template: saved };
    },
    [],
  );

  const deleteCustomTemplate = useCallback(
    (templateId: string): { ok: true } | { ok: false; error: string } => {
      const current = readBrowserPreferences();
      const customTemplates = current.customTemplates.filter(
        (item) => item.id !== templateId,
      );
      const selectedTemplateId =
        current.selectedTemplateId === templateId
          ? defaultSummaryTemplatePreferences().selectedTemplateId
          : current.selectedTemplateId;
      const next: SummaryTemplatePreferences = {
        selectedTemplateId,
        customTemplates,
      };
      const persisted = persistBrowserPreferences(next);
      if (!persisted.ok) {
        return persisted;
      }
      setPrefs(next);
      return { ok: true };
    },
    [],
  );

  const selectedTemplate = useMemo(
    () => findSelectedSummaryTemplate(prefs),
    [prefs],
  );
  const templateSelection = useMemo(
    () => resolveActiveTemplateSelection(prefs),
    [prefs],
  );

  return {
    selectedTemplateId: prefs.selectedTemplateId,
    customTemplates: prefs.customTemplates,
    selectedTemplate,
    templateSelection,
    selectTemplate,
    saveCustomTemplate,
    deleteCustomTemplate,
  };
}
