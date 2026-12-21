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

type GroupedCacheEntry = {
  members: object[];
  englishParts: string[];
  result: object;
};

const groupedRowCache = new WeakMap<object, GroupedCacheEntry>();

/** Group the display only. All original fragments remain stored unchanged. */
export function displaySegments<
  T extends {
    id: string;
    english: string;
    chinese: string;
    translation_group?: string[];
  },
>(rows: T[]): T[] {
  const byId = new Map<string, T>();
  for (let i = 0; i < rows.length; i++) {
    byId.set(rows[i].id, rows[i]);
  }
  const covered = new Set<string>();
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const ids = row.translation_group;
    if (!ids?.length || ids[0] !== row.id) continue;
    let allPresent = true;
    for (let k = 0; k < ids.length; k++) {
      if (!byId.has(ids[k])) {
        allPresent = false;
        break;
      }
    }
    if (allPresent) {
      for (let k = 1; k < ids.length; k++) covered.add(ids[k]);
    }
  }
  const result: T[] = [];
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (covered.has(row.id)) continue;
    const ids = row.translation_group;
    if (!ids?.length || ids[0] !== row.id) {
      result.push(row);
      continue;
    }
    if (ids.length === 1 && byId.get(ids[0]) === row) {
      result.push(row);
      continue;
    }
    const members: T[] = [];
    let allPresent = true;
    for (let k = 0; k < ids.length; k++) {
      const member = byId.get(ids[k]);
      if (!member) {
        allPresent = false;
        break;
      }
      members.push(member);
    }
    if (!allPresent) {
      result.push(row);
      continue;
    }
    const cached = groupedRowCache.get(row);
    if (cached && cached.members.length === members.length) {
      let unchanged = true;
      for (let k = 0; k < members.length; k++) {
        if (
          cached.members[k] !== members[k] ||
          cached.englishParts[k] !== members[k].english
        ) {
          unchanged = false;
          break;
        }
      }
      if (unchanged) {
        result.push(cached.result as T);
        continue;
      }
    }
    const englishParts = members.map((m) => m.english);
    const grouped: T = {
      ...row,
      english: englishParts.join(" "),
    };
    groupedRowCache.set(row, { members, englishParts, result: grouped });
    result.push(grouped);
  }
  return result;
}
