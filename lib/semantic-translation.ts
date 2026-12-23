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

const NO_SPACE_AFTER = /[-([“‘\s]$/;
const NO_SPACE_BEFORE =
  /^(?:[,;:?!)\]\s%”’]|\.(?!\d)|-[a-z]|['’](?:s|t|re|ve|ll|d|m)\b|n['’]t\b)/i;
const LEADING_DECIMAL = /^\.\d/;
const TRAILING_DIGIT = /\d$/;

/** Join grouped English fragments cleanly across hyphens, brackets, punctuation, quotes, and contractions. */
export function joinEnglishFragments(parts: string[]): string {
  let out = "";
  let quoteOpen = false;
  for (const part of parts) {
    if (!part) continue;
    if (!out) {
      out = part;
    } else {
      const noSpaceAfterQuote = quoteOpen && out.endsWith('"');
      const noSpaceBeforeQuote = quoteOpen && part.startsWith('"');
      const isSplitDecimal =
        TRAILING_DIGIT.test(out) && LEADING_DECIMAL.test(part);
      if (
        NO_SPACE_AFTER.test(out) ||
        NO_SPACE_BEFORE.test(part) ||
        noSpaceAfterQuote ||
        noSpaceBeforeQuote ||
        isSplitDecimal
      ) {
        out += part;
      } else {
        out += " " + part;
      }
    }
    for (let i = 0; i < part.length; i++) {
      if (part.charCodeAt(i) === 34) quoteOpen = !quoteOpen;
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

const CN_DIGIT_VALUES: Record<string, number> = {
  零: 0,
  〇: 0,
  一: 1,
  壹: 1,
  二: 2,
  两: 2,
  兩: 2,
  俩: 2,
  贰: 2,
  貳: 2,
  三: 3,
  叁: 3,
  參: 3,
  四: 4,
  肆: 4,
  五: 5,
  伍: 5,
  六: 6,
  陆: 6,
  陸: 6,
  七: 7,
  柒: 7,
  八: 8,
  捌: 8,
  九: 9,
  玖: 9,
};

const CN_SMALL_UNITS: Record<string, number> = {
  十: 10,
  拾: 10,
  百: 100,
  佰: 100,
  千: 1000,
  仟: 1000,
};

const CN_LARGE_UNITS: Record<string, number> = {
  万: 1e4,
  萬: 1e4,
  亿: 1e8,
  億: 1e8,
};

const MIXED_CN_SCALES: Record<string, number> = {
  百: 100,
  佰: 100,
  千: 1000,
  仟: 1000,
  万: 1e4,
  萬: 1e4,
  百万: 1e6,
  百萬: 1e6,
  千万: 1e7,
  千萬: 1e7,
  亿: 1e8,
  億: 1e8,
  万亿: 1e12,
  萬億: 1e12,
};

const ENGLISH_SCALE_MULTIPLIERS: Record<string, number> = {
  hundred: 100,
  thousand: 1e3,
  million: 1e6,
  billion: 1e9,
  trillion: 1e12,
};

const CN_DIGIT_CLASS = "零〇一壹二两兩俩贰貳三叁參四肆五伍六陆陸七柒八捌九玖";
const CN_UNIT_CLASS = "十拾百佰千仟万萬亿億";
const CN_INT_CLASS = `${CN_DIGIT_CLASS}${CN_UNIT_CLASS}`;

const CN_FRACTION_RE = new RegExp(
  `([${CN_INT_CLASS}]+|(?:\\d{1,3}(?:,\\d{3})+(?!\\d)|\\d+)(?:\\.\\d+)?)分之([${CN_INT_CLASS}]+(?:[点點][${CN_DIGIT_CLASS}]+)?|(?:\\d{1,3}(?:,\\d{3})+(?!\\d)|\\d+)(?:\\.\\d+)?)`,
  "g",
);

const CN_METRIC_UNIT_PATTERN =
  "(?:千兆(?:字节|比特|赫兹?|瓦时?|帕斯卡?|焦耳?|电子伏特?|欧姆?|伏安?|伏特?|安培?|牛顿?)|千(?:瓦时?|伏安?|伏特?|赫兹?|焦耳?|帕斯卡?|卡路里?|卡|字节|比特|牛顿?|欧姆?|安培?|电子伏特?|摩尔|米|克|升|吨)|百(?:帕斯卡?|帕|升|克))";

const CN_METRIC_UNIT_START_RE = new RegExp(`^${CN_METRIC_UNIT_PATTERN}`);

const ARABIC_WITH_CN_METRIC_UNIT_RE = new RegExp(
  `(?<![a-zA-Z0-9_.])((?:\\d{1,3}(?:,\\d{3})+(?!\\d)|\\d+)(?:\\.\\d+)?)\\s*${CN_METRIC_UNIT_PATTERN}`,
  "g",
);

const TRANSLATION_ENGLISH_SCALE_RE =
  /(?<![a-zA-Z0-9_.])((?:\d{1,3}(?:,\d{3})+(?!\d)|\d+)(?:\.\d+)?)\s+(hundred|thousand|million|billion|trillion)\b/gi;

const MIXED_SCALE_RE =
  /(?<![a-zA-Z0-9_.])(?:\d{1,3}(?:,\d{3})+(?!\d)|\d+)(?:\.\d+)?\s*(万亿|萬億|百万|百萬|千万|千萬|[百佰千仟万萬亿億])/g;

const ARABIC_NUMBER_RE =
  /(?<![a-zA-Z0-9_.])(?:\d{1,3}(?:,\d{3})+(?!\d)|\d+)(?:\.\d+)?(?!\.\d)(?![a-zA-Z]*[_\d])(?![xX][0-9a-fA-F]+\b)|(?<![a-zA-Z0-9_])\.\d+(?!\.\d)(?![a-zA-Z]*[_\d])/g;

const CN_NUMERAL_RE = new RegExp(
  `(?:[${CN_INT_CLASS}]+(?:[点點][${CN_DIGIT_CLASS}]+[万萬亿億]?)?|[点點][${CN_DIGIT_CLASS}]+[万萬亿億]?)`,
  "g",
);

const AMBIGUOUS_CN_NUMERIC_RE =
  /(?:一半|半数|半个|个半|倍半|[一二两三四五六七八九十百千万]半|[零一二两三四五六七八九十百千万][个年天月周倍]半|[一二两三四五六七八九十]成(?![功立为长本果员分熟绩交])|[\d一二两三四五六七八九十百千万](?:兆(?!(?:字节|比特|赫|瓦|帕|焦|电子伏|欧|伏|安|牛|吨|克))|京)|[廿卅])/;

const SOURCE_NUMERIC_RE =
  /(?<![a-zA-Z0-9_.])(?:\d{1,3}(?:,\d{3})+(?!\d)|\d+)(?:\.\d+)?(?!\.\d)(?![a-zA-Z]*[_\d])(?![xX][0-9a-fA-F]+\b)(?:\s+(hundred|thousand|million|billion|trillion)\b)?/gi;

function normalizeFullWidthDigits(text: string): string {
  return text
    .replace(/[０-９]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    .replace(/(?<=\d)．(?=\d)/g, ".")
    .replace(/(?<=\d)，(?=\d{3}(?!\d))/g, ",");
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

function numbersEqual(a: number, b: number): boolean {
  if (a === b) return true;
  if (!Number.isFinite(a) || !Number.isFinite(b)) return false;
  if (a === 0 || b === 0) return false;
  return Math.abs(a - b) <= 1e-9 * Math.max(Math.abs(a), Math.abs(b));
}

function parseChineseInteger(expr: string): number | null {
  if (!expr) return null;

  const hasUnit = [...expr].some(
    (ch) => ch in CN_SMALL_UNITS || ch in CN_LARGE_UNITS,
  );
  if (!hasUnit) {
    if (expr.length === 1) {
      return expr in CN_DIGIT_VALUES ? CN_DIGIT_VALUES[expr] : null;
    }
    // Pure digit-by-digit sequence (e.g. year 二零二四 -> 2024).
    // Reject colloquial approximate pairs like 一两/两三/三五 so they are not treated as 12/23/35.
    if (/[两兩俩]/.test(expr)) return null;
    if (expr.length < 3 && !/[零〇]/.test(expr)) return null;
    let digits = "";
    for (const ch of expr) {
      if (!(ch in CN_DIGIT_VALUES)) return null;
      digits += String(CN_DIGIT_VALUES[ch]);
    }
    return Number(digits);
  }

  let total = 0;
  let section = 0;
  let currentDigit: number | null = null;
  let lastSmallUnit = 0;
  let lastLargeUnit = 0;
  let hadZero = false;

  for (const ch of expr) {
    if (ch === "零" || ch === "〇") {
      if (currentDigit !== null) return null;
      hadZero = true;
      continue;
    }
    if (ch in CN_DIGIT_VALUES) {
      if (currentDigit !== null) return null;
      currentDigit = CN_DIGIT_VALUES[ch];
      continue;
    }
    if (ch in CN_SMALL_UNITS) {
      const unit = CN_SMALL_UNITS[ch];
      if (lastSmallUnit > 0 && unit >= lastSmallUnit) return null;
      let digit: number;
      if (currentDigit !== null) {
        digit = currentDigit;
      } else if (unit === 10 && section === 0 && !hadZero) {
        digit = 1;
      } else if ((unit === 100 || unit === 1000) && expr.length === 1) {
        digit = 1;
      } else {
        return null;
      }
      section += digit * unit;
      currentDigit = null;
      lastSmallUnit = unit;
      hadZero = false;
      continue;
    }
    if (ch in CN_LARGE_UNITS) {
      const unit = CN_LARGE_UNITS[ch];
      if (currentDigit !== null) {
        section += currentDigit;
        currentDigit = null;
      }
      if (section === 0) {
        if (total === 0 && !hadZero) {
          section = 1;
        } else if (unit === 1e8 && total > 0 && lastLargeUnit === 1e4) {
          total *= unit;
          lastSmallUnit = 0;
          lastLargeUnit = unit;
          hadZero = false;
          continue;
        } else {
          return null;
        }
      }
      total += section * unit;
      section = 0;
      lastSmallUnit = 0;
      lastLargeUnit = unit;
      hadZero = false;
      continue;
    }
    return null;
  }

  if (currentDigit !== null) {
    if (!hadZero && lastSmallUnit >= 100) {
      section += currentDigit * (lastSmallUnit / 10);
    } else if (
      !hadZero &&
      lastSmallUnit === 0 &&
      section === 0 &&
      lastLargeUnit >= 1e4
    ) {
      section += currentDigit * (lastLargeUnit / 10);
    } else {
      section += currentDigit;
    }
  }

  return total + section;
}

function parseChineseNumeral(expr: string): number | null {
  if (!expr) return null;
  const parts = expr.split(/[点點]/);
  if (parts.length > 2) return null;
  if (parts.length === 1) return parseChineseInteger(parts[0]);

  const [intPart, fracRaw] = parts;
  let fracPart = fracRaw;
  let scale = 1;
  if (fracPart.length > 1) {
    const tail = fracPart[fracPart.length - 1];
    if (tail in CN_LARGE_UNITS) {
      scale = CN_LARGE_UNITS[tail];
      fracPart = fracPart.slice(0, -1);
    }
  }
  if (!fracPart) return null;

  let fracDigits = "";
  for (const ch of fracPart) {
    if (!(ch in CN_DIGIT_VALUES)) return null;
    fracDigits += String(CN_DIGIT_VALUES[ch]);
  }

  const intVal = intPart ? parseChineseInteger(intPart) : 0;
  if (intVal === null) return null;

  const value = Number(`${intVal}.${fracDigits}`) * scale;
  return Number.isFinite(value) ? value : null;
}

function parseArabicOrChineseToken(raw: string): number | null {
  if (/^\d/.test(raw)) {
    const value = Number(raw.replace(/,/g, ""));
    return Number.isFinite(value) ? value : null;
  }
  return parseChineseNumeral(raw);
}

type SourceNumericExpectation = {
  raw: string;
  acceptedValues: number[];
};

function extractSourceNumericExpectations(
  text: string,
): SourceNumericExpectation[] {
  const results: SourceNumericExpectation[] = [];
  const seen = new Set<string>();
  const normalized = normalizeFullWidthDigits(text);

  for (const match of normalized.matchAll(SOURCE_NUMERIC_RE)) {
    const full = match[0];
    const scaleWord = match[1]?.toLowerCase();
    const numStr = full.split(/\s+/)[0].replace(/,/g, "");
    const baseVal = Number(numStr);
    if (!Number.isFinite(baseVal)) continue;

    const acceptedValues =
      scaleWord && scaleWord in ENGLISH_SCALE_MULTIPLIERS
        ? [baseVal * ENGLISH_SCALE_MULTIPLIERS[scaleWord]]
        : [baseVal];

    const key = acceptedValues.join("|");
    if (!seen.has(key)) {
      seen.add(key);
      results.push({ raw: full, acceptedValues });
    }
  }

  return results;
}

type TranslationNumericExtraction = {
  values: number[];
  hasAmbiguousChineseNumeric: boolean;
};

function extractTranslationNumbers(text: string): TranslationNumericExtraction {
  const values: number[] = [];
  let hasAmbiguousChineseNumeric = AMBIGUOUS_CN_NUMERIC_RE.test(text);

  // 1. Extract Unicode superscript and subscript digit runs as standalone numbers (e.g. x² -> 2, a₁₂ -> 12)
  let remaining = text
    .replace(/[⁰¹²³⁴⁵⁶⁷⁸⁹]+/g, (run) => {
      const digits = [...run]
        .map((ch) => SUPERSCRIPT_SUBSCRIPT_MAP[ch] ?? ch)
        .join("");
      const val = Number(digits);
      if (Number.isFinite(val)) values.push(val);
      return " ";
    })
    .replace(/[₀₁₂₃₄₅₆₇₈₉]+/g, (run) => {
      const digits = [...run]
        .map((ch) => SUPERSCRIPT_SUBSCRIPT_MAP[ch] ?? ch)
        .join("");
      const val = Number(digits);
      if (Number.isFinite(val)) values.push(val);
      return " ";
    });

  remaining = normalizeFullWidthDigits(remaining);

  // 2. Extract Chinese fraction / percentage expressions (e.g. 百分之零点五 -> 0.5 & 0.005, 四分之一 -> 4, 1, 0.25)
  remaining = remaining.replace(
    CN_FRACTION_RE,
    (_full, denomRaw: string, numerRaw: string) => {
      const denom = parseArabicOrChineseToken(denomRaw);
      const numer = parseArabicOrChineseToken(numerRaw);
      if (denom === null || numer === null || denom === 0) {
        hasAmbiguousChineseNumeric = true;
        return " ";
      }
      values.push(numer);
      values.push(numer / denom);
      // For percentages/per-mille/per-myriad (百分之/千分之/万分之), avoid emitting the denominator itself as a standalone value.
      const isScalePrefix =
        denomRaw === "百" ||
        denomRaw === "一百" ||
        denomRaw === "千" ||
        denomRaw === "一千" ||
        denomRaw === "万" ||
        denomRaw === "一万";
      if (!isScalePrefix) {
        values.push(denom);
      }
      return " ";
    },
  );

  // 3a. Extract Arabic numbers followed by Chinese metric/SI units (e.g. 2千米 -> 2, 5千瓦 -> 5, 1013百帕 -> 1013)
  // before MIXED_SCALE_RE so unit prefixes like 千/百 are not treated as numeric scale multipliers.
  remaining = remaining.replace(
    ARABIC_WITH_CN_METRIC_UNIT_RE,
    (_full, numPart: string) => {
      const val = Number(numPart.replace(/,/g, ""));
      if (Number.isFinite(val)) values.push(val);
      return " ";
    },
  );

  // 3b. Extract Arabic numbers with explicit English scale words (e.g. 2 million -> 2000000)
  remaining = remaining.replace(
    TRANSLATION_ENGLISH_SCALE_RE,
    (_full, numPart: string, scaleWord: string) => {
      const base = Number(numPart.replace(/,/g, ""));
      const mult = ENGLISH_SCALE_MULTIPLIERS[scaleWord.toLowerCase()];
      if (Number.isFinite(base) && mult) {
        values.push(base * mult);
      }
      return " ";
    },
  );

  // 3c. Extract mixed Arabic + Chinese scale expressions (e.g. 1.2万 -> 12000, 200万 -> 2000000)
  remaining = remaining.replace(
    MIXED_SCALE_RE,
    (full, scaleUnit: string) => {
      const numPart = full.slice(0, full.length - scaleUnit.length).trim();
      const base = Number(numPart.replace(/,/g, ""));
      const mult = MIXED_CN_SCALES[scaleUnit];
      if (Number.isFinite(base) && mult) {
        values.push(base * mult);
      }
      return " ";
    },
  );

  // 4. Extract complete Arabic numeric values (exact tokens, skipping embedded identifiers)
  remaining = remaining.replace(ARABIC_NUMBER_RE, (match) => {
    const val = Number(match.replace(/,/g, ""));
    if (Number.isFinite(val)) values.push(val);
    return " ";
  });

  // 5. Extract Chinese place-value and decimal numerals (e.g. 两百 -> 200, 一千二百 -> 1200, 零点五 -> 0.5)
  for (const match of remaining.matchAll(CN_NUMERAL_RE)) {
    const token = match[0];
    const index = match.index ?? 0;
    const tailFromLastChar = remaining.slice(index + token.length - 1);
    if (CN_METRIC_UNIT_START_RE.test(tailFromLastChar)) {
      const prefix = token.slice(0, -1);
      if (!prefix) {
        continue;
      }
      const prefixVal = parseChineseNumeral(prefix);
      const fullVal = parseChineseNumeral(token);
      if (prefixVal !== null) values.push(prefixVal);
      if (fullVal !== null) values.push(fullVal);
      if (prefixVal === null && fullVal === null) {
        hasAmbiguousChineseNumeric = true;
      }
      continue;
    }

    const parsed = parseChineseNumeral(token);
    if (parsed !== null) {
      values.push(parsed);
    } else {
      hasAmbiguousChineseNumeric = true;
    }
  }

  return { values, hasAmbiguousChineseNumeric };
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
    const sourceEnglish = joinEnglishFragments(
      group.ids.map((id) => byId.get(id) ?? ""),
    ).trim();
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

      // 2. Missing numeric / equation tokens check (exact numeric value comparison)
      const numericExpectations = extractSourceNumericExpectations(sourceEnglish);
      if (numericExpectations.length > 0) {
        const { values: transValues, hasAmbiguousChineseNumeric } =
          extractTranslationNumbers(translation);
        const missing = numericExpectations.filter(
          (expected) =>
            !expected.acceptedValues.some((target) =>
              transValues.some((actual) => numbersEqual(actual, target)),
            ),
        );
        if (missing.length > 0 && !hasAmbiguousChineseNumeric) {
          issues.push({
            code: "missing_numeric_token",
            groupIndex: idx,
            ids: group.ids,
            detail: `Missing numeric token(s): ${missing.map((m) => m.raw).join(", ")}`,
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
      english: joinEnglishFragments(englishParts),
    };
    groupedRowCache.set(row, { members, englishParts, result: grouped });
    result.push(grouped);
  }
  return result;
}
