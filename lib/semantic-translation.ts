export type Fragment = { id: string; text: string };
export type TranslationGroup = { ids: string[]; translation: string };

/** Validate exact, ordered coverage of a prefix. The model never rewrites English. */
export function validateGroups(
  fragments: Fragment[],
  groups: TranslationGroup[],
  force = false,
) {
  let consumed = 0;
  for (const group of groups) {
    if (
      !group.ids.length ||
      !group.translation.trim() ||
      group.translation.length > 16000
    )
      throw new Error("无效的语义翻译结果。");
    for (const id of group.ids) {
      if (fragments[consumed]?.id !== id)
        throw new Error("断句结果遗漏或重复了原文，请重试。");
      consumed++;
    }
  }
  if (force && consumed !== fragments.length)
    throw new Error("最后一段翻译不完整，请重试。");
  return consumed;
}

const NO_SPACE_AFTER = /[-(["\s]$/;
const NO_SPACE_BEFORE = /^(?:[,.;:?!)\]\s]|['’]s\b|n['’]t\b)/i;

/** Join grouped English fragments cleanly across hyphens, brackets, punctuation, and contractions. */
export function joinEnglishFragments(parts: string[]): string {
  let out = "";
  for (const part of parts) {
    if (!part) continue;
    if (!out) {
      out = part;
    } else if (NO_SPACE_AFTER.test(out) || NO_SPACE_BEFORE.test(part)) {
      out += part;
    } else {
      out += " " + part;
    }
  }
  return out;
}

/** Flag only uncovered untranslated rows when reloading persisted classroom segments. */
export function applyReloadTranslationErrors<
  T extends {
    id: string;
    chinese: string;
    translation_group?: string[];
  },
>(rows: T[]): (T & { translationError: boolean })[] {
  const covered = new Set<string>();
  for (const row of rows) {
    const ids = row.translation_group;
    if (row.chinese && ids?.length && ids[0] === row.id) {
      for (const id of ids.slice(1)) covered.add(id);
    }
  }
  return rows.map((row) => ({
    ...row,
    translationError: !row.chinese && !covered.has(row.id),
  }));
}

/** Group the display only. All original fragments remain stored unchanged. */
export function displaySegments<
  T extends {
    id: string;
    english: string;
    chinese: string;
    translation_group?: string[];
  },
>(rows: T[]): T[] {
  const byId = new Map(rows.map((r) => [r.id, r]));
  const covered = new Set<string>();
  for (const row of rows) {
    const ids = row.translation_group;
    if (ids?.[0] === row.id && ids.every((id) => byId.has(id)))
      for (const id of ids.slice(1)) covered.add(id);
  }
  return rows
    .filter((r) => !covered.has(r.id))
    .map((row) => {
      const ids = row.translation_group;
      if (!ids?.length || ids[0] !== row.id || !ids.every((id) => byId.has(id)))
        return row;
      return {
        ...row,
        english: joinEnglishFragments(ids.map((id) => byId.get(id)!.english)),
      };
    });
}
