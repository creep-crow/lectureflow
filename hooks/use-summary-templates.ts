"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import {
  createCustomTemplateId,
  defaultSummaryTemplatePreferences,
  findSelectedSummaryTemplate,
  readSummaryTemplatePreferences,
  resolveActiveTemplateSelection,
  saveSummaryTemplatePreferences,
  SUMMARY_TEMPLATES_STORAGE_KEY,
  validateCustomTemplateDraft,
  type CustomSummaryTemplate,
  type CustomSummaryTemplateInput,
  type SummaryTemplatePreferences,
} from "@/lib/summary-templates";

const SUMMARY_TEMPLATES_CHANGED_EVENT = "lectureflow:summary-templates-changed";

function readBrowserPreferences(): SummaryTemplatePreferences {
  if (typeof localStorage === "undefined") {
    return defaultSummaryTemplatePreferences();
  }
  return readSummaryTemplatePreferences(localStorage);
}

function persistBrowserPreferences(next: SummaryTemplatePreferences): void {
  if (typeof localStorage === "undefined") return;
  try {
    saveSummaryTemplatePreferences(localStorage, next);
  } catch {
    // Ignore storage quota / privacy mode write failures.
  }
  if (typeof window !== "undefined" && typeof CustomEvent !== "undefined") {
    try {
      window.dispatchEvent(new CustomEvent(SUMMARY_TEMPLATES_CHANGED_EVENT));
    } catch {
      // Ignore synthetic test window environments without dispatchEvent.
    }
  }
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

  const selectTemplate = useCallback((templateId: string) => {
    const current = readBrowserPreferences();
    const next: SummaryTemplatePreferences = {
      ...current,
      selectedTemplateId: templateId,
    };
    persistBrowserPreferences(next);
    setPrefs(readBrowserPreferences());
  }, []);

  const saveCustomTemplate = useCallback(
    (
      draft: CustomSummaryTemplateInput,
      editingId?: string | null,
    ): { ok: true; template: CustomSummaryTemplate } | { ok: false; error: string } => {
      const current = readBrowserPreferences();
      const isEditing = Boolean(
        editingId && current.customTemplates.some((item) => item.id === editingId),
      );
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
      persistBrowserPreferences(next);
      setPrefs(next);
      return { ok: true, template: saved };
    },
    [],
  );

  const deleteCustomTemplate = useCallback((templateId: string) => {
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
    persistBrowserPreferences(next);
    setPrefs(next);
  }, []);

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
