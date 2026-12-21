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

export type FidelityIssueCode =
  | "untranslated_passthrough"
  | "missing_numeric_token"
  | "severe_truncation"
  | "duplicate_adjacent_passage";

export type FidelityIssue = {
  code: FidelityIssueCode;
  groupIndex: number;
  ids: string[];
  detail: string;
};

const CJK_CHAR_RE = /[\u4e00-\u9fff]/g;
const FILLER_RE = /\b(?:uh|um|erm|you know|i mean)\b/gi;
const DUP_STRIP_RE = /[\s\u3000，。！？、；：“”‘’（）《》【】,.!?;:'"()[\]{}\-—…·]/g;

const SUPERSCRIPT_SUBSCRIPT_MAP: Record<string, string> = {
  "⁰": "0",
  "¹": "1",
  "²": "2",
  "³": "3",
  "⁴": "4",
  "⁵": "5",
  "⁶": "6",
  "⁷": "7",
  "⁸": "8",
  "⁹": "9",
  "₀": "0",
  "₁": "1",
  "₂": "2",
  "₃": "3",
  "₄": "4",
  "₅": "5",
  "₆": "6",
  "₇": "7",
  "₈": "8",
  "₉": "9",
};

const CHINESE_DIGIT_PATTERN: Record<number, string> = {
  0: "[零〇]",
  1: "[一壹]",
  2: "[二两俩贰]",
  3: "[三叁]",
  4: "[四肆]",
  5: "[五伍]",
  6: "[六陆]",
  7: "[七柒]",
  8: "[八捌]",
  9: "[九玖]",
};

function normalizeDigitsForFidelity(text: string): string {
  return text
    .replace(/[０-９]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    .replace(/[⁰¹²³⁴⁵⁶⁷⁸⁹₀₁₂₃₄₅₆₇₈₉]/g, (ch) => SUPERSCRIPT_SUBSCRIPT_MAP[ch] ?? ch);
}

function stripFormulasAndCode(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`[^`]+`/g, " ")
    .replace(/\$\$[\s\S]*?\$\$/g, " ")
    .replace(/\$[^$\n]+\$/g, " ")
    .replace(/\\\([\s\S]*?\\\)/g, " ")
    .replace(/\\\[[\s\S]*?\\\]/g, " ")
    .replace(/\b[OΘΩ]\([^)]+\)/g, " ")
    .replace(/\b[a-zA-Z]\([a-zA-Z0-9,\s+-]+\)/g, " ")
    .replace(/\b[A-Z]{2,6}\d*\b/g, " ");
}

function hasChineseNumeral(translation: string, rawToken: string): boolean {
  if (!/^\d+$/.test(rawToken)) return false;
  const n = Number(rawToken);
  if (!Number.isSafeInteger(n) || n < 0) return false;
  if (n <= 9) return new RegExp(CHINESE_DIGIT_PATTERN[n]).test(translation);
  if (n === 10) return /[十拾]/.test(translation);
  if (n < 20) {
    return new RegExp(`[一壹]?[十拾]${CHINESE_DIGIT_PATTERN[n % 10]}`).test(
      translation,
    );
  }
  if (n < 100) {
    const tens = Math.floor(n / 10);
    const ones = n % 10;
    const onesPattern = ones === 0 ? "" : CHINESE_DIGIT_PATTERN[ones];
    return new RegExp(
      `${CHINESE_DIGIT_PATTERN[tens]}[十拾]${onesPattern}`,
    ).test(translation);
  }
  if (n === 100) return /[一壹]?百/.test(translation);
  if (n === 1000) return /[一壹]?千/.test(translation);
  if (n === 10000) return /[一壹]?万/.test(translation);
  if (n === 1000000) return /(?:100|[一壹]?百)万/.test(translation);
  if (n > 10000 && n % 10000 === 0) {
    const wan = n / 10000;
    if (translation.includes(`${wan}万`)) return true;
    if (wan <= 99 && hasChineseNumeral(translation, String(wan)) && translation.includes("万"))
      return true;
  }
  return false;
}

function extractNumericTokens(text: string): string[] {
  const matches = text.match(/(?<![a-zA-Z_])\d+(?:,\d{3})*(?:\.\d+)?/g);
  if (!matches) return [];
  return [...new Set(matches.map((token) => token.replace(/,/g, "")))];
}

function hasCommonSubstring(a: string, b: string, minLen: number): string | null {
  if (a.length < minLen || b.length < minLen) return null;
  const seen = new Set<string>();
  for (let i = 0; i <= a.length - minLen; i++) {
    seen.add(a.slice(i, i + minLen));
  }
  for (let j = 0; j <= b.length - minLen; j++) {
    const slice = b.slice(j, j + minLen);
    if (seen.has(slice)) return slice;
  }
  return null;
}

/**
 * Deterministic fidelity validator run alongside validateGroups().
 * Conservative thresholds avoid false positives on math equations, code snippets,
 * and technical acronyms (e.g. O(n log n), HTTP 502).
 */
export function checkTranslationFidelity(
  fragments: Fragment[],
  groups: TranslationGroup[],
): FidelityIssue[] {
  const byId = new Map(fragments.map((f) => [f.id, f.text]));
  const issues: FidelityIssue[] = [];
  const normalizedAdjacent: Array<{ chinese: string; english: string }> = [];

  for (let idx = 0; idx < groups.length; idx++) {
    const group = groups[idx];
    const sourceEnglish = group.ids
      .map((id) => byId.get(id) ?? "")
      .join(" ")
      .trim();
    const translation = group.translation.trim();

    if (sourceEnglish) {
      // 1. Untranslated English passthrough check (on non-formula, non-code text)
      const sourceProse = stripFormulasAndCode(sourceEnglish);
      const sourceWords = sourceProse.match(/[a-zA-Z]{2,}/g) ?? [];
      const sourceAlphaChars = sourceWords.reduce((n, w) => n + w.length, 0);

      if (sourceWords.length >= 4 && sourceAlphaChars >= 20) {
        const cleanedTranslation = stripFormulasAndCode(translation);
        const cjkCount = (cleanedTranslation.match(CJK_CHAR_RE) ?? []).length;
        const asciiWords = cleanedTranslation.match(/[a-zA-Z]{2,}/g) ?? [];
        const asciiWordChars = asciiWords.reduce((n, w) => n + w.length, 0);
        const ratio =
          asciiWordChars + cjkCount * 2 > 0
            ? asciiWordChars / (asciiWordChars + cjkCount * 2)
            : 0;
        if (
          (cjkCount === 0 && (asciiWords.length >= 4 || asciiWordChars >= 20)) ||
          (asciiWords.length >= 6 && asciiWordChars >= 24 && ratio > 0.72)
        ) {
          issues.push({
            code: "untranslated_passthrough",
            groupIndex: idx,
            ids: group.ids,
            detail: "Translation contains mostly untranslated English prose.",
          });
        }
      }

      // 2. Missing numeric / equation tokens check
      const numericTokens = extractNumericTokens(sourceEnglish);
      if (numericTokens.length > 0) {
        const normalizedTrans = normalizeDigitsForFidelity(translation);
        const transNoCommas = normalizedTrans.replace(/(?<=\d),(?=\d{3})/g, "");
        const missing = numericTokens.filter(
          (token) =>
            !transNoCommas.includes(token) &&
            !hasChineseNumeral(normalizedTrans, token),
        );
        if (missing.length > 0) {
          issues.push({
            code: "missing_numeric_token",
            groupIndex: idx,
            ids: group.ids,
            detail: `Missing numeric token(s): ${missing.join(", ")}`,
          });
        }
      }

      // 3. Severe length-ratio truncation check
      const effectiveSource = sourceEnglish
        .replace(FILLER_RE, " ")
        .replace(/\s+/g, " ")
        .trim();
      const effectiveTransLen = translation.replace(/\s+/g, "").length;
      if (
        effectiveSource.length >= 60 &&
        effectiveTransLen < Math.max(6, effectiveSource.length * 0.1)
      ) {
        issues.push({
          code: "severe_truncation",
          groupIndex: idx,
          ids: group.ids,
          detail: `Translation length (${effectiveTransLen}) is severely truncated relative to source (${effectiveSource.length}).`,
        });
      }
    }

    // 4. Duplicated long substrings across adjacent groups
    const normChinese = translation.replace(DUP_STRIP_RE, "");
    const normEnglish = sourceEnglish.toLowerCase().replace(DUP_STRIP_RE, "");
    if (idx > 0) {
      const prev = normalizedAdjacent[idx - 1];
      const dupChinese = hasCommonSubstring(prev.chinese, normChinese, 18);
      if (dupChinese) {
        const dupEnglish = hasCommonSubstring(prev.english, normEnglish, 35);
        if (!dupEnglish) {
          issues.push({
            code: "duplicate_adjacent_passage",
            groupIndex: idx,
            ids: group.ids,
            detail: `Duplicated passage across adjacent groups: "${dupChinese}"`,
          });
        }
      }
    }
    normalizedAdjacent.push({ chinese: normChinese, english: normEnglish });
  }

  return issues;
}

/** Throws if any deterministic fidelity check fails for the translated groups. */
export function validateTranslationFidelity(
  fragments: Fragment[],
  groups: TranslationGroup[],
): void {
  const issues = checkTranslationFidelity(fragments, groups);
  if (issues.length > 0) {
    throw new Error(
      `译文保真校验未通过：${issues.map((i) => i.code).join(", ")}`,
    );
  }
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
        english: ids.map((id) => byId.get(id)!.english).join(" "),
      };
    });
}
