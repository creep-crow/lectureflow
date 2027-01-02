export type Fragment = { id: string; text: string; speaker?: string | null };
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
    let groupSpeaker: string | null = null;
    for (let i = 0; i < group.ids.length; i++) {
      const id = group.ids[i];
      const fragment = fragments[consumed];
      if (fragment?.id !== id)
        throw new Error("断句结果遗漏或重复了原文，请重试。");
      const fragSpeaker = fragment.speaker ?? "";
      if (i === 0) {
        groupSpeaker = fragSpeaker;
      } else if (fragSpeaker !== groupSpeaker) {
        throw new Error("翻译分组不能跨发言人合并。");
      }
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
const TRAILING_DECIMAL_DOT = /(?:^|[\s\d])\.$/;
const LEADING_DIGIT = /^\d/;
const BARE_NUMBERED_LIST_MARKER = /(?:^|\n)\s*[1-9]\d*\.$/;
const TRAILING_REFERENCE_MARKER =
  /\b(?:section|chapter|step|part|figure|fig\.?|table|equation|eq\.?|page|lesson|module|item|question|problem|example|slide|theorem|lemma|appendix|exercise|lecture|week|day|phase|stage)\s+\d+\.$/i;
const TRAILING_THOUSANDS_COMMA = /(?:^|[^\d,.])[1-9]\d{0,2}(?:,\d{3})*,$/;
const LEADING_THOUSANDS_GROUP = /^\d{3}(?!\d)/;
const TRAILING_WORD_APOSTROPHE = /\w['’]$/;
const LEADING_CONTRACTION_SUFFIX = /^(?:t|s|re|ve|ll|d|m)\b/i;

/** Determine whether two adjacent non-empty English fragments should join without an inserted space. */
export function shouldJoinEnglishBoundary(
  prev: string,
  next: string,
  quoteOpen: boolean,
): boolean {
  const noSpaceAfterQuote = quoteOpen && prev.endsWith('"');
  const noSpaceBeforeQuote = quoteOpen && next.startsWith('"');
  const isSplitDecimal =
    TRAILING_DIGIT.test(prev) && LEADING_DECIMAL.test(next);
  const isSplitTrailingDecimal =
    TRAILING_DECIMAL_DOT.test(prev) &&
    LEADING_DIGIT.test(next) &&
    !BARE_NUMBERED_LIST_MARKER.test(prev) &&
    !TRAILING_REFERENCE_MARKER.test(prev);
  const isSplitThousandsComma =
    TRAILING_THOUSANDS_COMMA.test(prev) && LEADING_THOUSANDS_GROUP.test(next);
  const isSplitPostApostropheContraction =
    TRAILING_WORD_APOSTROPHE.test(prev) &&
    LEADING_CONTRACTION_SUFFIX.test(next);
  return (
    NO_SPACE_AFTER.test(prev) ||
    NO_SPACE_BEFORE.test(next) ||
    noSpaceAfterQuote ||
    noSpaceBeforeQuote ||
    isSplitDecimal ||
    isSplitTrailingDecimal ||
    isSplitThousandsComma ||
    isSplitPostApostropheContraction
  );
}

/** Join grouped English fragments cleanly across hyphens, brackets, punctuation, quotes, and contractions. */
export function joinEnglishFragments(parts: string[]): string {
  let out = "";
  let quoteOpen = false;
  for (const part of parts) {
    if (!part) continue;
    if (!out) {
      out = part;
    } else if (shouldJoinEnglishBoundary(out, part, quoteOpen)) {
      out += part;
    } else {
      out += " " + part;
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
    if (ids?.length && ids[0] === row.id) {
      for (const id of ids.slice(1)) covered.add(id);
    }
  }
  return rows.map((row) => ({
    ...row,
    translationError: !row.chinese.trim() && !covered.has(row.id),
  }));
}

export type FidelityIssueCode =
  | "untranslated_passthrough"
  | "missing_numeric_token"
  | "severe_truncation"
  | "duplicate_adjacent_passage"
  | "negation_polarity_loss"
  | "unit_mismatch";

export type FidelityIssue = {
  code: FidelityIssueCode;
  groupIndex: number;
  ids: string[];
  detail: string;
};

const CJK_CHAR_RE = /[\u4e00-\u9fff]/g;
const FILLER_RE = /\b(?:uh|um|erm|you know|i mean)\b/gi;
const DUP_STRIP_RE = /[\s\u3000，。！？、；：“”‘’（）《》【】,.!?;:'"()[\]{}\-—…·]/g;

const EN_NEGATION_CUE_RE =
  /\b(?:not|never|cannot|can['’]t|don['’]t|doesn['’]t|didn['’]t|won['’]t|wouldn['’]t|shouldn['’]t|couldn['’]t|mustn['’]t|isn['’]t|aren['’]t|wasn['’]t|weren['’]t|hasn['’]t|haven['’]t|hadn['’]t|needn['’]t|ain['’]t|neither|nor|nobody|nothing|nowhere|none|without)\b|\bno\b(?!\s*\.\s*\d)/i;

const EN_NOT_ONLY_BUT_RE = /\bnot\s+only\b(?=[^.!?]*\bbut\b)/gi;

const EN_CHEMICAL_NO_PATTERNS: readonly RegExp[] = [
  /\(\s*NO\s*\)/g,
  /\b(?:nitric\s+oxide|nitrogen\s+(?:mon)?oxide)\s+NO\b/g,
  /(?<=\b(?:concentrations?|levels?|amounts?|presence|production|release|synthesis|formation|oxidation|reduction|emissions?|pressure|flux|diffusion|solubility|binding|molecules?|radicals?|moles?|grams?)\s+of\s+)NO\b/g,
  /\bNO(?=\s*(?:\+|->|→|⇌|↔|⇄|,\s*(?:NO2|NO₂|N2O|N₂O|O2|O₂|O3|O₃|CO2|CO₂|CO|SO2|SO₂|H2O|H₂O|NH3|NH₃|CH4|CH₄)\b))/g,
  /\bNO(?=\s+(?:reacts?|oxidizes?|reduces?|diffuses?|dilates?|vasodilates?|dissolves?|decomposes?|binds)\b)/g,
  /(?<=\b(?:of|from|with|to|into|as|produces?|producing|produced|forms?|forming|formed|generates?|generating|generated|releases?|releasing|released|emits?|emitting|emitted|synthesizes?|synthesizing|synthesized|oxidizes?|reduces?|converts?|detects?|measures?|contains?|containing)\s+)NO(?=$|[\s.,;:!?)]*(?:$|[.,;:!?)]|\b(?:and|or|in|at|by|for|with|from|to|into|as|on|via|under|during|when|where|which|that)\b))/g,
];

const EN_CHEMICAL_NO_CONTEXT_CASE_SENSITIVE_RE =
  /\b(?:NO2|NO₂|N2O|N₂O|NOx|NOₓ|O2|O₂|O3|O₃|CO2|CO₂|SO2|SO₂|H2O|H₂O|NH3|NH₃|CH4|CH₄|cGMP)\b|->|→|⇌|↔|⇄/;

const EN_CHEMICAL_NO_CONTEXT_RE =
  /\b(?:nitric\s+oxide|nitrogen\s+(?:mon)?oxide|synthase|endothelial|vasodilat\w*|hemoglobin|haemoglobin|heme|haem|guanylate|catalyst|catalytic|catalyze[ds]?|catalyse[ds]?|combustion|exhaust|photochemical|tropospheric|stratospheric|free\s+radical|pathway|signall?ing|reacts?|oxidizes?|reduces?|diffuses?|dilates?)\b/i;

const EN_CHEMICAL_NO_CONTEXTUAL_PATTERN =
  /(?<!(?:\b(?:is|are|was|were|be|been|being|has|have|had|with|without|shows?|showed|shown|finds?|found|observes?|observed|detects?|detected|causes?|produces?|produced|generates?|generated|forms?|formed|releases?|released|emits?|emitted)|['’](?:s|ve|d))\s+)\bNO(?=\s+(?:is|was|has|can|may|will|would|could|should|does|acts?|serves?|plays?|forms?|mediates?|regulates?|stimulates?|activates?|relaxes?|inhibits?|combines?|increases?|decreases?|rises?|drops?|falls?|remains?|peaks?|varies?|depends?|causes?|leads?|results?|gas|molecules?|radicals?|concentrations?|levels?|synthesis|synthase|production|release|emissions?|oxidation|reduction|signall?ing|pathways?|donors?|formation|flux|transport|sensors?|binding)\b)/g;

const EN_NO_NOUN_CUE_RE = /\bno\s+(?!\.\s*\d)[a-z][a-z-]*\b/i;

const EN_NOT_ZERO_RE =
  /\b(?:not|never|n['’]t)\s+(?:(?:be|equal\s+to|equals?|strictly|exactly|always)\s+)?(?:zero|0)\b/i;

const ZH_NEGATION_MARKER_RE =
  /不(?!同(?!意)|断|斷)|[勿毋否]|(?<![淹沉吞埋出隐隱湮])[没沒](?!收)|(?<!南|北|东|東|西|中)非(?!常|凡|洲|同|线性|線性|负|負|零)|未(?!来|來|知)|(?<![特分区區差类類级級性个個识識辨判鉴鑑告离離道送诀訣派组組种種版国國科职職])[别別](?!人|的|处|處|名|称|稱|样|樣|致|墅|针|針|字|具)|莫(?!斯科|比乌斯|尔|爾)|无(?!穷|限|尽|垠|比|线|線|损|疑)|無(?!窮|限|盡|垠|比|线|線|損|疑)|禁止|严禁|嚴禁|禁用|停用|切忌|避免|杜绝|杜絕|拒绝|拒絕|缺少|缺乏|以免|免得|免于|免於|难怪|難怪/;

const ZH_IS_ZERO_MARKER_RE = /[为為]\s*[零0０]/;

const STEM_NEGATED_MODIFIER_RULES: ReadonlyArray<{
  zhRe: RegExp;
  sourceModifierRe: RegExp;
  sourceNegatedAdjRe: RegExp;
}> = [
  {
    zhRe: /非(?:线性|線性)/,
    sourceModifierRe: /\bnon-?linear\b/i,
    sourceNegatedAdjRe:
      /\b(?:not|never|n['’]t)\s+(?:(?:strictly|always|necessarily|completely|entirely|fully|truly|purely|even)\s+)?linear\b/i,
  },
  {
    zhRe: /非[负負]/,
    sourceModifierRe: /\bnon-?negative\b/i,
    sourceNegatedAdjRe:
      /\b(?:not|never|n['’]t)\s+(?:(?:strictly|always|necessarily|completely|entirely|fully|truly|purely|even)\s+)?negative\b/i,
  },
  {
    zhRe: /非零/,
    sourceModifierRe: /\bnon-?zero\b/i,
    sourceNegatedAdjRe:
      /\b(?:not|never|n['’]t)\s+(?:(?:strictly|always|necessarily|completely|entirely|fully|truly|purely|even|equal\s+to|equals?)\s+)?(?:zero|0)\b/i,
  },
  {
    zhRe: /未知/,
    sourceModifierRe: /\bunknown\b/i,
    sourceNegatedAdjRe:
      /\b(?:not|never|n['’]t)\s+(?:(?:yet|already|still|completely|entirely|fully|always|necessarily|even)\s+)?known\b/i,
  },
  {
    zhRe: /不同/,
    sourceModifierRe: /\bdifferent\b/i,
    sourceNegatedAdjRe:
      /\b(?:not|never|n['’]t)\s+(?:(?:always|necessarily|completely|entirely|exactly|quite|even)\s+)?(?:the\s+)?same\b/i,
  },
];

function stripNonNegatingEnglishCues(text: string): string {
  let cleaned = text.replace(EN_NOT_ONLY_BUT_RE, " ");
  for (const pattern of EN_CHEMICAL_NO_PATTERNS) {
    cleaned = cleaned.replace(pattern, " ");
  }
  if (
    EN_CHEMICAL_NO_CONTEXT_CASE_SENSITIVE_RE.test(text) ||
    EN_CHEMICAL_NO_CONTEXT_RE.test(text)
  ) {
    cleaned = cleaned.replace(EN_CHEMICAL_NO_CONTEXTUAL_PATTERN, " ");
  }
  return cleaned;
}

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
  "⁺": "+",
  "⁻": "-",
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

const SIGNED_ARABIC_BODY =
  "(?:(?:(?<![a-zA-Z0-9_.)\\]])[+-])?(?:(?:\\d{1,3}(?:,\\d{3})+(?!\\d)|\\d+)(?:\\.\\d+)?|\\.\\d+)(?:[eE][+-]?\\d+)?)";

const CN_FRACTION_RE = new RegExp(
  `((?:负|負|(?<![a-zA-Z0-9_.)\\]])-)?)(?:\\s*)([${CN_INT_CLASS}]+|(?:\\d{1,3}(?:,\\d{3})+(?!\\d)|\\d+)(?:\\.\\d+)?)分之([${CN_INT_CLASS}]+(?:[点點][${CN_DIGIT_CLASS}]+)?|(?:\\d{1,3}(?:,\\d{3})+(?!\\d)|\\d+)(?:\\.\\d+)?)`,
  "g",
);

const CN_METRIC_UNIT_PATTERN =
  "(?:千兆(?:字节|比特|赫兹?|瓦时?|帕斯卡?|焦耳?|电子伏特?|欧姆?|伏安?|伏特?|安培?|牛顿?)|千(?:瓦时?|伏安?|伏特?|赫兹?|焦耳?|帕斯卡?|卡路里?|卡|字节|比特|牛顿?|欧姆?|安培?|电子伏特?|摩尔|米|克|升|吨)|百(?:帕斯卡?|帕|升|克))";

const CN_METRIC_UNIT_START_RE = new RegExp(`^${CN_METRIC_UNIT_PATTERN}`);

const ARABIC_WITH_CN_METRIC_UNIT_RE = new RegExp(
  `(?<![a-zA-Z0-9_.])((?:负|負|零下)?\\s*${SIGNED_ARABIC_BODY})\\s*${CN_METRIC_UNIT_PATTERN}`,
  "g",
);

const TRANSLATION_ENGLISH_SCALE_RE = new RegExp(
  `(?<![a-zA-Z0-9_.])((?:负|負|零下)?\\s*${SIGNED_ARABIC_BODY})\\s+(hundred|thousand|million|billion|trillion)\\b`,
  "gi",
);

const MIXED_SCALE_RE = new RegExp(
  `(?<![a-zA-Z0-9_.])((?:负|負|零下)?\\s*${SIGNED_ARABIC_BODY})\\s*(万亿|萬億|百万|百萬|千万|千萬|[百佰千仟万萬亿億])`,
  "g",
);

const SCIENTIFIC_TEN_POWER_RE =
  /(?<![a-zA-Z0-9_.])((?:负|負|零下)?\s*(?:(?<![a-zA-Z0-9_.)\]])[+-])?(?:\d+(?:\.\d+)?|\.\d+))\s*[×xX*]\s*10(?:\^([+-]?\d+)|([⁺⁻]?[⁰¹²³⁴⁵⁶⁷⁸⁹]+))/g;

const BARE_TEN_POWER_RE =
  /(?<![a-zA-Z0-9_.])((?:(?:负|負|零下)\s*)?(?:(?<![a-zA-Z0-9_.)\]])[+-])?)10(?:\^([+-]?\d+)(?!\d|\.\d)|([⁺⁻]?[⁰¹²³⁴⁵⁶⁷⁸⁹]+))(?!\.\d)/g;

const SPOKEN_CN_SCIENTIFIC_TEN_POWER_RE = new RegExp(
  `((?:(?:负|負|零下)\\s*)?(?:(?<![a-zA-Z0-9_.])(?:(?<![a-zA-Z0-9_.)\\]])[+-])?(?:\\d+(?:\\.\\d+)?|\\.\\d+)|[${CN_INT_CLASS}]+(?:[点點][${CN_DIGIT_CLASS}]+)?))\\s*(?:乘以|乘上|乘|[×xX*])\\s*(?:10|十)\\s*的\\s*(负|負|正|[+-])?\\s*(\\d+|[${CN_INT_CLASS}]+)\\s*(?:次方|次幂|次冪)`,
  "g",
);

const SPOKEN_CN_BARE_TEN_POWER_RE = new RegExp(
  `((?:(?:负|負|零下)\\s*)?(?:(?<![a-zA-Z0-9_.)\\]])[+-])?)(?:(?<![a-zA-Z0-9_.])10|(?<![${CN_INT_CLASS}])十)\\s*的\\s*(负|負|正|[+-])?\\s*(\\d+|[${CN_INT_CLASS}]+)\\s*(?:次方|次幂|次冪)`,
  "g",
);

const ARABIC_FRACTION_RE = new RegExp(
  `(?<![a-zA-Z0-9_./／^])((?:(?:负|負|零下)\\s*)?(?:(?<![a-zA-Z0-9_.)\\]])[+-])?(?:(?:\\d{1,3}(?:,\\d{3})+(?!\\d)|\\d+)(?:\\.\\d+)?|(?<![a-zA-Z0-9_])\\.\\d+))[/／]((?:\\d{1,3}(?:,\\d{3})+(?!\\d)|\\d+)(?:\\.\\d+)?)(?!\\.\\d)(?![/／]\\d)(?![a-zA-Z]*[_\\d])`,
  "g",
);

const ARABIC_NUMBER_RE = new RegExp(
  `(?<![a-zA-Z0-9_.])((?:负|負|零下)\\s*)?(?:(?<![a-zA-Z0-9_.)\\]])[+-])?(?:(?:\\d{1,3}(?:,\\d{3})+(?!\\d)|\\d+)(?:\\.\\d+)?|(?<![a-zA-Z0-9_])\\.\\d+)(?:[eE][+-]?\\d+)?(?!\\.\\d)(?![a-zA-Z]*[_\\d])(?![xX][0-9a-fA-F]+\\b)`,
  "g",
);

const CN_NUMERAL_RE = new RegExp(
  `(?:(?:负|負|零下)\\s*)?(?:[${CN_INT_CLASS}]+(?:[点點][${CN_DIGIT_CLASS}]+[万萬亿億]?)?|[点點][${CN_DIGIT_CLASS}]+[万萬亿億]?)`,
  "g",
);

const CN_AMBIGUOUS_HALF_RE = /(?:一半|半数|半个)/g;
const CN_AMBIGUOUS_CHENG_RE =
  /([一二两三四五六七八九十])成(?![功立为长本果员分熟绩交])/g;
const CN_AMBIGUOUS_PLUS_HALF_RE =
  /([零一二两三四五六七八九十百千万]+)(?:[个年天月周倍])半|([一二两三四五六七八九十百千万])半/g;
const CN_AMBIGUOUS_ZHAO_JING_RE =
  /((?:\d+(?:\.\d+)?)|[一二两三四五六七八九十百千万]+)\s*(兆(?!(?:字节|比特|赫|瓦|帕|焦|电子伏|欧|伏|安|牛|吨|克))|京)/g;
const CN_AMBIGUOUS_NIAN_SA_RE = /[廿卅]/g;

const SPOKEN_NEGATIVE_PREFIX_RE = /^(?:minus|negative)\s+/i;

const SPOKEN_NEGATIVE_LOOKBEHIND_PREFIX =
  "(?<![a-zA-Z0-9_.-])(?:(?<!(?:[\\d⁰¹²³⁴⁵⁶⁷⁸⁹₀₁₂₃₄₅₆₇₈₉)\\]]|(?<![a-zA-Z'’])[b-zB-Z])\\s+)minus|negative)\\s+";

const SOURCE_SCIENTIFIC_TEN_POWER_RE = new RegExp(
  `(?<![a-zA-Z0-9_.])((?:${SPOKEN_NEGATIVE_LOOKBEHIND_PREFIX}|(?<![a-zA-Z0-9_.)\\]])[+-])?(?:\\d+(?:\\.\\d+)?|\\.\\d+))\\s*[×xX*]\\s*10(?:\\^([+-]?\\d+)|([⁺⁻]?[⁰¹²³⁴⁵⁶⁷⁸⁹]+))`,
  "gi",
);

const SOURCE_BARE_TEN_POWER_RE = new RegExp(
  `(?<![a-zA-Z0-9_.])((?:${SPOKEN_NEGATIVE_LOOKBEHIND_PREFIX}|(?<![a-zA-Z0-9_.)\\]])[+-])?)10(?:\\^([+-]?\\d+)(?!\\d|\\.\\d)|([⁺⁻]?[⁰¹²³⁴⁵⁶⁷⁸⁹]+))(?!\\.\\d)`,
  "gi",
);

const SOURCE_FRACTION_RE = new RegExp(
  `(?<![a-zA-Z0-9_./／^])((?:${SPOKEN_NEGATIVE_LOOKBEHIND_PREFIX}|(?<![a-zA-Z0-9_.)\\]])[+-])?(?:(?:\\d{1,3}(?:,\\d{3})+(?!\\d)|\\d+)(?:\\.\\d+)?|(?<![a-zA-Z0-9_])\\.\\d+))[/／]((?:\\d{1,3}(?:,\\d{3})+(?!\\d)|\\d+)(?:\\.\\d+)?)(?!\\.\\d)(?![/／]\\d)(?![a-zA-Z]*[_\\d])`,
  "gi",
);

const SOURCE_NUMERIC_RE = new RegExp(
  `(?<![a-zA-Z0-9_.])(?:${SPOKEN_NEGATIVE_LOOKBEHIND_PREFIX}|(?<![a-zA-Z0-9_.)\\]])[+-])?(?:(?:\\d{1,3}(?:,\\d{3})+(?!\\d)|\\d+)(?:\\.\\d+)?|(?<![a-zA-Z0-9_])\\.\\d+)(?:[eE][+-]?\\d+)?(?!\\.\\d)(?![a-zA-Z]*[_\\d])(?![xX][0-9a-fA-F]+\\b)(?:\\s+(hundred|thousand|million|billion|trillion)\\b)?`,
  "gi",
);

type UnitSpec = {
  id: string;
  dimension: string;
  siFactor: number;
  enPattern: RegExp;
  zhPattern: RegExp;
};

const UNIT_SPECS: readonly UnitSpec[] = [
  // Rate / compound / exponent units (must precede simple units like m, s, mg, kg)
  {
    id: "m/s^2",
    dimension: "acceleration",
    siFactor: 1,
    enPattern:
      /^(?:m\/s(?:\^2(?!\d|\.\d|\/\d)|²(?![⁰¹²³⁴⁵⁶⁷⁸⁹]|\.\d))|m[·⋅]s(?:\^-2(?!\d|\.\d|\/\d)|⁻²(?![⁰¹²³⁴⁵⁶⁷⁸⁹]|\.\d))|met(?:er|re)s?\s+per\s+(?:second\s+squared|square\s+second))(?![a-zA-Z])/i,
    zhPattern:
      /^(?:米每(?:二次方|2次方|平方)秒|米(?:每秒|[\/／]秒)(?:\^2(?!\d|\.\d|\/\d)|²(?![⁰¹²³⁴⁵⁶⁷⁸⁹]|\.\d)|的?(?:平方|二次方|2次方))|米[\/／](?:二次方|2次方|平方)秒|(?:m\/s(?:\^2(?!\d|\.\d|\/\d)|²(?![⁰¹²³⁴⁵⁶⁷⁸⁹]|\.\d))|m[·⋅]s(?:\^-2(?!\d|\.\d|\/\d)|⁻²(?![⁰¹²³⁴⁵⁶⁷⁸⁹]|\.\d)))(?![a-zA-Z]))/i,
  },
  {
    id: "m/s",
    dimension: "speed",
    siFactor: 1,
    enPattern:
      /^(?:m\/s|m[·⋅]s\^-1(?!\d|\.\d|\/\d)|m[·⋅]s⁻¹(?![⁰¹²³⁴⁵⁶⁷⁸⁹]|\.\d)|meters?\s+per\s+second|metres?\s+per\s+second)(?![a-zA-Z])/i,
    zhPattern:
      /^(?:米每秒|米\/秒|米／秒|(?:m\/s|m[·⋅]s\^-1(?!\d|\.\d|\/\d)|m[·⋅]s⁻¹(?![⁰¹²³⁴⁵⁶⁷⁸⁹]|\.\d))(?![a-zA-Z]))/i,
  },
  // Area (must precede length units like km, m, cm, mm)
  {
    id: "km²",
    dimension: "area",
    siFactor: 1e6,
    enPattern:
      /^(?:km(?:\^2(?!\d|\.\d|\/\d)|²(?![⁰¹²³⁴⁵⁶⁷⁸⁹]|\.\d)|\s+[sS][qQ][uU][aA][rR][eE][dD])|[sS][qQ][uU][aA][rR][eE]\s+[kK][iI][lL][oO][mM][eE][tT](?:[eE][rR]|[rR][eE])[sS]?|[kK][iI][lL][oO][mM][eE][tT](?:[eE][rR]|[rR][eE])[sS]?\s+[sS][qQ][uU][aA][rR][eE][dD])(?![a-zA-Z])/,
    zhPattern:
      /^(?:平方千米|平方公里|(?:千米|公里)(?:\^2(?!\d|\.\d|\/\d)|²(?![⁰¹²³⁴⁵⁶⁷⁸⁹]|\.\d))|km(?:\^2(?!\d|\.\d|\/\d)|²(?![⁰¹²³⁴⁵⁶⁷⁸⁹]|\.\d))(?![a-zA-Z]))/,
  },
  {
    id: "cm²",
    dimension: "area",
    siFactor: 1e-4,
    enPattern:
      /^(?:cm(?:\^2(?!\d|\.\d|\/\d)|²(?![⁰¹²³⁴⁵⁶⁷⁸⁹]|\.\d)|\s+[sS][qQ][uU][aA][rR][eE][dD])|[sS][qQ][uU][aA][rR][eE]\s+[cC][eE][nN][tT][iI][mM][eE][tT](?:[eE][rR]|[rR][eE])[sS]?|[cC][eE][nN][tT][iI][mM][eE][tT](?:[eE][rR]|[rR][eE])[sS]?\s+[sS][qQ][uU][aA][rR][eE][dD])(?![a-zA-Z])/,
    zhPattern:
      /^(?:平方厘米|平方公分|(?:厘米|公分)(?:\^2(?!\d|\.\d|\/\d)|²(?![⁰¹²³⁴⁵⁶⁷⁸⁹]|\.\d))|cm(?:\^2(?!\d|\.\d|\/\d)|²(?![⁰¹²³⁴⁵⁶⁷⁸⁹]|\.\d))(?![a-zA-Z]))/,
  },
  {
    id: "mm²",
    dimension: "area",
    siFactor: 1e-6,
    enPattern:
      /^(?:mm(?:\^2(?!\d|\.\d|\/\d)|²(?![⁰¹²³⁴⁵⁶⁷⁸⁹]|\.\d)|\s+[sS][qQ][uU][aA][rR][eE][dD])|[sS][qQ][uU][aA][rR][eE]\s+[mM][iI][lL][lL][iI][mM][eE][tT](?:[eE][rR]|[rR][eE])[sS]?|[mM][iI][lL][lL][iI][mM][eE][tT](?:[eE][rR]|[rR][eE])[sS]?\s+[sS][qQ][uU][aA][rR][eE][dD])(?![a-zA-Z])/,
    zhPattern:
      /^(?:平方毫米|毫米(?:\^2(?!\d|\.\d|\/\d)|²(?![⁰¹²³⁴⁵⁶⁷⁸⁹]|\.\d))|mm(?:\^2(?!\d|\.\d|\/\d)|²(?![⁰¹²³⁴⁵⁶⁷⁸⁹]|\.\d))(?![a-zA-Z]))/,
  },
  {
    id: "m²",
    dimension: "area",
    siFactor: 1,
    enPattern:
      /^(?:m(?:\^2(?!\d|\.\d|\/\d)|²(?![⁰¹²³⁴⁵⁶⁷⁸⁹]|\.\d)|\s+[sS][qQ][uU][aA][rR][eE][dD])|[sS][qQ][uU][aA][rR][eE]\s+[mM][eE][tT](?:[eE][rR]|[rR][eE])[sS]?|[mM][eE][tT](?:[eE][rR]|[rR][eE])[sS]?\s+[sS][qQ][uU][aA][rR][eE][dD])(?![a-zA-Z])/,
    zhPattern:
      /^(?:平方米|平米|米(?:\^2(?!\d|\.\d|\/\d)|²(?![⁰¹²³⁴⁵⁶⁷⁸⁹]|\.\d))|m(?:\^2(?!\d|\.\d|\/\d)|²(?![⁰¹²³⁴⁵⁶⁷⁸⁹]|\.\d))(?![a-zA-Z]))/,
  },
  // Cubic volume (aligned with volume dimension L = 1, must precede length units m, cm, mm)
  {
    id: "cm³",
    dimension: "volume",
    siFactor: 1e-3,
    enPattern:
      /^(?:cm(?:\^3(?!\d|\.\d|\/\d)|³(?![⁰¹²³⁴⁵⁶⁷⁸⁹]|\.\d)|\s+[cC][uU][bB][eE][dD])|[cC][uU][bB][iI][cC]\s+[cC][eE][nN][tT][iI][mM][eE][tT](?:[eE][rR]|[rR][eE])[sS]?|[cC][eE][nN][tT][iI][mM][eE][tT](?:[eE][rR]|[rR][eE])[sS]?\s+[cC][uU][bB][eE][dD])(?![a-zA-Z])/,
    zhPattern:
      /^(?:立方厘米|立方公分|(?:厘米|公分)(?:\^3(?!\d|\.\d|\/\d)|³(?![⁰¹²³⁴⁵⁶⁷⁸⁹]|\.\d))|cm(?:\^3(?!\d|\.\d|\/\d)|³(?![⁰¹²³⁴⁵⁶⁷⁸⁹]|\.\d))(?![a-zA-Z]))/,
  },
  {
    id: "mm³",
    dimension: "volume",
    siFactor: 1e-6,
    enPattern:
      /^(?:mm(?:\^3(?!\d|\.\d|\/\d)|³(?![⁰¹²³⁴⁵⁶⁷⁸⁹]|\.\d)|\s+[cC][uU][bB][eE][dD])|[cC][uU][bB][iI][cC]\s+[mM][iI][lL][lL][iI][mM][eE][tT](?:[eE][rR]|[rR][eE])[sS]?|[mM][iI][lL][lL][iI][mM][eE][tT](?:[eE][rR]|[rR][eE])[sS]?\s+[cC][uU][bB][eE][dD])(?![a-zA-Z])/,
    zhPattern:
      /^(?:立方毫米|毫米(?:\^3(?!\d|\.\d|\/\d)|³(?![⁰¹²³⁴⁵⁶⁷⁸⁹]|\.\d))|mm(?:\^3(?!\d|\.\d|\/\d)|³(?![⁰¹²³⁴⁵⁶⁷⁸⁹]|\.\d))(?![a-zA-Z]))/,
  },
  {
    id: "m³",
    dimension: "volume",
    siFactor: 1e3,
    enPattern:
      /^(?:m(?:\^3(?!\d|\.\d|\/\d)|³(?![⁰¹²³⁴⁵⁶⁷⁸⁹]|\.\d)|\s+[cC][uU][bB][eE][dD])|[cC][uU][bB][iI][cC]\s+[mM][eE][tT](?:[eE][rR]|[rR][eE])[sS]?|[mM][eE][tT](?:[eE][rR]|[rR][eE])[sS]?\s+[cC][uU][bB][eE][dD])(?![a-zA-Z])/,
    zhPattern:
      /^(?:立方米|米(?:\^3(?!\d|\.\d|\/\d)|³(?![⁰¹²³⁴⁵⁶⁷⁸⁹]|\.\d))|m(?:\^3(?!\d|\.\d|\/\d)|³(?![⁰¹²³⁴⁵⁶⁷⁸⁹]|\.\d))(?![a-zA-Z]))/,
  },
  {
    id: "km/h",
    dimension: "speed",
    siFactor: 1 / 3.6,
    enPattern: /^(?:km\/h|km\/hr|kph|kilometers?\s+per\s+hour|kilometres?\s+per\s+hour)(?![a-zA-Z])/i,
    zhPattern: /^(?:千米每小时|公里每小时|千米\/小时|公里\/小时|(?:km\/h|km\/hr|kph)(?![a-zA-Z]))/i,
  },
  {
    id: "mph",
    dimension: "speed",
    siFactor: 0.44704,
    enPattern: /^(?:mph|miles?\s+per\s+hour)(?![a-zA-Z])/i,
    zhPattern: /^(?:英里每小时|英里\/小时|迈|mph(?![a-zA-Z]))/i,
  },
  {
    id: "cm/s",
    dimension: "speed",
    siFactor: 1e-2,
    enPattern:
      /^(?:cm\/s(?:ec)?(?![a-zA-Z/／])|cm[·⋅]s(?:\^-1(?!\d|\.\d|\/\d)|⁻¹(?![⁰¹²³⁴⁵⁶⁷⁸⁹]|\.\d))(?![a-zA-Z/／])|[cC][eE][nN][tT][iI][mM][eE][tT](?:[eE][rR]|[rR][eE])[sS]?\s+[pP][eE][rR]\s+[sS][eE][cC][oO][nN][dD](?![a-zA-Z]))/,
    zhPattern:
      /^(?:(?:厘米|公分)(?:每秒|[\/／]秒)|(?:cm\/s(?:ec)?|cm[·⋅]s(?:\^-1(?!\d|\.\d|\/\d)|⁻¹(?![⁰¹²³⁴⁵⁶⁷⁸⁹]|\.\d)))(?![a-zA-Z/／]))/,
  },
  {
    id: "mm/s",
    dimension: "speed",
    siFactor: 1e-3,
    enPattern:
      /^(?:mm\/s(?:ec)?(?![a-zA-Z/／])|mm[·⋅]s(?:\^-1(?!\d|\.\d|\/\d)|⁻¹(?![⁰¹²³⁴⁵⁶⁷⁸⁹]|\.\d))(?![a-zA-Z/／])|[mM][iI][lL][lL][iI][mM][eE][tT](?:[eE][rR]|[rR][eE])[sS]?\s+[pP][eE][rR]\s+[sS][eE][cC][oO][nN][dD](?![a-zA-Z]))/,
    zhPattern:
      /^(?:毫米(?:每秒|[\/／]秒)|(?:mm\/s(?:ec)?|mm[·⋅]s(?:\^-1(?!\d|\.\d|\/\d)|⁻¹(?![⁰¹²³⁴⁵⁶⁷⁸⁹]|\.\d)))(?![a-zA-Z/／]))/,
  },
  {
    id: "mg/mL",
    dimension: "concentration",
    siFactor: 1,
    enPattern: /^(?:mg\/m[lL])(?![a-zA-Z/／])/,
    zhPattern: /^(?:毫克每毫升|毫克[\/／]毫升|mg\/m[lL](?![a-zA-Z/／]))/,
  },
  {
    id: "mg/L",
    dimension: "concentration",
    siFactor: 1e-3,
    enPattern:
      /^(?:mg\/[lL](?![a-zA-Z/／])|[mM][iI][lL][lL][iI][gG][rR][aA][mM][sS]?\s+[pP][eE][rR]\s+[lL][iI][tT](?:[eE][rR]|[rR][eE])(?![a-zA-Z]))/,
    zhPattern: /^(?:毫克每升|毫克[\/／]升|mg\/[lL](?![a-zA-Z/／]))/,
  },
  {
    id: "ug/mL",
    dimension: "concentration",
    siFactor: 1e-3,
    enPattern:
      /^(?:(?:[uμµ]g|mcg)\/m[lL](?![a-zA-Z/／])|[mM][iI][cC][rR][oO][gG][rR][aA][mM][sS]?\s+[pP][eE][rR]\s+[mM][iI][lL][lL][iI][lL][iI][tT](?:[eE][rR]|[rR][eE])(?![a-zA-Z]))/,
    zhPattern: /^(?:微克每毫升|微克[\/／]毫升|(?:[uμµ]g|mcg)\/m[lL](?![a-zA-Z/／]))/,
  },
  {
    id: "mL/min",
    dimension: "flow_rate",
    siFactor: 1,
    enPattern:
      /^(?:m[lL]\/mins?(?![a-zA-Z/／])|[mM][iI][lL][lL][iI][lL][iI][tT](?:[eE][rR]|[rR][eE])[sS]?\s+[pP][eE][rR]\s+[mM][iI][nN][uU][tT][eE](?![a-zA-Z]))/,
    zhPattern: /^(?:毫升每分钟?|毫升[\/／]分钟?|m[lL]\/mins?(?![a-zA-Z/／]))/,
  },
  {
    id: "kg/m^3",
    dimension: "density",
    siFactor: 1,
    enPattern:
      /^(?:kg\/m(?:\^3(?!\d|\.\d|\/\d)|³(?![⁰¹²³⁴⁵⁶⁷⁸⁹]|\.\d))|kg[·⋅]m(?:\^-3(?!\d|\.\d|\/\d)|⁻³(?![⁰¹²³⁴⁵⁶⁷⁸⁹]|\.\d))|[kK][iI][lL][oO][gG][rR][aA][mM][sS]?\s+[pP][eE][rR]\s+[cC][uU][bB][iI][cC]\s+[mM][eE][tT](?:[eE][rR]|[rR][eE]))(?![a-zA-Z/／])/,
    zhPattern:
      /^(?:(?:千克|公斤)(?:每立方米|[\/／]立方米|[\/／]米(?:\^3(?!\d|\.\d|\/\d)|³(?![⁰¹²³⁴⁵⁶⁷⁸⁹]|\.\d))|每米(?:\^3(?!\d|\.\d|\/\d)|³(?![⁰¹²³⁴⁵⁶⁷⁸⁹]|\.\d)))|(?:kg\/m(?:\^3(?!\d|\.\d|\/\d)|³(?![⁰¹²³⁴⁵⁶⁷⁸⁹]|\.\d))|kg[·⋅]m(?:\^-3(?!\d|\.\d|\/\d)|⁻³(?![⁰¹²³⁴⁵⁶⁷⁸⁹]|\.\d)))(?![a-zA-Z/／]))/,
  },
  {
    id: "mg/m^2",
    dimension: "surface_density",
    siFactor: 1,
    enPattern:
      /^(?:mg\/m(?:\^2(?!\d|\.\d|\/\d)|²(?![⁰¹²³⁴⁵⁶⁷⁸⁹]|\.\d))|mg[·⋅]m(?:\^-2(?!\d|\.\d|\/\d)|⁻²(?![⁰¹²³⁴⁵⁶⁷⁸⁹]|\.\d))|[mM][iI][lL][lL][iI][gG][rR][aA][mM][sS]?\s+[pP][eE][rR]\s+[sS][qQ][uU][aA][rR][eE]\s+[mM][eE][tT](?:[eE][rR]|[rR][eE]))(?![a-zA-Z/／])/,
    zhPattern:
      /^(?:毫克(?:每平方米|每平米|[\/／]平方米|[\/／]平米|[\/／]米(?:\^2(?!\d|\.\d|\/\d)|²(?![⁰¹²³⁴⁵⁶⁷⁸⁹]|\.\d))|每米(?:\^2(?!\d|\.\d|\/\d)|²(?![⁰¹²³⁴⁵⁶⁷⁸⁹]|\.\d)))|(?:mg\/m(?:\^2(?!\d|\.\d|\/\d)|²(?![⁰¹²³⁴⁵⁶⁷⁸⁹]|\.\d))|mg[·⋅]m(?:\^-2(?!\d|\.\d|\/\d)|⁻²(?![⁰¹²³⁴⁵⁶⁷⁸⁹]|\.\d)))(?![a-zA-Z/／]))/,
  },
  {
    id: "mg/kg",
    dimension: "dosage",
    siFactor: 1,
    enPattern: /^(?:mg\/kg)(?![a-zA-Z/／])/,
    zhPattern: /^(?:毫克每千克|毫克[\/／]千克|毫克每公斤|毫克[\/／]公斤|mg\/kg(?![a-zA-Z/／]))/,
  },
  {
    id: "Gbps",
    dimension: "bitrate",
    siFactor: 1e9,
    enPattern: /^(?:Gbps|Gb\/s)(?![a-zA-Z])/,
    zhPattern: /^(?:吉比特每秒|千兆比特每秒|(?:Gbps|Gb\/s)(?![a-zA-Z]))/,
  },
  {
    id: "Mbps",
    dimension: "bitrate",
    siFactor: 1e6,
    enPattern: /^(?:Mbps|Mb\/s)(?![a-zA-Z])/,
    zhPattern: /^(?:兆比特每秒|(?:Mbps|Mb\/s)(?![a-zA-Z]))/,
  },
  {
    id: "MB/s",
    dimension: "byterate",
    siFactor: 1e6,
    enPattern: /^(?:MB\/s)(?![a-zA-Z])/,
    zhPattern: /^(?:兆字节每秒|MB\/s(?![a-zA-Z]))/,
  },
  {
    id: "KB/s",
    dimension: "byterate",
    siFactor: 1e3,
    enPattern: /^(?:[kK]B\/s)(?![a-zA-Z])/,
    zhPattern: /^(?:千字节每秒|[kK]B\/s(?![a-zA-Z]))/,
  },
  // Mass
  {
    id: "ug",
    dimension: "mass",
    siFactor: 1e-6,
    enPattern:
      /^(?:(?:[uμµ]g|mcg)(?![a-zA-Z/／])|[mM][iI][cC][rR][oO][gG][rR][aA][mM][sS]?(?![a-zA-Z]))/,
    zhPattern: /^(?:微克|(?:[uμµ]g|mcg)(?![a-zA-Z/／]))/,
  },
  {
    id: "mg",
    dimension: "mass",
    siFactor: 1e-3,
    enPattern:
      /^(?:mg(?![a-zA-Z/／])|[mM][iI][lL][lL][iI][gG][rR][aA][mM][sS]?(?![a-zA-Z]))/,
    zhPattern: /^(?:毫克|mg(?![a-zA-Z/／]))/,
  },
  {
    id: "kg",
    dimension: "mass",
    siFactor: 1e3,
    enPattern:
      /^(?:kg(?![a-zA-Z/／])|[kK][iI][lL][oO][gG][rR][aA][mM][sS]?(?![a-zA-Z]))/,
    zhPattern: /^(?:千克|公斤|kg(?![a-zA-Z/／]))/,
  },
  {
    id: "g",
    dimension: "mass",
    siFactor: 1,
    enPattern: /^(?:g(?![a-zA-Z/／])|[gG][rR][aA][mM][sS]?(?![a-zA-Z]))/,
    zhPattern: /^(?:克|g(?![a-zA-Z/／]))/,
  },
  // Volume
  {
    id: "uL",
    dimension: "volume",
    siFactor: 1e-6,
    enPattern:
      /^(?:[uμµ][lL](?![a-zA-Z/／])|[mM][iI][cC][rR][oO][lL][iI][tT](?:[eE][rR]|[rR][eE])[sS]?(?![a-zA-Z]))/,
    zhPattern: /^(?:微升|[uμµ][lL](?![a-zA-Z/／]))/,
  },
  {
    id: "mL",
    dimension: "volume",
    siFactor: 1e-3,
    enPattern:
      /^(?:m[lL](?![a-zA-Z/／])|[mM][iI][lL][lL][iI][lL][iI][tT](?:[eE][rR]|[rR][eE])[sS]?(?![a-zA-Z]))/,
    zhPattern: /^(?:毫升|m[lL](?![a-zA-Z/／]))/,
  },
  {
    id: "L",
    dimension: "volume",
    siFactor: 1,
    enPattern:
      /^(?:L(?![a-zA-Z/／])|[lL][iI][tT](?:[eE][rR]|[rR][eE])[sS]?(?![a-zA-Z]))/,
    zhPattern: /^(?:升|L(?![a-zA-Z/／]))/,
  },
  // Time
  {
    id: "ns",
    dimension: "time",
    siFactor: 1e-9,
    enPattern:
      /^(?:ns(?![a-zA-Z/／])|[nN][aA][nN][oO][sS][eE][cC][oO][nN][dD][sS]?(?![a-zA-Z]))/,
    zhPattern: /^(?:纳秒|ns(?![a-zA-Z/／]))/,
  },
  {
    id: "us",
    dimension: "time",
    siFactor: 1e-6,
    enPattern:
      /^(?:[uμµ]s(?![a-zA-Z/／])|[mM][iI][cC][rR][oO][sS][eE][cC][oO][nN][dD][sS]?(?![a-zA-Z]))/,
    zhPattern: /^(?:微秒|[uμµ]s(?![a-zA-Z/／]))/,
  },
  {
    id: "ms",
    dimension: "time",
    siFactor: 1e-3,
    enPattern:
      /^(?:ms(?![a-zA-Z/／])|[mM][iI][lL][lL][iI][sS][eE][cC][oO][nN][dD][sS]?(?![a-zA-Z]))/,
    zhPattern: /^(?:毫秒|ms(?![a-zA-Z/／]))/,
  },
  {
    id: "min",
    dimension: "time",
    siFactor: 60,
    enPattern:
      /^(?:mins?(?![a-zA-Z/／])|[mM][iI][nN][uU][tT][eE][sS]?(?![a-zA-Z]))/,
    zhPattern: /^(?:分钟|分(?!之)|mins?(?![a-zA-Z/／]))/,
  },
  {
    id: "h",
    dimension: "time",
    siFactor: 3600,
    enPattern:
      /^(?:[hH][rR][sS]?(?![a-zA-Z/／])|[hH][oO][uU][rR][sS]?(?![a-zA-Z])|h(?![a-zA-Z/／]))/,
    zhPattern:
      /^(?:(?:个)?小时|(?:个)?钟头|(?:[hH][rR][sS]?)(?![a-zA-Z/／])|h(?![a-zA-Z/／]))/,
  },
  {
    id: "s",
    dimension: "time",
    siFactor: 1,
    enPattern: /^(?:[sS][eE][cC][sS]?(?![a-zA-Z/／])|[sS][eE][cC][oO][nN][dD][sS]?(?![a-zA-Z])|s(?![a-zA-Z/／]))/,
    zhPattern: /^(?:秒钟?|[sS][eE][cC][sS]?(?![a-zA-Z/／])|s(?![a-zA-Z/／]))/,
  },
  // Frequency
  {
    id: "GHz",
    dimension: "frequency",
    siFactor: 1e9,
    enPattern:
      /^(?:GHz(?![a-zA-Z/／])|[gG][iI][gG][aA][hH][eE][rR][tT][zZ](?![a-zA-Z]))/,
    zhPattern: /^(?:千兆赫兹?|吉赫兹?|GHz(?![a-zA-Z/／]))/,
  },
  {
    id: "MHz",
    dimension: "frequency",
    siFactor: 1e6,
    enPattern:
      /^(?:MHz(?![a-zA-Z/／])|[mM][eE][gG][aA][hH][eE][rR][tT][zZ](?![a-zA-Z]))/,
    zhPattern: /^(?:兆赫兹?|MHz(?![a-zA-Z/／]))/,
  },
  {
    id: "kHz",
    dimension: "frequency",
    siFactor: 1e3,
    enPattern:
      /^(?:kHz(?![a-zA-Z/／])|[kK][iI][lL][oO][hH][eE][rR][tT][zZ](?![a-zA-Z]))/,
    zhPattern: /^(?:千赫兹?|kHz(?![a-zA-Z/／]))/,
  },
  {
    id: "Hz",
    dimension: "frequency",
    siFactor: 1,
    enPattern: /^(?:Hz(?![a-zA-Z/／])|[hH][eE][rR][tT][zZ](?![a-zA-Z]))/,
    zhPattern: /^(?:赫兹?|Hz(?![a-zA-Z/／]))/,
  },
  // Length
  {
    id: "nm",
    dimension: "length",
    siFactor: 1e-9,
    enPattern:
      /^(?:nm(?![a-zA-Z/／])|[nN][aA][nN][oO][mM][eE][tT](?:[eE][rR]|[rR][eE])[sS]?(?![a-zA-Z]))/,
    zhPattern: /^(?:纳米|nm(?![a-zA-Z/／]))/,
  },
  {
    id: "um",
    dimension: "length",
    siFactor: 1e-6,
    enPattern:
      /^(?:[uμµ]m(?![a-zA-Z/／])|[mM][iI][cC][rR][oO][mM][eE][tT](?:[eE][rR]|[rR][eE])[sS]?(?![a-zA-Z]))/,
    zhPattern: /^(?:微米|[uμµ]m(?![a-zA-Z/／]))/,
  },
  {
    id: "mm",
    dimension: "length",
    siFactor: 1e-3,
    enPattern:
      /^(?:mm(?![a-zA-Z/／])|[mM][iI][lL][lL][iI][mM][eE][tT](?:[eE][rR]|[rR][eE])[sS]?(?![a-zA-Z]))/,
    zhPattern: /^(?:毫米|mm(?![a-zA-Z/／]))/,
  },
  {
    id: "cm",
    dimension: "length",
    siFactor: 1e-2,
    enPattern:
      /^(?:cm(?![a-zA-Z/／])|[cC][eE][nN][tT][iI][mM][eE][tT](?:[eE][rR]|[rR][eE])[sS]?(?![a-zA-Z]))/,
    zhPattern: /^(?:厘米|公分|cm(?![a-zA-Z/／]))/,
  },
  {
    id: "km",
    dimension: "length",
    siFactor: 1e3,
    enPattern:
      /^(?:km(?![a-zA-Z/／])|[kK][iI][lL][oO][mM][eE][tT](?:[eE][rR]|[rR][eE])[sS]?(?![a-zA-Z]))/,
    zhPattern: /^(?:千米|公里|km(?![a-zA-Z/／]))/,
  },
  {
    id: "m",
    dimension: "length",
    siFactor: 1,
    enPattern: /^(?:[mM][eE][tT](?:[eE][rR]|[rR][eE])[sS]?(?![a-zA-Z])|m(?![a-zA-Z/／]))/,
    zhPattern: /^(?:米(?!每秒|\/秒|／秒)|m(?![a-zA-Z/／]))/,
  },
  // Power & Pressure
  {
    id: "MW",
    dimension: "power",
    siFactor: 1e6,
    enPattern: /^(?:MW(?![a-zA-Z/／])|megawatts?(?![a-zA-Z]))/,
    zhPattern: /^(?:兆瓦特?|MW(?![a-zA-Z/／]))/,
  },
  {
    id: "kW",
    dimension: "power",
    siFactor: 1e3,
    enPattern: /^(?:kW(?![a-zA-Z/／])|kilowatts?(?![a-zA-Z]))/i,
    zhPattern: /^(?:千瓦特?|kW(?![a-zA-Z/／]))/i,
  },
  {
    id: "W",
    dimension: "power",
    siFactor: 1,
    enPattern: /^(?:W(?![a-zA-Z/／])|watts?(?![a-zA-Z]))/,
    zhPattern: /^(?:瓦特?|W(?![a-zA-Z/／]))/,
  },
  {
    id: "hPa",
    dimension: "pressure",
    siFactor: 1e2,
    enPattern: /^(?:hPa(?![a-zA-Z/／]))/i,
    zhPattern: /^(?:百帕(?:斯卡)?|hPa(?![a-zA-Z/／]))/i,
  },
  {
    id: "kPa",
    dimension: "pressure",
    siFactor: 1e3,
    enPattern: /^(?:kPa(?![a-zA-Z/／]))/i,
    zhPattern: /^(?:千帕(?:斯卡)?|kPa(?![a-zA-Z/／]))/i,
  },
  // Percentage
  {
    id: "%",
    dimension: "percent",
    siFactor: 1,
    enPattern: /^(?:%|percent(?![a-zA-Z])|per\s+cent(?![a-zA-Z]))/i,
    zhPattern: /^(?:[%％]|(?:个)?百分点)/,
  },
];

const PERCENT_UNIT_SPEC = UNIT_SPECS[UNIT_SPECS.length - 1];

const UNIT_SPEC_BY_ID = new Map<string, UnitSpec>(
  UNIT_SPECS.map((spec) => [spec.id, spec]),
);

const PREFIX_PER_VALUE_PATTERN = [
  "(?:(?:负|負|零下)\\s*)?[+-]?(?:\\d+(?:\\.\\d+)?|\\.\\d+)\\s*[×xX*]\\s*10(?:\\^[+-]?\\d+|[⁺⁻]?[⁰¹²³⁴⁵⁶⁷⁸⁹]+)",
  `(?:(?:负|負|零下)\\s*)?(?:[+-]?(?:\\d+(?:\\.\\d+)?|\\.\\d+)|[${CN_INT_CLASS}]+(?:[点點][${CN_DIGIT_CLASS}]+)?)\\s*(?:乘以|乘上|乘|[×xX*])\\s*(?:10|十)\\s*的\\s*(?:负|負|正|[+-])?\\s*(?:\\d+|[${CN_INT_CLASS}]+)\\s*(?:次方|次幂|次冪)`,
  "(?:(?:负|負|零下)\\s*)?[+-]?10(?:\\^[+-]?\\d+|[⁺⁻]?[⁰¹²³⁴⁵⁶⁷⁸⁹]+)",
  `(?:(?:负|負|零下)\\s*)?[+-]?(?:10|十)\\s*的\\s*(?:负|負|正|[+-])?\\s*(?:\\d+|[${CN_INT_CLASS}]+)\\s*(?:次方|次幂|次冪)`,
  "(?:(?:负|負|零下)\\s*)?[+-]?(?:(?:\\d{1,3}(?:,\\d{3})+(?!\\d)|\\d+)(?:\\.\\d+)?|\\.\\d+)(?:[eE][+-]?\\d+)?(?:\\s*(?:万亿|萬億|百万|百萬|千万|千萬|[百佰千仟万萬亿億]))?",
  `(?:(?:负|負|零下)\\s*)?(?:[${CN_INT_CLASS}]+(?:[点點][${CN_DIGIT_CLASS}]+[万萬亿億]?)?|[点點][${CN_DIGIT_CLASS}]+[万萬亿億]?)`,
].join("|");

type PrefixPerCompoundRule = {
  spec: UnitSpec;
  pattern: RegExp;
};

const TRAILING_UNIT_EXPONENT_PATTERN =
  "\\s*(?:[⁺⁻]?[⁰¹²³⁴⁵⁶⁷⁸⁹]|\\^|(?:[sS][qQ][uU][aA][rR][eE][dD]|[cC][uU][bB][eE][dD])(?![a-zA-Z])|平方|立方|(?:[二两兩三四五六七八九十\\d]+\\s*)?次[方幂冪]|的\\s*(?:平方|立方|(?:[二两兩三四五六七八九十\\d]+\\s*)?次[方幂冪])|[·⋅]\\s*(?:[a-zA-Z]|米|秒|克|升|千克|公斤|小时|毫克|毫升))";

const TRAILING_UNIT_EXPONENT_RE = new RegExp(
  `^${TRAILING_UNIT_EXPONENT_PATTERN}`,
);

const SI_RATIO_NUMERATOR =
  "(?:kg|mg|[uμµ]g|mcg|g|m[lL]|[uμµ][lL]|L|km|cm|mm|[uμµ]m|nm|m|MW|kW|W|kJ|J|kN|N|Pa|kPa|hPa|mol|mmol|[uμµ]mol|V|mV|A|mA|Hz|kHz|MHz|GHz|C|cd|lm)";
const SI_EXP_POS =
  "(?:\\^[23](?!\\d|\\.\\d|\\/\\d)|[²³](?![⁰¹²³⁴⁵⁶⁷⁸⁹]|\\.\\d))";
const SI_EXP_NEG =
  "(?:\\^-[123](?!\\d|\\.\\d|\\/\\d)|⁻[¹²³](?![⁰¹²³⁴⁵⁶⁷⁸⁹]|\\.\\d))";
const SI_EXP_POS_OR_NEG =
  "(?:\\^(?:-[123]|[23])(?!\\d|\\.\\d|\\/\\d)|(?:⁻[¹²³]|[²³])(?![⁰¹²³⁴⁵⁶⁷⁸⁹]|\\.\\d))";

const STANDALONE_SI_EXPONENT_UNIT_RE = new RegExp(
  `(?<![a-zA-Z_])(?:${SI_RATIO_NUMERATOR}[·⋅](?:km|cm|mm|[uμµ]m|nm|m|s)${SI_EXP_NEG}|${SI_RATIO_NUMERATOR}\\/(?:km|cm|mm|[uμµ]m|nm|m|s)${SI_EXP_POS}|(?:km|cm|mm|[uμµ]m|nm)${SI_EXP_POS_OR_NEG})(?![a-zA-Z])`,
  "g",
);

const STANDALONE_ZH_EXPONENT_UNIT_RE =
  /(?:米每(?:二次方|2次方)秒|米(?:每秒|[\/／]秒)(?:\^2(?!\d|\.\d|\/\d)|²(?![⁰¹²³⁴⁵⁶⁷⁸⁹]|\.\d)|的?(?:二次方|2次方))|米[\/／](?:二次方|2次方)秒|(?:千米|公里|厘米|公分|毫米|米)(?:\^(?:-[123]|[23])(?!\d|\.\d|\/\d)|(?:⁻[¹²³]|[²³])(?![⁰¹²³⁴⁵⁶⁷⁸⁹]|\.\d)))/g;

const UNIT_EXPONENT_DIGIT_RE = /[0-9⁰¹²³⁴⁵⁶⁷⁸⁹二]/;

const PREFIX_PER_NUMERATOR_BOUNDARY = `(?!${TRAILING_UNIT_EXPONENT_PATTERN})`;

const PREFIX_PER_COMPOUND_RULES: readonly PrefixPerCompoundRule[] = (
  [
    ["m/s", "秒钟?", "米|m(?![a-zA-Z0-9/])"],
    ["cm/s", "秒钟?", "厘米|公分|cm(?![a-zA-Z0-9/])"],
    ["mm/s", "秒钟?", "毫米|mm(?![a-zA-Z0-9/])"],
    ["km/h", "(?:个)?小时", "千米|公里|km(?![a-zA-Z0-9/])"],
    ["mph", "(?:个)?小时", "英里"],
    ["mg/mL", "毫升|m[lL](?![a-zA-Z0-9/])", "毫克|mg(?![a-zA-Z0-9/])"],
    ["mg/L", "升|[lL](?![a-zA-Z0-9/])", "毫克|mg(?![a-zA-Z0-9/])"],
    [
      "ug/mL",
      "毫升|m[lL](?![a-zA-Z0-9/])",
      "微克|(?:[uμµ]g|mcg)(?![a-zA-Z0-9/])",
    ],
    ["mL/min", "分钟|分(?!之)|mins?(?![a-zA-Z0-9/])", "毫升|m[lL](?![a-zA-Z0-9/])"],
    [
      "kg/m^3",
      "立方米|米(?:\\^3(?!\\d|\\.\\d|\\/\\d)|³(?![⁰¹²³⁴⁵⁶⁷⁸⁹]|\\.\\d))|m(?:\\^3(?!\\d|\\.\\d|\\/\\d)|³(?![⁰¹²³⁴⁵⁶⁷⁸⁹]|\\.\\d))(?![a-zA-Z0-9/])",
      "千克|公斤|kg(?![a-zA-Z0-9/])",
    ],
    [
      "mg/m^2",
      "平方米|平米|米(?:\\^2(?!\\d|\\.\\d|\\/\\d)|²(?![⁰¹²³⁴⁵⁶⁷⁸⁹]|\\.\\d))|m(?:\\^2(?!\\d|\\.\\d|\\/\\d)|²(?![⁰¹²³⁴⁵⁶⁷⁸⁹]|\\.\\d))(?![a-zA-Z0-9/])",
      "毫克|mg(?![a-zA-Z0-9/])",
    ],
    ["mg/kg", "千克|公斤|kg(?![a-zA-Z0-9/])", "毫克|mg(?![a-zA-Z0-9/])"],
    ["Gbps", "秒钟?", "吉比特|千兆比特|Gb(?![a-zA-Z0-9/])"],
    ["Mbps", "秒钟?", "兆比特|Mb(?![a-zA-Z0-9/])"],
    ["MB/s", "秒钟?", "兆字节|MB(?![a-zA-Z0-9/])"],
    ["KB/s", "秒钟?", "千字节|[kK]B(?![a-zA-Z0-9/])"],
  ] as const
).map(([id, denom, numer]) => ({
  spec: UNIT_SPEC_BY_ID.get(id)!,
  pattern: new RegExp(
    `每\\s*(?:${denom})\\s*(${PREFIX_PER_VALUE_PATTERN})\\s*(?:${numer})${PREFIX_PER_NUMERATOR_BOUNDARY}`,
    "g",
  ),
}));

const CN_PERCENT_PREFIX_RE = new RegExp(
  `((?:负|負|(?<![a-zA-Z0-9_.)\\]])-)?)\\s*百分之\\s*([${CN_INT_CLASS}]+(?:[点點][${CN_DIGIT_CLASS}]+)?|(?:\\d{1,3}(?:,\\d{3})+(?!\\d)|\\d+)(?:\\.\\d+)?)`,
  "g",
);

const CN_MIXED_SCALE_START_RE =
  /^\s*(万亿|萬億|百万|百萬|千万|千萬|[百佰千仟万萬亿億])/;

const EN_SCALE_START_RE =
  /^\s+(hundred|thousand|million|billion|trillion)\b/i;

const RANGE_CONNECTOR_START_RE = /^\s*(?:到|至|[-–—~～])\s*/;

const SOURCE_RANGE_CONNECTOR_START_RE =
  /^\s*(?:[-–—~～]|(?:to|through|thru)\b)\s*/i;

const SOURCE_RANGE_ORDINAL_PREFIX_RE =
  /(?:\b(?:group|step|stage|phase|level|tier|arm|cohort|trial|patient|subject|sample|case|type|class|grade|part|section|chapter|figure|fig\.?|table|test|experiment|batch|model|node|layer|channel|port|row|column|version|no\.?)\s+|#\s*)$/i;

const SOURCE_SCIENTIFIC_TEN_POWER_START_RE =
  /^((?:(?:minus|negative)\s+|[+-])?(?:\d+(?:\.\d+)?|\.\d+))\s*[×xX*]\s*10(?:\^([+-]?\d+)|([⁺⁻]?[⁰¹²³⁴⁵⁶⁷⁸⁹]+))/i;

const SOURCE_BARE_TEN_POWER_START_RE =
  /^((?:(?:minus|negative)\s+|[+-])?)10(?:\^([+-]?\d+)(?!\d|\.\d)|([⁺⁻]?[⁰¹²³⁴⁵⁶⁷⁸⁹]+))(?!\.\d)/i;

const SOURCE_FRACTION_START_RE =
  /^((?:(?:minus|negative)\s+|[+-])?(?:(?:\d{1,3}(?:,\d{3})+(?!\d)|\d+)(?:\.\d+)?|\.\d+))[/／]((?:\d{1,3}(?:,\d{3})+(?!\d)|\d+)(?:\.\d+)?)(?!\.\d)(?![/／]\d)(?![a-zA-Z]*[_\d])/i;

const SOURCE_NUMERIC_START_RE =
  /^(?:(?:minus|negative)\s+|[+-])?(?:(?:\d{1,3}(?:,\d{3})+(?!\d)|\d+)(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?(?!\.\d)(?![a-zA-Z]*[_\d])(?![xX][0-9a-fA-F]+\b)(?:\s+(hundred|thousand|million|billion|trillion)\b)?/i;

const ARABIC_FRACTION_START_RE =
  /^((?:(?:负|負|零下)\s*)?(?:[+-])?(?:(?:\d{1,3}(?:,\d{3})+(?!\d)|\d+)(?:\.\d+)?|\.\d+))[/／]((?:\d{1,3}(?:,\d{3})+(?!\d)|\d+)(?:\.\d+)?)(?!\.\d)(?![/／]\d)(?![a-zA-Z]*[_\d])/;

const CN_FRACTION_START_RE = new RegExp(`^${CN_FRACTION_RE.source}`);

const ARABIC_START_RE = new RegExp(
  `^((?:负|負|零下)\\s*)?(?:[+-])?(?:(?:\\d{1,3}(?:,\\d{3})+(?!\\d)|\\d+)(?:\\.\\d+)?|\\.\\d+)(?:[eE][+-]?\\d+)?`,
);

const CN_NUMERAL_START_RE = new RegExp(`^(?:${CN_NUMERAL_RE.source})`);

const BARE_PERCENT_RANGE_BOUNDARY_RE =
  /^\s*(?:$|[。，、；！？,;!?…）】」』》”’"'}\]]|\.(?!\d)|—(?!\s*[\d０-９])|[:：](?!\s*[\d０-９])|的|之间|之間|左右|上下|以内|以內|之内|之內|以上|以下|不等|附近|范围|範圍|区间|區間|水平|了|呢|吗|嗎|吧|啊|呀|而|但是|但|并且|並且|以及|或者|而且|甚至|不过|不過|然而|因此|所以|从而|從而|进而|進而|之后|之後|以后|以後)/;

function normalizeFullWidthDigits(text: string): string {
  return text
    .replace(/[０-９]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    .replace(/(?<=\d)．(?=\d)/g, ".")
    .replace(/(?<![a-zA-Z0-9_.])．(?=\d)/g, ".")
    .replace(/(?<=\d)，(?=\d{3}(?!\d))/g, ",")
    .replace(/[−－](?=\d|\.\d)/g, "-");
}

function stripCodeAndLatex(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`[^`]+`/g, " ")
    .replace(/\$\$[\s\S]*?\$\$/g, " ")
    .replace(/\$[^$\n]+\$/g, " ")
    .replace(/\\\([\s\S]*?\\\)/g, " ")
    .replace(/\\\[[\s\S]*?\\\]/g, " ")
    .replace(/\b[OΘΩ]\([^)]+\)/g, " ")
    .replace(/\b[a-zA-Z]\([a-zA-Z0-9,\s+-]+\)/g, " ");
}

function stripFormulasAndCode(text: string): string {
  return stripCodeAndLatex(text).replace(/\b[A-Z]{2,6}\d*\b/g, " ");
}

type SymbolicPower = {
  mantissa: number;
  exp: number;
};

type NumericValue = number | SymbolicPower;

function isSymbolicPower(value: NumericValue): value is SymbolicPower {
  return typeof value !== "number";
}

function numbersEqual(a: number, b: number): boolean {
  if (a === b) return true;
  if (!Number.isFinite(a) || !Number.isFinite(b)) return false;
  if (a === 0 || b === 0) return false;
  return Math.abs(a - b) <= 1e-9 * Math.max(Math.abs(a), Math.abs(b));
}

function normalizeSymbolicPower(
  mantissa: number,
  exp: number,
): SymbolicPower | null {
  if (!Number.isFinite(mantissa) || mantissa === 0 || !Number.isFinite(exp)) {
    return null;
  }
  const sign = mantissa < 0 ? -1 : 1;
  let absM = Math.abs(mantissa);
  let normExp = exp;
  const shift = Math.floor(Math.log10(absM));
  if (shift !== 0) {
    absM = absM / Math.pow(10, shift);
    normExp += shift;
  }
  if (Math.abs(absM - 10) <= 1e-12) {
    absM = 1;
    normExp += 1;
  } else if (Math.abs(absM - 1) <= 1e-12) {
    absM = 1;
  } else if (absM >= 10) {
    absM /= 10;
    normExp += 1;
  } else if (absM < 1) {
    absM *= 10;
    normExp -= 1;
  }
  return { mantissa: sign * absM, exp: normExp };
}

function makePowerOfTenValue(
  mantissa: number,
  exp: number,
): NumericValue | null {
  if (!Number.isFinite(mantissa) || !Number.isFinite(exp)) return null;
  if (mantissa === 0) return 0;
  const val = mantissa * Math.pow(10, exp);
  if (Number.isFinite(val) && val !== 0) {
    return val;
  }
  return normalizeSymbolicPower(mantissa, exp);
}

function numericValuesEqual(a: NumericValue, b: NumericValue): boolean {
  if (typeof a === "number" && typeof b === "number") {
    return numbersEqual(a, b);
  }
  if (isSymbolicPower(a) && isSymbolicPower(b)) {
    return a.exp === b.exp && numbersEqual(a.mantissa, b.mantissa);
  }
  return false;
}

function scaleNumericValue(
  value: NumericValue,
  factor: number,
): NumericValue | null {
  if (!Number.isFinite(factor)) return null;
  if (typeof value === "number") {
    const scaled = value * factor;
    if (Number.isFinite(scaled) && (value === 0 || factor === 0 || scaled !== 0)) {
      return scaled;
    }
    const base = normalizeSymbolicPower(value, 0);
    return base ? normalizeSymbolicPower(base.mantissa * factor, base.exp) : null;
  }
  if (factor === 0) return 0;
  return normalizeSymbolicPower(value.mantissa * factor, value.exp);
}

function numericValueKey(value: NumericValue): string {
  return isSymbolicPower(value) ? `${value.mantissa}e${value.exp}` : String(value);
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
  if (/^[+-]?(?:\d|\.\d)/.test(raw)) {
    const value = Number(raw.replace(/,/g, ""));
    return Number.isFinite(value) ? value : null;
  }
  return parseChineseNumeral(raw);
}

function parseSignedArabicValue(raw: string): NumericValue | null {
  const trimmed = raw.trim();
  const negPrefix = /^(?:负|負|零下)\s*/.exec(trimmed);
  const rest = negPrefix ? trimmed.slice(negPrefix[0].length) : trimmed;
  const cleaned = rest.replace(/,/g, "");
  const sciMatch = /^([+-]?(?:\d+(?:\.\d+)?|\.\d+))[eE]([+-]?\d+)$/.exec(
    cleaned,
  );
  if (sciMatch) {
    const parsedMantissa = Number(sciMatch[1]);
    const exp = Number(sciMatch[2]);
    if (!Number.isFinite(parsedMantissa) || !Number.isFinite(exp)) return null;
    const mantissa = negPrefix ? -Math.abs(parsedMantissa) : parsedMantissa;
    return makePowerOfTenValue(mantissa, exp);
  }
  const value = Number(cleaned);
  if (!Number.isFinite(value)) return null;
  return negPrefix ? -Math.abs(value) : value;
}

function parseSignedArabic(raw: string): number | null {
  const value = parseSignedArabicValue(raw);
  return typeof value === "number" ? value : null;
}

function parseSignedArabicOrChinese(raw: string): number | null {
  const trimmed = raw.trim();
  const negPrefix = /^(?:负|負|零下)\s*/.exec(trimmed);
  const rest = negPrefix ? trimmed.slice(negPrefix[0].length) : trimmed;
  const value = parseArabicOrChineseToken(rest);
  if (value === null) return null;
  return negPrefix ? -Math.abs(value) : value;
}

function parseSpokenCnScientificTenPower(
  mantissaRaw: string,
  expSignRaw?: string,
  expRaw?: string,
): NumericValue | null {
  if (!expRaw) return null;
  const mantissa = parseSignedArabicOrChinese(mantissaRaw);
  const expBase = parseArabicOrChineseToken(expRaw.trim());
  if (mantissa === null || expBase === null) return null;
  const isNegExp =
    expSignRaw === "负" || expSignRaw === "負" || expSignRaw === "-";
  const exp = isNegExp ? -Math.abs(expBase) : expBase;
  return makePowerOfTenValue(mantissa, exp);
}

function parseSpokenCnBareTenPower(
  signRaw?: string,
  expSignRaw?: string,
  expRaw?: string,
): NumericValue | null {
  if (!expRaw) return null;
  const expBase = parseArabicOrChineseToken(expRaw.trim());
  if (expBase === null) return null;
  const isNegMantissa = Boolean(
    signRaw && /^(?:负|負|零下|-)/.test(signRaw.trim()),
  );
  const mantissa = isNegMantissa ? -1 : 1;
  const isNegExp =
    expSignRaw === "负" || expSignRaw === "負" || expSignRaw === "-";
  const exp = isNegExp ? -Math.abs(expBase) : expBase;
  return makePowerOfTenValue(mantissa, exp);
}

function parsePrefixPerValue(raw: string): NumericValue | null {
  const trimmed = raw.trim();
  const sciMatch = new RegExp(`^${SCIENTIFIC_TEN_POWER_RE.source}$`).exec(
    trimmed,
  );
  if (sciMatch) {
    return parseScientificTenPower(sciMatch[1], sciMatch[2], sciMatch[3]);
  }
  const spokenSciMatch = new RegExp(
    `^${SPOKEN_CN_SCIENTIFIC_TEN_POWER_RE.source}$`,
  ).exec(trimmed);
  if (spokenSciMatch) {
    return parseSpokenCnScientificTenPower(
      spokenSciMatch[1],
      spokenSciMatch[2],
      spokenSciMatch[3],
    );
  }
  const barePowMatch = new RegExp(`^${BARE_TEN_POWER_RE.source}$`).exec(trimmed);
  if (barePowMatch) {
    return parseScientificTenPower(
      `${barePowMatch[1] ?? ""}1`,
      barePowMatch[2],
      barePowMatch[3],
    );
  }
  const spokenBarePowMatch = new RegExp(
    `^${SPOKEN_CN_BARE_TEN_POWER_RE.source}$`,
  ).exec(trimmed);
  if (spokenBarePowMatch) {
    return parseSpokenCnBareTenPower(
      spokenBarePowMatch[1],
      spokenBarePowMatch[2],
      spokenBarePowMatch[3],
    );
  }
  const mixedScaleMatch = new RegExp(
    `^((?:负|負|零下)?\\s*${SIGNED_ARABIC_BODY})\\s*(万亿|萬億|百万|百萬|千万|千萬|[百佰千仟万萬亿億])$`,
  ).exec(trimmed);
  if (mixedScaleMatch) {
    const base = parseSignedArabicValue(mixedScaleMatch[1]);
    const mult = MIXED_CN_SCALES[mixedScaleMatch[2]];
    if (base !== null && mult) {
      return scaleNumericValue(base, mult);
    }
  }
  const signedArabic = parseSignedArabicValue(trimmed);
  if (signedArabic !== null) return signedArabic;
  return parseSignedArabicOrChinese(trimmed);
}

type SourceNumericExpectation = {
  raw: string;
  acceptedValues: NumericValue[];
  unit?: UnitSpec;
  percentEquivalent?: NumericValue;
};

function matchSourceUnit(
  normalized: string,
  index: number,
  full: string,
  numStr: string,
): { spec: UnitSpec; rawUnit: string; matchedLength: number } | undefined {
  const rawAfter = normalized.slice(index + full.length);
  const leadingWs = /^\s*/.exec(rawAfter)?.[0].length ?? 0;
  const hasWhitespace = leadingWs > 0;
  const tail = rawAfter.slice(leadingWs);
  if (!tail) return undefined;
  for (const spec of UNIT_SPECS) {
    const unitMatch = spec.enPattern.exec(tail);
    if (!unitMatch) continue;
    const matched = unitMatch[0];
    const afterMatch = tail.slice(matched.length);
    if (TRAILING_UNIT_EXPONENT_RE.test(afterMatch)) continue;
    // Avoid misclassifying English decades (e.g. 1990s, the 80s) as seconds.
    if (spec.id === "s" && matched === "s" && !hasWhitespace) {
      const before = normalized.slice(0, index);
      const isFourDigitDecade = /^(?:1\d{2}0|20\d0)$/.test(numStr);
      const isTwoDigitDecade =
        /^[2-9]0$/.test(numStr) && /\b(?:the|early|mid|late)\s+$/i.test(before);
      if (isFourDigitDecade || isTwoDigitDecade) {
        return undefined;
      }
    }
    // Avoid misclassifying currency shorthand (e.g. $5m) as meters.
    if (spec.id === "m" && matched === "m" && !hasWhitespace) {
      const prevChar = index > 0 ? normalized[index - 1] : "";
      if (prevChar === "$" || prevChar === "£" || prevChar === "€" || prevChar === "¥") {
        return undefined;
      }
    }
    return { spec, rawUnit: matched, matchedLength: leadingWs + matched.length };
  }
  return undefined;
}

function parseScientificTenPower(
  mantissaRaw: string,
  expAscii?: string,
  expSup?: string,
): NumericValue | null {
  const trimmedMantissa = mantissaRaw.trim();
  const spokenNeg = SPOKEN_NEGATIVE_PREFIX_RE.exec(trimmedMantissa);
  const mantissaBase = spokenNeg
    ? trimmedMantissa.slice(spokenNeg[0].length)
    : trimmedMantissa;
  const parsedMantissa = parseSignedArabic(mantissaBase);
  const mantissa =
    parsedMantissa === null
      ? null
      : spokenNeg
        ? -Math.abs(parsedMantissa)
        : parsedMantissa;
  const expStr =
    expAscii ??
    (expSup
      ? [...expSup]
          .map((ch) => SUPERSCRIPT_SUBSCRIPT_MAP[ch] ?? ch)
          .join("")
      : "");
  const exp = Number(expStr);
  if (mantissa === null || !Number.isFinite(exp)) return null;
  return makePowerOfTenValue(mantissa, exp);
}

function overlapsConsumedSpan(
  start: number,
  end: number,
  spans: readonly [number, number][],
): boolean {
  return spans.some(
    ([spanStart, spanEnd]) => start < spanEnd && end > spanStart,
  );
}

function parseSourceNumericMatch(
  full: string,
  scaleWord?: string,
): { numStr: string; value: NumericValue } | null {
  const negPrefix = SPOKEN_NEGATIVE_PREFIX_RE.exec(full);
  const rest = negPrefix ? full.slice(negPrefix[0].length) : full;
  const numStr = rest.split(/\s+/)[0].replace(/,/g, "");
  const parsed = parseSignedArabicValue(numStr);
  if (parsed === null) return null;
  const signed: NumericValue = negPrefix
    ? isSymbolicPower(parsed)
      ? { mantissa: -Math.abs(parsed.mantissa), exp: parsed.exp }
      : -Math.abs(parsed)
    : parsed;
  const value =
    scaleWord && scaleWord in ENGLISH_SCALE_MULTIPLIERS
      ? scaleNumericValue(signed, ENGLISH_SCALE_MULTIPLIERS[scaleWord])
      : signed;
  if (value === null) return null;
  return { numStr, value };
}

function matchSourceRangeUpperUnit(
  normalized: string,
  afterLowerIndex: number,
  lowerIndex: number,
): { spec: UnitSpec; rawUnit: string } | undefined {
  const prefix = normalized.slice(0, lowerIndex);
  if (SOURCE_RANGE_ORDINAL_PREFIX_RE.test(prefix)) {
    return undefined;
  }
  const tail = normalized.slice(afterLowerIndex);
  const allowAnd = /\bbetween\s+$/i.test(prefix);
  const connMatch =
    SOURCE_RANGE_CONNECTOR_START_RE.exec(tail) ??
    (allowAnd ? /^\s*and\b\s*/i.exec(tail) : null);
  if (!connMatch) return undefined;

  const upperStart = afterLowerIndex + connMatch[0].length;
  const upperSlice = normalized.slice(upperStart);
  if (!upperSlice) return undefined;

  const sciMatch = SOURCE_SCIENTIFIC_TEN_POWER_START_RE.exec(upperSlice);
  if (sciMatch) {
    const val = parseScientificTenPower(sciMatch[1], sciMatch[2], sciMatch[3]);
    if (val !== null) {
      const matched = matchSourceUnit(
        normalized,
        upperStart,
        sciMatch[0],
        numericValueKey(val),
      );
      if (matched) return { spec: matched.spec, rawUnit: matched.rawUnit };
    }
    return undefined;
  }

  const barePowMatch = SOURCE_BARE_TEN_POWER_START_RE.exec(upperSlice);
  if (barePowMatch) {
    const val = parseScientificTenPower(
      `${barePowMatch[1] ?? ""}1`,
      barePowMatch[2],
      barePowMatch[3],
    );
    if (val !== null) {
      const matched = matchSourceUnit(
        normalized,
        upperStart,
        barePowMatch[0],
        numericValueKey(val),
      );
      if (matched) return { spec: matched.spec, rawUnit: matched.rawUnit };
    }
    return undefined;
  }

  const fracMatch = SOURCE_FRACTION_START_RE.exec(upperSlice);
  if (fracMatch) {
    const parsedNumer = parseSourceNumericMatch(fracMatch[1]);
    const denom = parseSignedArabic(fracMatch[2]);
    if (
      parsedNumer &&
      typeof parsedNumer.value === "number" &&
      denom !== null &&
      denom !== 0
    ) {
      const quotient = parsedNumer.value / denom;
      if (Number.isFinite(quotient)) {
        const matched = matchSourceUnit(
          normalized,
          upperStart,
          fracMatch[0],
          String(quotient),
        );
        if (matched) return { spec: matched.spec, rawUnit: matched.rawUnit };
      }
    }
    return undefined;
  }

  const numMatch = SOURCE_NUMERIC_START_RE.exec(upperSlice);
  if (numMatch) {
    const parsed = parseSourceNumericMatch(
      numMatch[0],
      numMatch[1]?.toLowerCase(),
    );
    if (parsed) {
      const matched = matchSourceUnit(
        normalized,
        upperStart,
        numMatch[0],
        parsed.numStr,
      );
      if (matched) return { spec: matched.spec, rawUnit: matched.rawUnit };
    }
  }

  return undefined;
}

function extractSourceNumericExpectations(
  text: string,
): SourceNumericExpectation[] {
  const results: SourceNumericExpectation[] = [];
  const seen = new Set<string>();
  const normalized = normalizeFullWidthDigits(text);
  const consumedSpans: [number, number][] = [];

  for (const match of normalized.matchAll(SOURCE_SCIENTIFIC_TEN_POWER_RE)) {
    const full = match[0];
    const index = match.index ?? 0;
    const value = parseScientificTenPower(match[1], match[2], match[3]);
    if (value !== null) {
      const valueKey = numericValueKey(value);
      const matchedUnit = matchSourceUnit(
        normalized,
        index,
        full,
        valueKey,
      );
      consumedSpans.push([
        index,
        index + full.length + (matchedUnit?.matchedLength ?? 0),
      ]);
      const unit =
        matchedUnit?.spec ??
        matchSourceRangeUpperUnit(normalized, index + full.length, index)?.spec;
      const key = `${valueKey}|${unit?.id ?? ""}`;
      if (!seen.has(key)) {
        seen.add(key);
        results.push({ raw: full, acceptedValues: [value], unit });
      }
    } else {
      consumedSpans.push([index, index + full.length]);
    }
  }

  for (const match of normalized.matchAll(SOURCE_BARE_TEN_POWER_RE)) {
    const full = match[0];
    const index = match.index ?? 0;
    if (overlapsConsumedSpan(index, index + full.length, consumedSpans)) {
      continue;
    }
    const value = parseScientificTenPower(
      `${match[1] ?? ""}1`,
      match[2],
      match[3],
    );
    if (value !== null) {
      const valueKey = numericValueKey(value);
      const matchedUnit = matchSourceUnit(
        normalized,
        index,
        full,
        valueKey,
      );
      consumedSpans.push([
        index,
        index + full.length + (matchedUnit?.matchedLength ?? 0),
      ]);
      const unit =
        matchedUnit?.spec ??
        matchSourceRangeUpperUnit(normalized, index + full.length, index)?.spec;
      const key = `${valueKey}|${unit?.id ?? ""}`;
      if (!seen.has(key)) {
        seen.add(key);
        results.push({ raw: full, acceptedValues: [value], unit });
      }
    } else {
      consumedSpans.push([index, index + full.length]);
    }
  }

  for (const match of normalized.matchAll(STANDALONE_SI_EXPONENT_UNIT_RE)) {
    const index = match.index ?? 0;
    consumedSpans.push([index, index + match[0].length]);
  }

  for (const match of normalized.matchAll(SOURCE_FRACTION_RE)) {
    const full = match[0];
    const index = match.index ?? 0;
    if (overlapsConsumedSpan(index, index + full.length, consumedSpans)) {
      continue;
    }
    const parsedNumer = parseSourceNumericMatch(match[1]);
    const denom = parseSignedArabic(match[2]);
    if (
      !parsedNumer ||
      typeof parsedNumer.value !== "number" ||
      denom === null ||
      denom === 0
    ) {
      continue;
    }
    const quotient = parsedNumer.value / denom;
    if (!Number.isFinite(quotient)) continue;

    const matchedUnit = matchSourceUnit(
      normalized,
      index,
      full,
      String(quotient),
    );
    consumedSpans.push([
      index,
      index + full.length + (matchedUnit?.matchedLength ?? 0),
    ]);
    const unit =
      matchedUnit?.spec ??
      matchSourceRangeUpperUnit(normalized, index + full.length, index)?.spec;
    const percentEquivalent = unit === undefined ? quotient * 100 : undefined;
    const key = `${numericValueKey(quotient)}|${unit?.id ?? ""}`;
    if (!seen.has(key)) {
      seen.add(key);
      results.push({
        raw: full,
        acceptedValues: [quotient],
        unit,
        percentEquivalent,
      });
    }
  }

  for (const match of normalized.matchAll(SOURCE_NUMERIC_RE)) {
    const full = match[0];
    const index = match.index ?? 0;
    if (overlapsConsumedSpan(index, index + full.length, consumedSpans)) {
      continue;
    }
    const scaleWord = match[1]?.toLowerCase();
    const parsed = parseSourceNumericMatch(full, scaleWord);
    if (!parsed) continue;

    const acceptedValues: NumericValue[] = [parsed.value];
    const matchedUnit = matchSourceUnit(normalized, index, full, parsed.numStr);
    if (matchedUnit) {
      consumedSpans.push([
        index,
        index + full.length + matchedUnit.matchedLength,
      ]);
    }
    const unit =
      matchedUnit?.spec ??
      matchSourceRangeUpperUnit(normalized, index + full.length, index)?.spec;

    const key = `${acceptedValues.map(numericValueKey).join("|")}|${unit?.id ?? ""}`;
    if (!seen.has(key)) {
      seen.add(key);
      results.push({ raw: full, acceptedValues, unit });
    }
  }

  return results;
}

type SourceUnitExpectation = {
  raw: string;
  value: NumericValue;
  unit: UnitSpec;
};

function extractSourceUnitExpectations(text: string): SourceUnitExpectation[] {
  const results: SourceUnitExpectation[] = [];
  const seen = new Set<string>();
  const normalized = normalizeFullWidthDigits(stripCodeAndLatex(text));
  const consumedSpans: [number, number][] = [];

  for (const match of normalized.matchAll(SOURCE_SCIENTIFIC_TEN_POWER_RE)) {
    const full = match[0];
    const index = match.index ?? 0;
    const value = parseScientificTenPower(match[1], match[2], match[3]);
    if (value !== null) {
      const valueKey = numericValueKey(value);
      const matchedUnit = matchSourceUnit(
        normalized,
        index,
        full,
        valueKey,
      );
      consumedSpans.push([
        index,
        index + full.length + (matchedUnit?.matchedLength ?? 0),
      ]);
      const resolvedUnit =
        matchedUnit ??
        matchSourceRangeUpperUnit(normalized, index + full.length, index);
      if (resolvedUnit) {
        const key = `${resolvedUnit.spec.id}|${valueKey}`;
        if (!seen.has(key)) {
          seen.add(key);
          results.push({
            raw: `${full} ${resolvedUnit.rawUnit}`.trim(),
            value,
            unit: resolvedUnit.spec,
          });
        }
      }
    } else {
      consumedSpans.push([index, index + full.length]);
    }
  }

  for (const match of normalized.matchAll(SOURCE_BARE_TEN_POWER_RE)) {
    const full = match[0];
    const index = match.index ?? 0;
    if (overlapsConsumedSpan(index, index + full.length, consumedSpans)) {
      continue;
    }
    const value = parseScientificTenPower(
      `${match[1] ?? ""}1`,
      match[2],
      match[3],
    );
    if (value !== null) {
      const valueKey = numericValueKey(value);
      const matchedUnit = matchSourceUnit(
        normalized,
        index,
        full,
        valueKey,
      );
      consumedSpans.push([
        index,
        index + full.length + (matchedUnit?.matchedLength ?? 0),
      ]);
      const resolvedUnit =
        matchedUnit ??
        matchSourceRangeUpperUnit(normalized, index + full.length, index);
      if (resolvedUnit) {
        const key = `${resolvedUnit.spec.id}|${valueKey}`;
        if (!seen.has(key)) {
          seen.add(key);
          results.push({
            raw: `${full} ${resolvedUnit.rawUnit}`.trim(),
            value,
            unit: resolvedUnit.spec,
          });
        }
      }
    } else {
      consumedSpans.push([index, index + full.length]);
    }
  }

  for (const match of normalized.matchAll(STANDALONE_SI_EXPONENT_UNIT_RE)) {
    const index = match.index ?? 0;
    consumedSpans.push([index, index + match[0].length]);
  }

  for (const match of normalized.matchAll(SOURCE_FRACTION_RE)) {
    const full = match[0];
    const index = match.index ?? 0;
    if (overlapsConsumedSpan(index, index + full.length, consumedSpans)) {
      continue;
    }
    const parsedNumer = parseSourceNumericMatch(match[1]);
    const denom = parseSignedArabic(match[2]);
    if (
      !parsedNumer ||
      typeof parsedNumer.value !== "number" ||
      denom === null ||
      denom === 0
    ) {
      continue;
    }
    const quotient = parsedNumer.value / denom;
    if (!Number.isFinite(quotient)) continue;

    const matchedUnit = matchSourceUnit(
      normalized,
      index,
      full,
      String(quotient),
    );
    consumedSpans.push([
      index,
      index + full.length + (matchedUnit?.matchedLength ?? 0),
    ]);
    const resolvedUnit =
      matchedUnit ??
      matchSourceRangeUpperUnit(normalized, index + full.length, index);
    if (resolvedUnit) {
      const key = `${resolvedUnit.spec.id}|${numericValueKey(quotient)}`;
      if (!seen.has(key)) {
        seen.add(key);
        results.push({
          raw: `${full} ${resolvedUnit.rawUnit}`.trim(),
          value: quotient,
          unit: resolvedUnit.spec,
        });
      }
    }
  }

  for (const match of normalized.matchAll(SOURCE_NUMERIC_RE)) {
    const full = match[0];
    const index = match.index ?? 0;
    if (overlapsConsumedSpan(index, index + full.length, consumedSpans)) {
      continue;
    }
    const scaleWord = match[1]?.toLowerCase();
    const parsed = parseSourceNumericMatch(full, scaleWord);
    if (!parsed) continue;

    const matchedUnit = matchSourceUnit(normalized, index, full, parsed.numStr);
    if (matchedUnit) {
      consumedSpans.push([
        index,
        index + full.length + matchedUnit.matchedLength,
      ]);
    }
    const resolvedUnit =
      matchedUnit ??
      matchSourceRangeUpperUnit(normalized, index + full.length, index);
    if (resolvedUnit) {
      const key = `${resolvedUnit.spec.id}|${numericValueKey(parsed.value)}`;
      if (!seen.has(key)) {
        seen.add(key);
        results.push({
          raw: `${full} ${resolvedUnit.rawUnit}`.trim(),
          value: parsed.value,
          unit: resolvedUnit.spec,
        });
      }
    }
  }

  return results;
}

type TranslationUnitPair = {
  value: NumericValue;
  unit: UnitSpec;
};

function matchZhUnitAtStart(
  tail: string,
): { spec: UnitSpec; matchedLength: number } | null {
  const leadingWs = /^\s*/.exec(tail)?.[0].length ?? 0;
  const trimmed = tail.slice(leadingWs);
  if (!trimmed) return null;
  for (const spec of UNIT_SPECS) {
    const m = spec.zhPattern.exec(trimmed);
    if (m) {
      const afterMatch = trimmed.slice(m[0].length);
      if (TRAILING_UNIT_EXPONENT_RE.test(afterMatch)) continue;
      return { spec, matchedLength: leadingWs + m[0].length };
    }
  }
  return null;
}

function parsePercentRangeUpperBound(afterConn: string): number | null {
  if (/^(?:(?:负|負|零下)\s*|[+-])?百分之/.test(afterConn)) {
    return null;
  }
  const arabicMatch = ARABIC_START_RE.exec(afterConn);
  if (arabicMatch) {
    const afterUpper = afterConn.slice(arabicMatch[0].length);
    if (!BARE_PERCENT_RANGE_BOUNDARY_RE.test(afterUpper)) return null;
    return parseSignedArabic(arabicMatch[0]);
  }
  const cnMatch = CN_NUMERAL_START_RE.exec(afterConn);
  if (cnMatch) {
    const rawUpper = cnMatch[0];
    const afterUpper = afterConn.slice(rawUpper.length);
    const tailFromLastChar = afterConn.slice(rawUpper.length - 1);
    if (CN_METRIC_UNIT_START_RE.test(tailFromLastChar)) return null;
    if (!BARE_PERCENT_RANGE_BOUNDARY_RE.test(afterUpper)) return null;
    return parseSignedArabicOrChinese(rawUpper);
  }
  return null;
}

type RangeUpperMatch = {
  unit: UnitSpec | null;
  scale?: number;
  upperBase?: NumericValue;
  cnMetricPrefixBase?: { scale: number; baseUnit: UnitSpec };
};

function getCnMetricPrefixBase(
  spec: UnitSpec,
  tail: string,
): { scale: number; baseUnit: UnitSpec } | undefined {
  const trimmed = tail.trimStart();
  let baseUnitId: string | null = null;
  if (spec.id === "km" && trimmed.startsWith("千米")) {
    baseUnitId = "m";
  } else if (spec.id === "kg" && trimmed.startsWith("千克")) {
    baseUnitId = "g";
  } else if (spec.id === "kHz" && trimmed.startsWith("千赫")) {
    baseUnitId = "Hz";
  } else if (spec.id === "kW" && trimmed.startsWith("千瓦")) {
    baseUnitId = "W";
  }
  if (!baseUnitId) return undefined;
  const baseUnit = UNIT_SPEC_BY_ID.get(baseUnitId);
  return baseUnit ? { scale: 1e3, baseUnit } : undefined;
}

const CN_TRAILING_SCALE_RE =
  /(万亿|萬億|百万|百萬|千万|千萬|[百佰千仟万萬亿億])$/;

function extractCnTrailingScale(
  rawToken: string,
): { base: number; scale: number } | null {
  const negPrefix = /^(?:负|負|零下)\s*/.exec(rawToken);
  const token = negPrefix ? rawToken.slice(negPrefix[0].length) : rawToken;
  const scaleMatch = CN_TRAILING_SCALE_RE.exec(token);
  if (!scaleMatch) return null;
  const scaleStr = scaleMatch[1];
  const scale = MIXED_CN_SCALES[scaleStr];
  if (!scale) return null;
  const prefix = token.slice(0, -scaleStr.length);
  if (!prefix) return null;
  const base = parseChineseNumeral(prefix);
  const full = parseChineseNumeral(token);
  if (base === null || full === null) return null;
  if (Math.abs(base * scale - full) > 1e-6 * Math.max(1, Math.abs(full))) {
    return null;
  }
  return { base: negPrefix ? -Math.abs(base) : base, scale };
}

function shouldPropagateRangeScale(
  lowerVal: NumericValue,
  upperBase: NumericValue,
  upperScale: number,
): boolean {
  if (typeof lowerVal !== "number" || typeof upperBase !== "number") {
    return false;
  }
  if ((lowerVal < 0) !== (upperBase < 0)) {
    return false;
  }
  return Math.abs(lowerVal) < upperScale && lowerVal <= upperBase;
}

function matchRangeUpperUnit(afterConn: string): RangeUpperMatch | null {
  const fracMatch = ARABIC_FRACTION_START_RE.exec(afterConn);
  if (fracMatch) {
    const denom = parseSignedArabic(fracMatch[2]);
    if (denom !== null && denom !== 0) {
      const afterNext = afterConn.slice(fracMatch[0].length);
      const direct = matchZhUnitAtStart(afterNext);
      if (direct) {
        return {
          unit: direct.spec,
          cnMetricPrefixBase: getCnMetricPrefixBase(direct.spec, afterNext),
        };
      }
    }
    return null;
  }
  const cnFracMatch = CN_FRACTION_START_RE.exec(afterConn);
  if (cnFracMatch) {
    const denom = parseArabicOrChineseToken(cnFracMatch[2]);
    if (denom !== null && denom !== 0) {
      const rawNumer = cnFracMatch[3];
      const tailFromLastChar = afterConn.slice(cnFracMatch[0].length - 1);
      if (
        CN_METRIC_UNIT_START_RE.test(tailFromLastChar) &&
        rawNumer.length > 1
      ) {
        const prefixNumer = parseArabicOrChineseToken(rawNumer.slice(0, -1));
        if (prefixNumer !== null && Number.isFinite(prefixNumer / denom)) {
          const unitFromLast = matchZhUnitAtStart(tailFromLastChar);
          if (unitFromLast) {
            return {
              unit: unitFromLast.spec,
              cnMetricPrefixBase: getCnMetricPrefixBase(
                unitFromLast.spec,
                tailFromLastChar,
              ),
            };
          }
        }
      }
      const numer = parseArabicOrChineseToken(rawNumer);
      if (numer !== null && Number.isFinite(numer / denom)) {
        const afterNext = afterConn.slice(cnFracMatch[0].length);
        const direct = matchZhUnitAtStart(afterNext);
        if (direct) {
          return {
            unit: direct.spec,
            cnMetricPrefixBase: getCnMetricPrefixBase(direct.spec, afterNext),
          };
        }
      }
    }
    return null;
  }
  const arabicMatch = ARABIC_START_RE.exec(afterConn);
  if (arabicMatch) {
    const upperBase = parseSignedArabicValue(arabicMatch[0]) ?? undefined;
    const afterNext = afterConn.slice(arabicMatch[0].length);
    const direct = matchZhUnitAtStart(afterNext);
    if (direct) {
      return {
        unit: direct.spec,
        cnMetricPrefixBase: getCnMetricPrefixBase(direct.spec, afterNext),
      };
    }
    if (!CN_METRIC_UNIT_START_RE.test(afterNext.trimStart())) {
      const cnScale = CN_MIXED_SCALE_START_RE.exec(afterNext);
      if (cnScale) {
        const mult = MIXED_CN_SCALES[cnScale[1]];
        const scaled = matchZhUnitAtStart(afterNext.slice(cnScale[0].length));
        if (mult) {
          return {
            unit: scaled?.spec ?? null,
            scale: mult,
            upperBase,
          };
        }
      }
    }
    const enScale = EN_SCALE_START_RE.exec(afterNext);
    if (enScale) {
      const mult = ENGLISH_SCALE_MULTIPLIERS[enScale[1].toLowerCase()];
      const scaled = matchZhUnitAtStart(afterNext.slice(enScale[0].length));
      if (mult) {
        return {
          unit: scaled?.spec ?? null,
          scale: mult,
          upperBase,
        };
      }
    }
    return null;
  }
  const cnMatch = CN_NUMERAL_START_RE.exec(afterConn);
  if (cnMatch) {
    const rawNext = cnMatch[0];
    const afterNext = afterConn.slice(rawNext.length);
    const tailFromLastChar = afterConn.slice(rawNext.length - 1);
    if (CN_METRIC_UNIT_START_RE.test(tailFromLastChar)) {
      const negPrefix = /^(?:负|負|零下)\s*/.exec(rawNext);
      const nextToken = negPrefix
        ? rawNext.slice(negPrefix[0].length)
        : rawNext;
      if (nextToken.length > 1) {
        const unitFromLast = matchZhUnitAtStart(tailFromLastChar);
        if (unitFromLast) {
          return {
            unit: unitFromLast.spec,
            cnMetricPrefixBase: getCnMetricPrefixBase(
              unitFromLast.spec,
              tailFromLastChar,
            ),
          };
        }
      }
      return null;
    }
    const direct = matchZhUnitAtStart(afterNext);
    const trailingScale = extractCnTrailingScale(rawNext);
    if (direct || trailingScale) {
      return {
        unit: direct?.spec ?? null,
        scale: trailingScale?.scale,
        upperBase: trailingScale?.base,
      };
    }
  }
  return null;
}

function extractTranslationUnitPairs(text: string): TranslationUnitPair[] {
  const pairs: TranslationUnitPair[] = [];
  let remaining = normalizeFullWidthDigits(stripCodeAndLatex(text));

  // 0. Prefix-per Chinese compound units (e.g. 每公斤5毫克 -> 5 mg/kg, 每秒300米 -> 300 m/s)
  for (const rule of PREFIX_PER_COMPOUND_RULES) {
    remaining = remaining.replace(rule.pattern, (full, valueRaw: string) => {
      const val = parsePrefixPerValue(valueRaw);
      if (val !== null) {
        pairs.push({ value: val, unit: rule.spec });
        return " ".repeat(full.length);
      }
      return full;
    });
  }

  // 1. Scientific notation with × 10^n, × 10ⁿ, or spoken Chinese 乘以10的n次方 / 10的n次方 followed by a unit
  remaining = remaining.replace(
    SCIENTIFIC_TEN_POWER_RE,
    (full, mantissaRaw: string, expAscii?: string, expSup?: string, offset?: number) => {
      const val = parseScientificTenPower(mantissaRaw, expAscii, expSup);
      if (val !== null) {
        const tail = remaining.slice((offset ?? 0) + full.length);
        const unitMatch = matchZhUnitAtStart(tail);
        if (unitMatch) {
          pairs.push({ value: val, unit: unitMatch.spec });
        }
      }
      return " ".repeat(full.length);
    },
  );
  remaining = remaining.replace(
    SPOKEN_CN_SCIENTIFIC_TEN_POWER_RE,
    (
      full,
      mantissaRaw: string,
      expSignRaw?: string,
      expRaw?: string,
      offset?: number,
    ) => {
      const val = parseSpokenCnScientificTenPower(
        mantissaRaw,
        expSignRaw,
        expRaw,
      );
      if (val !== null) {
        const tail = remaining.slice((offset ?? 0) + full.length);
        const unitMatch = matchZhUnitAtStart(tail);
        if (unitMatch) {
          pairs.push({ value: val, unit: unitMatch.spec });
        }
      }
      return " ".repeat(full.length);
    },
  );
  remaining = remaining.replace(
    BARE_TEN_POWER_RE,
    (
      full,
      signRaw?: string,
      expAscii?: string,
      expSup?: string,
      offset?: number,
    ) => {
      const val = parseScientificTenPower(
        `${signRaw ?? ""}1`,
        expAscii,
        expSup,
      );
      if (val !== null) {
        const tail = remaining.slice((offset ?? 0) + full.length);
        const unitMatch = matchZhUnitAtStart(tail);
        if (unitMatch) {
          pairs.push({ value: val, unit: unitMatch.spec });
        }
      }
      return " ".repeat(full.length);
    },
  );
  remaining = remaining.replace(
    SPOKEN_CN_BARE_TEN_POWER_RE,
    (
      full,
      signRaw?: string,
      expSignRaw?: string,
      expRaw?: string,
      offset?: number,
    ) => {
      const val = parseSpokenCnBareTenPower(signRaw, expSignRaw, expRaw);
      if (val !== null) {
        const tail = remaining.slice((offset ?? 0) + full.length);
        const unitMatch = matchZhUnitAtStart(tail);
        if (unitMatch) {
          pairs.push({ value: val, unit: unitMatch.spec });
        }
      }
      return " ".repeat(full.length);
    },
  );

  // 2. Chinese prefix percentages (e.g. 百分之零点五 -> 0.5%, 百分之百 -> 100%, 百分之95 -> 95%, 百分之十到二十 -> 10%, 20%)
  remaining = remaining.replace(
    CN_PERCENT_PREFIX_RE,
    (full, signRaw: string, numRaw: string, offset: number) => {
      const val = parseArabicOrChineseToken(numRaw);
      if (val !== null) {
        pairs.push({
          value: signRaw ? -Math.abs(val) : val,
          unit: PERCENT_UNIT_SPEC,
        });
        const tail = remaining.slice(offset + full.length);
        const rangeMatch = RANGE_CONNECTOR_START_RE.exec(tail);
        if (rangeMatch) {
          const afterConn = tail.slice(rangeMatch[0].length);
          const upperVal = parsePercentRangeUpperBound(afterConn);
          if (upperVal !== null) {
            pairs.push({ value: upperVal, unit: PERCENT_UNIT_SPEC });
          }
        }
      }
      return " ".repeat(full.length);
    },
  );

  // 3. Chinese 成 percentages (e.g. 三成 -> 30%)
  remaining = remaining.replace(
    CN_AMBIGUOUS_CHENG_RE,
    (full, digitRaw: string) => {
      const digit = parseChineseNumeral(digitRaw);
      if (digit !== null) {
        pairs.push({ value: digit * 10, unit: PERCENT_UNIT_SPEC });
      }
      return " ".repeat(full.length);
    },
  );

  // 4a. Idiomatic Chinese 一半 / 半数 (0.5 + trailing unit, or 50% without a unit)
  remaining = remaining.replace(
    /(?:一半|半数)/g,
    (full, offset: number) => {
      const tail = remaining.slice(offset + full.length);
      const unitMatch = matchZhUnitAtStart(tail);
      if (unitMatch) {
        pairs.push({ value: 0.5, unit: unitMatch.spec });
      } else {
        pairs.push({ value: 50, unit: PERCENT_UNIT_SPEC });
      }
      return " ".repeat(full.length);
    },
  );

  // 4b. Idiomatic Chinese plus-half + unit (e.g. 一个半小时 -> 1.5 h, 两半小时 -> 2.5 h)
  remaining = remaining.replace(
    CN_AMBIGUOUS_PLUS_HALF_RE,
    (full, unitPrefix?: string, barePrefix?: string, offset?: number) => {
      const raw = unitPrefix || barePrefix || "";
      const base = parseChineseNumeral(raw);
      const tail = remaining.slice((offset ?? 0) + full.length);
      const unitMatch = matchZhUnitAtStart(tail);
      if (base !== null && unitMatch) {
        pairs.push({ value: base + 0.5, unit: unitMatch.spec });
      }
      return " ".repeat(full.length);
    },
  );

  // 5. Bare idiomatic Chinese half + unit (e.g. 半小时 -> 0.5 h, 半个小时 -> 0.5 h)
  remaining = remaining.replace(
    /半(?:个)?/g,
    (full, offset: number) => {
      const tail = remaining.slice(offset + full.length);
      const unitMatch = matchZhUnitAtStart(tail);
      if (unitMatch) {
        pairs.push({ value: 0.5, unit: unitMatch.spec });
      }
      return " ".repeat(full.length);
    },
  );

  // 5b. Arabic fractions followed by a unit (e.g. 1/2 小时 -> 0.5 h, 1/4 毫克 -> 0.25 mg)
  const fractionConsumedSpans: Array<[number, number]> = [];
  for (const match of remaining.matchAll(ARABIC_FRACTION_RE)) {
    const full = match[0];
    const index = match.index ?? 0;
    const numer = parseSignedArabic(match[1]);
    const denom = parseSignedArabic(match[2]);
    if (numer === null || denom === null || denom === 0) {
      continue;
    }
    const quotient = numer / denom;
    if (!Number.isFinite(quotient)) {
      continue;
    }
    const afterFrac = index + full.length;
    const tail = remaining.slice(afterFrac);
    const directUnit = matchZhUnitAtStart(tail);
    if (directUnit) {
      pairs.push({ value: quotient, unit: directUnit.spec });
      fractionConsumedSpans.push([index, afterFrac + directUnit.matchedLength]);
    } else {
      const rangeMatch = RANGE_CONNECTOR_START_RE.exec(tail);
      if (rangeMatch) {
        const upper = matchRangeUpperUnit(tail.slice(rangeMatch[0].length));
        if (upper?.unit) {
          pairs.push({ value: quotient, unit: upper.unit });
        }
      }
      fractionConsumedSpans.push([index, afterFrac]);
    }
  }
  if (fractionConsumedSpans.length > 0) {
    const chars = remaining.split("");
    for (const [start, end] of fractionConsumedSpans) {
      for (let i = start; i < end && i < chars.length; i++) {
        chars[i] = " ";
      }
    }
    remaining = chars.join("");
  }

  // 5c. Chinese verbal fractions followed by a unit (e.g. 四分之一毫克 -> 0.25 mg, 千分之一克 -> 0.001 g)
  const cnFractionConsumedSpans: Array<[number, number]> = [];
  for (const match of remaining.matchAll(CN_FRACTION_RE)) {
    const full = match[0];
    const index = match.index ?? 0;
    const sign = match[1] ? -1 : 1;
    const denom = parseArabicOrChineseToken(match[2]);
    const rawNumer = match[3];
    const afterFrac = index + full.length;
    if (denom === null || denom === 0) {
      if (denom === 0) {
        cnFractionConsumedSpans.push([index, afterFrac]);
      }
      continue;
    }
    const tailFromLastChar = remaining.slice(afterFrac - 1);
    if (
      CN_METRIC_UNIT_START_RE.test(tailFromLastChar) &&
      rawNumer.length > 1
    ) {
      const prefixNumer = parseArabicOrChineseToken(rawNumer.slice(0, -1));
      const unitFromLast = matchZhUnitAtStart(tailFromLastChar);
      if (prefixNumer !== null && unitFromLast) {
        const quotient = (sign * prefixNumer) / denom;
        if (Number.isFinite(quotient)) {
          pairs.push({ value: quotient, unit: unitFromLast.spec });
          cnFractionConsumedSpans.push([
            index,
            afterFrac - 1 + unitFromLast.matchedLength,
          ]);
          continue;
        }
      }
    }
    const numer = parseArabicOrChineseToken(rawNumer);
    if (numer === null) {
      continue;
    }
    const quotient = (sign * numer) / denom;
    if (!Number.isFinite(quotient)) {
      cnFractionConsumedSpans.push([index, afterFrac]);
      continue;
    }
    const tail = remaining.slice(afterFrac);
    const directUnit = matchZhUnitAtStart(tail);
    if (directUnit) {
      pairs.push({ value: quotient, unit: directUnit.spec });
      cnFractionConsumedSpans.push([
        index,
        afterFrac + directUnit.matchedLength,
      ]);
    } else {
      const rangeMatch = RANGE_CONNECTOR_START_RE.exec(tail);
      if (rangeMatch) {
        const upper = matchRangeUpperUnit(tail.slice(rangeMatch[0].length));
        if (upper?.unit) {
          pairs.push({ value: quotient, unit: upper.unit });
        }
      }
      cnFractionConsumedSpans.push([index, afterFrac]);
    }
  }
  if (cnFractionConsumedSpans.length > 0) {
    const chars = remaining.split("");
    for (const [start, end] of cnFractionConsumedSpans) {
      for (let i = start; i < end && i < chars.length; i++) {
        chars[i] = " ";
      }
    }
    remaining = chars.join("");
  }

  // 6. Arabic numbers (+ optional Chinese/English scale word) followed by a unit
  // Track consumed spans so metric unit prefixes like 千 in 2千米 are not re-parsed as Chinese numerals.
  const preStep6Remaining = remaining;
  const consumedSpans: Array<[number, number]> = [];
  for (const match of remaining.matchAll(ARABIC_NUMBER_RE)) {
    const full = match[0];
    const index = match.index ?? 0;
    const val = parseSignedArabicValue(full);
    if (val === null) continue;
    const afterNum = index + full.length;
    const tail = remaining.slice(afterNum);

    const directUnit = matchZhUnitAtStart(tail);
    if (directUnit) {
      pairs.push({ value: val, unit: directUnit.spec });
      consumedSpans.push([index, afterNum + directUnit.matchedLength]);
      continue;
    }

    const cnScaleMatch = CN_MIXED_SCALE_START_RE.exec(tail);
    if (cnScaleMatch && !CN_METRIC_UNIT_START_RE.test(tail.trimStart())) {
      const mult = MIXED_CN_SCALES[cnScaleMatch[1]];
      const afterScale = tail.slice(cnScaleMatch[0].length);
      const scaledUnit = matchZhUnitAtStart(afterScale);
      if (mult && scaledUnit) {
        const scaled = scaleNumericValue(val, mult);
        if (scaled !== null) {
          pairs.push({ value: scaled, unit: scaledUnit.spec });
          consumedSpans.push([
            index,
            afterNum + cnScaleMatch[0].length + scaledUnit.matchedLength,
          ]);
          continue;
        }
      }
      if (mult && !scaledUnit) {
        const scaled = scaleNumericValue(val, mult);
        const rangeAfterScale = RANGE_CONNECTOR_START_RE.exec(afterScale);
        if (scaled !== null && rangeAfterScale) {
          const upper = matchRangeUpperUnit(
            afterScale.slice(rangeAfterScale[0].length),
          );
          if (upper?.unit) {
            const inheritedUnit =
              upper.cnMetricPrefixBase?.scale === mult
                ? upper.cnMetricPrefixBase.baseUnit
                : upper.unit;
            pairs.push({ value: scaled, unit: inheritedUnit });
            consumedSpans.push([index, afterNum + cnScaleMatch[0].length]);
            continue;
          }
        }
      }
    }

    const enScaleMatch = EN_SCALE_START_RE.exec(tail);
    if (enScaleMatch) {
      const mult = ENGLISH_SCALE_MULTIPLIERS[enScaleMatch[1].toLowerCase()];
      const afterScale = tail.slice(enScaleMatch[0].length);
      const scaledUnit = matchZhUnitAtStart(afterScale);
      if (mult && scaledUnit) {
        const scaled = scaleNumericValue(val, mult);
        if (scaled !== null) {
          pairs.push({ value: scaled, unit: scaledUnit.spec });
          consumedSpans.push([
            index,
            afterNum + enScaleMatch[0].length + scaledUnit.matchedLength,
          ]);
          continue;
        }
      }
    }

    const rangeMatch = RANGE_CONNECTOR_START_RE.exec(tail);
    if (rangeMatch) {
      const afterConn = tail.slice(rangeMatch[0].length);
      const upper = matchRangeUpperUnit(afterConn);
      if (upper?.unit) {
        const propagatedVal =
          upper.scale &&
          upper.upperBase !== undefined &&
          shouldPropagateRangeScale(val, upper.upperBase, upper.scale)
            ? scaleNumericValue(val, upper.scale)
            : val;
        if (propagatedVal !== null) {
          pairs.push({ value: propagatedVal, unit: upper.unit });
        }
      }
    }
  }

  if (consumedSpans.length > 0) {
    const chars = remaining.split("");
    for (const [start, end] of consumedSpans) {
      for (let i = start; i < end && i < chars.length; i++) {
        chars[i] = " ";
      }
    }
    remaining = chars.join("");
  }

  // 7. Chinese numerals followed by a unit (e.g. 两千米 -> 2 km / 2000 m, 五千瓦 -> 5 kW, 零点二五毫克 -> 0.25 mg)
  for (const match of remaining.matchAll(CN_NUMERAL_RE)) {
    const rawToken = match[0];
    const negPrefix = /^(?:负|負|零下)\s*/.exec(rawToken);
    const sign = negPrefix ? -1 : 1;
    const token = negPrefix ? rawToken.slice(negPrefix[0].length) : rawToken;
    const index = match.index ?? 0;
    const tailAfter = remaining.slice(index + rawToken.length);
    const tailFromLastChar = remaining.slice(index + rawToken.length - 1);

    if (CN_METRIC_UNIT_START_RE.test(tailFromLastChar)) {
      const prefix = token.slice(0, -1);
      if (!prefix) {
        continue;
      }
      const unitFromLast = matchZhUnitAtStart(tailFromLastChar);
      if (unitFromLast) {
        const prefixVal = parseChineseNumeral(prefix);
        if (prefixVal !== null) {
          pairs.push({ value: sign * prefixVal, unit: unitFromLast.spec });
        }
      }
      const unitAfter = matchZhUnitAtStart(tailAfter);
      if (unitAfter) {
        const fullVal = parseChineseNumeral(token);
        if (fullVal !== null) {
          pairs.push({ value: sign * fullVal, unit: unitAfter.spec });
        }
      }
      continue;
    }

    const unitAfter = matchZhUnitAtStart(tailAfter);
    if (unitAfter) {
      const parsed = parseChineseNumeral(token);
      if (parsed !== null) {
        pairs.push({ value: sign * parsed, unit: unitAfter.spec });
      }
      continue;
    }

    const preStep6TailAfter = preStep6Remaining.slice(index + rawToken.length);
    const rangeMatch = RANGE_CONNECTOR_START_RE.exec(preStep6TailAfter);
    if (rangeMatch) {
      const parsed = parseChineseNumeral(token);
      if (parsed !== null) {
        const afterConn = preStep6TailAfter.slice(rangeMatch[0].length);
        const upper = matchRangeUpperUnit(afterConn);
        if (upper?.unit) {
          const lowerVal = sign * parsed;
          const lowerTrailingScale = extractCnTrailingScale(rawToken);
          const inheritedUnit =
            lowerTrailingScale &&
            upper.cnMetricPrefixBase?.scale === lowerTrailingScale.scale
              ? upper.cnMetricPrefixBase.baseUnit
              : upper.unit;
          const propagatedVal =
            upper.scale &&
            upper.upperBase !== undefined &&
            shouldPropagateRangeScale(lowerVal, upper.upperBase, upper.scale)
              ? scaleNumericValue(lowerVal, upper.scale)
              : lowerVal;
          if (propagatedVal !== null) {
            pairs.push({ value: propagatedVal, unit: inheritedUnit });
          }
        }
      }
    }
  }

  return pairs;
}

function maskMeasurementExponentUnitSpans(text: string): string {
  const maskedSpans: [number, number][] = [];

  const recordExponentUnitAt = (unitStart: number): boolean => {
    const unitMatch = matchZhUnitAtStart(text.slice(unitStart));
    if (!unitMatch) return false;
    const unitEnd = unitStart + unitMatch.matchedLength;
    if (UNIT_EXPONENT_DIGIT_RE.test(text.slice(unitStart, unitEnd))) {
      maskedSpans.push([unitStart, unitEnd]);
      return true;
    }
    return false;
  };

  // 1. Scientific notation followed by an exponent-bearing unit (e.g. 3 × 10^2 米², 10^2 m^2)
  for (const re of [
    SCIENTIFIC_TEN_POWER_RE,
    SPOKEN_CN_SCIENTIFIC_TEN_POWER_RE,
    BARE_TEN_POWER_RE,
    SPOKEN_CN_BARE_TEN_POWER_RE,
  ]) {
    for (const match of text.matchAll(re)) {
      const start = match.index ?? 0;
      const end = start + match[0].length;
      if (overlapsConsumedSpan(start, end, maskedSpans)) continue;
      recordExponentUnitAt(end);
    }
  }

  // 2. Arabic numbers (+ optional Chinese/English scale word) followed by an exponent-bearing unit
  for (const match of text.matchAll(ARABIC_NUMBER_RE)) {
    const start = match.index ?? 0;
    const end = start + match[0].length;
    if (overlapsConsumedSpan(start, end, maskedSpans)) continue;
    if (recordExponentUnitAt(end)) continue;

    const tail = text.slice(end);
    const cnScale = CN_MIXED_SCALE_START_RE.exec(tail);
    if (cnScale && recordExponentUnitAt(end + cnScale[0].length)) continue;

    const enScale = EN_SCALE_START_RE.exec(tail);
    if (enScale) {
      recordExponentUnitAt(end + enScale[0].length);
    }
  }

  // 3. Chinese numerals followed by an exponent-bearing unit (e.g. 二十五米², 九点八米每二次方秒, 两千米²)
  for (const match of text.matchAll(CN_NUMERAL_RE)) {
    const rawToken = match[0];
    const start = match.index ?? 0;
    const end = start + rawToken.length;
    if (overlapsConsumedSpan(start, end, maskedSpans)) continue;

    const negPrefix = /^(?:负|負|零下)\s*/.exec(rawToken);
    const token = negPrefix ? rawToken.slice(negPrefix[0].length) : rawToken;
    const tailFromLastChar = text.slice(end - 1);
    if (CN_METRIC_UNIT_START_RE.test(tailFromLastChar) && token.length > 1) {
      if (recordExponentUnitAt(end - 1)) continue;
    }
    recordExponentUnitAt(end);
  }

  // 4. Idiomatic Chinese half expressions followed by an exponent-bearing unit (e.g. 半米², 一个半米²)
  for (const re of [/(?:一半|半数|半(?:个)?)/g, CN_AMBIGUOUS_PLUS_HALF_RE]) {
    for (const match of text.matchAll(re)) {
      const start = match.index ?? 0;
      const end = start + match[0].length;
      if (overlapsConsumedSpan(start, end, maskedSpans)) continue;
      recordExponentUnitAt(end);
    }
  }

  if (maskedSpans.length === 0) return text;
  const chars = text.split("");
  for (const [start, end] of maskedSpans) {
    for (let i = start; i < end && i < chars.length; i++) {
      chars[i] = " ";
    }
  }
  return chars.join("");
}

function extractTranslationNumbers(text: string): NumericValue[] {
  const values: NumericValue[] = [];

  // 0. Consume complete exponent-bearing unit spans attached to measurements and strip unambiguous
  // standalone SI/Chinese exponent unit tokens so unit exponents are not counted as standalone numbers,
  // while preserving standalone algebraic exponents (e.g. m^2, m²).
  // Then extract explicit scientific notation with × 10^n, × 10ⁿ, or spoken Chinese 乘以10的n次方 / 10的n次方 before stripping superscripts
  let remaining = maskMeasurementExponentUnitSpans(
    normalizeFullWidthDigits(text),
  )
    .replace(STANDALONE_SI_EXPONENT_UNIT_RE, " ")
    .replace(STANDALONE_ZH_EXPONENT_UNIT_RE, " ")
    .replace(
      SCIENTIFIC_TEN_POWER_RE,
      (_full, mantissaRaw: string, expAscii?: string, expSup?: string) => {
        const val = parseScientificTenPower(mantissaRaw, expAscii, expSup);
        if (val !== null) values.push(val);
        return " ";
      },
    )
    .replace(
      SPOKEN_CN_SCIENTIFIC_TEN_POWER_RE,
      (_full, mantissaRaw: string, expSignRaw?: string, expRaw?: string) => {
        const val = parseSpokenCnScientificTenPower(
          mantissaRaw,
          expSignRaw,
          expRaw,
        );
        if (val !== null) values.push(val);
        return " ";
      },
    )
    .replace(
      BARE_TEN_POWER_RE,
      (_full, signRaw?: string, expAscii?: string, expSup?: string) => {
        const val = parseScientificTenPower(
          `${signRaw ?? ""}1`,
          expAscii,
          expSup,
        );
        if (val !== null) values.push(val);
        return " ";
      },
    )
    .replace(
      SPOKEN_CN_BARE_TEN_POWER_RE,
      (_full, signRaw?: string, expSignRaw?: string, expRaw?: string) => {
        const val = parseSpokenCnBareTenPower(signRaw, expSignRaw, expRaw);
        if (val !== null) values.push(val);
        return " ";
      },
    );

  // 1. Extract Unicode superscript and subscript digit runs as standalone numbers (e.g. x² -> 2, a₁₂ -> 12)
  remaining = remaining
    .replace(/[⁺⁻]?[⁰¹²³⁴⁵⁶⁷⁸⁹]+/g, (run) => {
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

  // 2. Extract Chinese fraction / percentage expressions (e.g. 百分之零点五 -> 0.5 & 0.005, 四分之一 -> 0.25)
  remaining = remaining.replace(
    CN_FRACTION_RE,
    (_full, signRaw: string, denomRaw: string, numerRaw: string) => {
      const denom = parseArabicOrChineseToken(denomRaw);
      const numer = parseArabicOrChineseToken(numerRaw);
      if (denom === null || numer === null || denom === 0) {
        return " ";
      }
      const sign = signRaw ? -1 : 1;
      const isScalePrefix =
        denomRaw === "百" ||
        denomRaw === "一百" ||
        denomRaw === "千" ||
        denomRaw === "一千" ||
        denomRaw === "万" ||
        denomRaw === "一万" ||
        denomRaw === "萬" ||
        denomRaw === "一萬";
      values.push((sign * numer) / denom);
      if (isScalePrefix) {
        values.push(sign * numer);
      }
      return " ";
    },
  );

  // 2a. Extract Arabic a/b fractions before metric-unit and bare Arabic passes (e.g. 3/4 -> 0.75)
  remaining = remaining.replace(
    ARABIC_FRACTION_RE,
    (full, numerRaw: string, denomRaw: string) => {
      const numer = parseSignedArabic(numerRaw);
      const denom = parseSignedArabic(denomRaw);
      if (numer === null || denom === null || denom === 0) {
        return full;
      }
      const quotient = numer / denom;
      if (Number.isFinite(quotient)) {
        values.push(quotient);
      }
      return " ".repeat(full.length);
    },
  );

  // 2b. Extract scoped candidate values for idiomatic Chinese numeric phrasings
  // (e.g. 一半 -> 0.5, 三成 -> 30 & 0.3, 一个半 -> 1.5, 两兆 -> 2e6 & 2e12) without
  // suppressing missing_numeric_token checks for unrelated explicit numbers in the same group.
  remaining = remaining
    .replace(CN_AMBIGUOUS_HALF_RE, () => {
      values.push(0.5);
      values.push(50);
      return " ";
    })
    .replace(CN_AMBIGUOUS_PLUS_HALF_RE, (_full, unitPrefix?: string, barePrefix?: string) => {
      const raw = unitPrefix || barePrefix || "";
      const base = parseChineseNumeral(raw);
      if (base !== null) {
        values.push(base + 0.5);
      }
      return " ";
    })
    .replace(CN_AMBIGUOUS_CHENG_RE, (_full, digitRaw: string) => {
      const digit = parseChineseNumeral(digitRaw);
      if (digit !== null) {
        values.push(digit * 10);
        values.push(digit / 10);
      }
      return " ";
    })
    .replace(CN_AMBIGUOUS_ZHAO_JING_RE, (_full, numRaw: string, unitChar: string) => {
      const base = parseArabicOrChineseToken(numRaw);
      if (base !== null) {
        if (unitChar === "兆") {
          values.push(base * 1e6);
          values.push(base * 1e12);
        } else if (unitChar === "京") {
          values.push(base * 1e16);
        }
      }
      return " ";
    })
    .replace(CN_AMBIGUOUS_NIAN_SA_RE, (ch) => {
      values.push(ch === "廿" ? 20 : 30);
      return " ";
    });

  // 3a. Extract Arabic numbers followed by Chinese metric/SI units (e.g. 2千米 -> 2, 5千瓦 -> 5, 1013百帕 -> 1013)
  // before MIXED_SCALE_RE so unit prefixes like 千/百 are not treated as numeric scale multipliers.
  const preStep3Remaining = remaining;
  remaining = remaining.replace(
    ARABIC_WITH_CN_METRIC_UNIT_RE,
    (full, numPart: string) => {
      const val = parseSignedArabicValue(numPart);
      if (val !== null) values.push(val);
      return " ".repeat(full.length);
    },
  );

  // 3b. Extract Arabic numbers with explicit English scale words (e.g. 2 million -> 2000000)
  remaining = remaining.replace(
    TRANSLATION_ENGLISH_SCALE_RE,
    (full, numPart: string, scaleWord: string) => {
      const base = parseSignedArabicValue(numPart);
      const mult = ENGLISH_SCALE_MULTIPLIERS[scaleWord.toLowerCase()];
      if (base !== null && mult) {
        const scaled = scaleNumericValue(base, mult);
        if (scaled !== null) values.push(scaled);
      }
      return " ".repeat(full.length);
    },
  );

  // 3c. Extract mixed Arabic + Chinese scale expressions (e.g. 1.2万 -> 12000, 200万 -> 2000000)
  remaining = remaining.replace(
    MIXED_SCALE_RE,
    (full, numPart: string, scaleUnit: string) => {
      const base = parseSignedArabicValue(numPart);
      const mult = MIXED_CN_SCALES[scaleUnit];
      if (base !== null && mult) {
        const scaled = scaleNumericValue(base, mult);
        if (scaled !== null) values.push(scaled);
      }
      return " ".repeat(full.length);
    },
  );

  // 4. Extract complete Arabic numeric values (exact tokens, skipping embedded identifiers)
  // Propagate trailing Chinese/English scale multipliers from adjacent range upper bounds (e.g. 1 到 2 万米 -> 10000).
  for (const match of remaining.matchAll(ARABIC_NUMBER_RE)) {
    const full = match[0];
    const index = match.index ?? 0;
    const val = parseSignedArabicValue(full);
    if (val !== null) {
      let pushed: NumericValue = val;
      const tail = preStep3Remaining.slice(index + full.length);
      const rangeMatch = RANGE_CONNECTOR_START_RE.exec(tail);
      if (rangeMatch) {
        const afterConn = tail.slice(rangeMatch[0].length);
        const upper = matchRangeUpperUnit(afterConn);
        if (
          upper?.scale &&
          upper.upperBase !== undefined &&
          shouldPropagateRangeScale(val, upper.upperBase, upper.scale)
        ) {
          const scaled = scaleNumericValue(val, upper.scale);
          if (scaled !== null) pushed = scaled;
        }
      }
      values.push(pushed);
    }
  }
  remaining = remaining.replace(ARABIC_NUMBER_RE, (full) =>
    " ".repeat(full.length),
  );

  // 5. Extract Chinese place-value and decimal numerals (e.g. 两百 -> 200, 一千二百 -> 1200, 零点五 -> 0.5, 负五 -> -5)
  for (const match of remaining.matchAll(CN_NUMERAL_RE)) {
    const rawToken = match[0];
    const negPrefix = /^(?:负|負|零下)\s*/.exec(rawToken);
    const sign = negPrefix ? -1 : 1;
    const token = negPrefix ? rawToken.slice(negPrefix[0].length) : rawToken;
    const index = match.index ?? 0;
    const tailFromLastChar = remaining.slice(index + rawToken.length - 1);
    if (CN_METRIC_UNIT_START_RE.test(tailFromLastChar)) {
      const prefix = token.slice(0, -1);
      if (!prefix) {
        continue;
      }
      const prefixVal = parseChineseNumeral(prefix);
      const fullVal = parseChineseNumeral(token);
      if (prefixVal !== null) values.push(sign * prefixVal);
      if (fullVal !== null) values.push(sign * fullVal);
      continue;
    }

    const parsed = parseChineseNumeral(token);
    if (parsed !== null) {
      let pushed: NumericValue = sign * parsed;
      const tail = preStep3Remaining.slice(index + rawToken.length);
      const rangeMatch = RANGE_CONNECTOR_START_RE.exec(tail);
      if (rangeMatch) {
        const afterConn = tail.slice(rangeMatch[0].length);
        const upper = matchRangeUpperUnit(afterConn);
        if (
          upper?.scale &&
          upper.upperBase !== undefined &&
          shouldPropagateRangeScale(pushed, upper.upperBase, upper.scale)
        ) {
          const scaled = scaleNumericValue(pushed, upper.scale);
          if (scaled !== null) pushed = scaled;
        }
      }
      values.push(pushed);
    }
  }

  return values;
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
      const cleanedTranslation = stripFormulasAndCode(translation);
      const cjkCount = (cleanedTranslation.match(CJK_CHAR_RE) ?? []).length;
      const sourceWords = sourceProse.match(/[a-zA-Z]{2,}/g) ?? [];
      const sourceAlphaChars = sourceWords.reduce((n, w) => n + w.length, 0);

      if (sourceWords.length >= 4 && sourceAlphaChars >= 20) {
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

      // 2. Missing numeric / equation tokens check (exact numeric value or equivalent quantity comparison)
      const numericExpectations = extractSourceNumericExpectations(sourceEnglish);
      const unitExpectations = extractSourceUnitExpectations(sourceEnglish);
      const needsUnitPairs =
        unitExpectations.length > 0 ||
        numericExpectations.some(
          (expected) =>
            expected.unit !== undefined ||
            expected.percentEquivalent !== undefined,
        );
      const transUnitPairs = needsUnitPairs
        ? extractTranslationUnitPairs(translation)
        : [];
      if (numericExpectations.length > 0) {
        const transValues = extractTranslationNumbers(translation);
        const missing = numericExpectations.filter((expected) => {
          const hasDirectNumber = expected.acceptedValues.some((target) =>
            transValues.some((actual) => numericValuesEqual(actual, target)),
          );
          if (hasDirectNumber) return false;
          if (expected.percentEquivalent !== undefined) {
            const hasEquivalentPercent = transUnitPairs.some(
              (pair) =>
                pair.unit.dimension === "percent" &&
                numericValuesEqual(pair.value, expected.percentEquivalent!),
            );
            if (hasEquivalentPercent) return false;
          }
          if (expected.unit) {
            const hasEquivalentQuantity = expected.acceptedValues.some(
              (target) => {
                const sourceSi = scaleNumericValue(target, expected.unit!.siFactor);
                if (sourceSi === null) return false;
                return transUnitPairs.some((pair) => {
                  if (pair.unit.dimension !== expected.unit!.dimension) {
                    return false;
                  }
                  const pairSi = scaleNumericValue(
                    pair.value,
                    pair.unit.siFactor,
                  );
                  return pairSi !== null && numericValuesEqual(pairSi, sourceSi);
                });
              },
            );
            if (hasEquivalentQuantity) return false;
          }
          return true;
        });
        if (missing.length > 0) {
          issues.push({
            code: "missing_numeric_token",
            groupIndex: idx,
            ids: group.ids,
            detail: `Missing numeric token(s): ${missing.map((m) => m.raw).join(", ")}`,
          });
        }
      }

      // 2b. Negation polarity preservation check (use stripCodeAndLatex so uppercase NOT/NEVER/NO are preserved)
      const sourceNegationText = stripNonNegatingEnglishCues(
        stripCodeAndLatex(sourceEnglish),
      );
      const transNegationText = stripCodeAndLatex(translation);
      if (EN_NEGATION_CUE_RE.test(sourceNegationText)) {
        const hasNegatedStemModifier = STEM_NEGATED_MODIFIER_RULES.some(
          (rule) =>
            rule.zhRe.test(transNegationText) &&
            !rule.sourceModifierRe.test(sourceNegationText) &&
            rule.sourceNegatedAdjRe.test(sourceNegationText),
        );
        const hasZeroForNoNoun =
          ZH_IS_ZERO_MARKER_RE.test(transNegationText) &&
          EN_NO_NOUN_CUE_RE.test(sourceNegationText) &&
          !EN_NOT_ZERO_RE.test(sourceNegationText);
        const hasNegation =
          ZH_NEGATION_MARKER_RE.test(transNegationText) ||
          hasNegatedStemModifier ||
          hasZeroForNoNoun ||
          (cjkCount === 0 && EN_NEGATION_CUE_RE.test(transNegationText));
        if (!hasNegation) {
          issues.push({
            code: "negation_polarity_loss",
            groupIndex: idx,
            ids: group.ids,
            detail:
              "Source contains an explicit negation cue but translation lacks a Chinese negation marker.",
          });
        }
      }

      // 2c. Explicit measurement unit preservation check (paired value + unit comparison)
      if (unitExpectations.length > 0) {
        const mismatchedUnits = unitExpectations.filter((expected) => {
          const sourceSi = scaleNumericValue(
            expected.value,
            expected.unit.siFactor,
          );
          if (sourceSi === null) return true;
          return !transUnitPairs.some((pair) => {
            if (pair.unit.dimension !== expected.unit.dimension) return false;
            const pairSi = scaleNumericValue(pair.value, pair.unit.siFactor);
            return pairSi !== null && numericValuesEqual(pairSi, sourceSi);
          });
        });
        if (mismatchedUnits.length > 0) {
          issues.push({
            code: "unit_mismatch",
            groupIndex: idx,
            ids: group.ids,
            detail: `Mismatched or missing measurement unit(s): ${mismatchedUnits.map((u) => u.raw).join(", ")}`,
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
  speaker: string;
  bookmarked: boolean;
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
    speaker?: string | null;
    bookmarked?: boolean;
  },
>(rows: T[]): T[] {
  const byId = new Map<string, T>();
  for (let i = 0; i < rows.length; i++) {
    byId.set(rows[i].id, rows[i]);
  }
  const covered = new Set<string>();
  const validAnchorIds = new Set<string>();
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const ids = row.translation_group;
    if (!ids?.length || ids[0] !== row.id) continue;
    const anchorSpeaker = row.speaker ?? "";
    let allPresentAndSameSpeaker = true;
    for (let k = 0; k < ids.length; k++) {
      const member = byId.get(ids[k]);
      if (!member || (member.speaker ?? "") !== anchorSpeaker) {
        allPresentAndSameSpeaker = false;
        break;
      }
    }
    if (allPresentAndSameSpeaker) {
      validAnchorIds.add(row.id);
      for (let k = 1; k < ids.length; k++) covered.add(ids[k]);
    }
  }
  const result: T[] = [];
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (covered.has(row.id)) continue;
    const ids = row.translation_group;
    if (!ids?.length || ids[0] !== row.id || !validAnchorIds.has(row.id)) {
      result.push(row);
      continue;
    }
    if (ids.length === 1 && byId.get(ids[0]) === row) {
      result.push(row);
      continue;
    }
    const members: T[] = [];
    const anchorSpeaker = row.speaker ?? "";
    let allPresent = true;
    for (let k = 0; k < ids.length; k++) {
      const member = byId.get(ids[k]);
      if (!member || (member.speaker ?? "") !== anchorSpeaker) {
        allPresent = false;
        break;
      }
      members.push(member);
    }
    if (!allPresent) {
      result.push(row);
      continue;
    }
    const anyBookmarked = members.some((m) => Boolean(m.bookmarked));
    const cached = groupedRowCache.get(row);
    if (
      cached &&
      cached.members.length === members.length &&
      cached.speaker === anchorSpeaker &&
      cached.bookmarked === anyBookmarked
    ) {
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
    if (anyBookmarked) {
      grouped.bookmarked = true;
    } else if ("bookmarked" in grouped) {
      delete grouped.bookmarked;
    }
    groupedRowCache.set(row, {
      members,
      englishParts,
      speaker: anchorSpeaker,
      bookmarked: anyBookmarked,
      result: grouped,
    });
    result.push(grouped);
  }
  return result;
}
