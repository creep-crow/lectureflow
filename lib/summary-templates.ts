import { z } from "zod";

export const SUMMARY_TEMPLATES_STORAGE_KEY = "lectureflow.summary-templates.v1";
export const SUMMARY_TEMPLATES_CHANGED_EVENT =
  "lectureflow:summary-templates-changed";
export const DEFAULT_SUMMARY_TEMPLATE_ID = "default-lecture" as const;

export const MAX_CUSTOM_TEMPLATES = 12;
export const MAX_TEMPLATE_ID_CHARS = 64;
export const MAX_TEMPLATE_NAME_CHARS = 60;
export const MAX_TEMPLATE_SECTIONS = 8;
export const MAX_SECTION_TITLE_CHARS = 60;
export const MAX_SECTION_INSTRUCTION_CHARS = 300;
export const MAX_TEMPLATE_GUIDANCE_CHARS = 600;
export const MAX_CUSTOM_TEMPLATE_TOTAL_CHARS = 2400;

export const BUILT_IN_SUMMARY_TEMPLATE_IDS = [
  "default-lecture",
  "stem-derivation",
  "humanities-seminar",
  "office-hours",
] as const;

export type BuiltInSummaryTemplateId =
  (typeof BUILT_IN_SUMMARY_TEMPLATE_IDS)[number];

export interface SummaryTemplateSection {
  title: string;
  instruction: string;
}

export interface BuiltInSummaryTemplate {
  id: BuiltInSummaryTemplateId;
  name: string;
  description: string;
  builtIn: true;
  sections: readonly SummaryTemplateSection[];
  chunkFocus?: string;
}

export interface CustomSummaryTemplateInput {
  name: string;
  sections: SummaryTemplateSection[];
  guidance?: string;
}

export interface CustomSummaryTemplate extends CustomSummaryTemplateInput {
  id: string;
  updatedAt?: string;
}

export interface ResolvedSummaryTemplate {
  id: string;
  name: string;
  description?: string;
  builtIn: boolean;
  sections: readonly SummaryTemplateSection[];
  guidance?: string;
  chunkFocus?: string;
}

export interface SummaryTemplateSelection {
  templateId?: BuiltInSummaryTemplateId;
  customTemplate?: CustomSummaryTemplateInput;
}

export interface SummaryTemplatePreferences {
  selectedTemplateId: string;
  customTemplates: CustomSummaryTemplate[];
}

type StorageAccess = Pick<Storage, "getItem" | "setItem" | "removeItem">;

export const BUILT_IN_SUMMARY_TEMPLATES: readonly BuiltInSummaryTemplate[] = [
  {
    id: "default-lecture",
    name: "通用课堂（默认）",
    description: "覆盖核心概念、论证脉络、难点例题与复习自测的标准四段式总结。",
    builtIn: true,
    sections: [
      {
        title: "核心概念与知识框架",
        instruction: "提炼本堂课的核心概念、关键术语及其之间的知识结构关系。",
      },
      {
        title: "论证脉络与课堂推进",
        instruction: "按课堂推进顺序梳理主要论点、逻辑链条与阶段性结论。",
      },
      {
        title: "难点解析与关键例子",
        instruction: "拆解课堂重点难点、教师举出的关键例子，并明确区分原文与补充解释。",
      },
      {
        title: "复习问题与自测提示",
        instruction: "整理便于课后巩固的复习问题、自测线索与易错点提示。",
      },
    ],
  },
  {
    id: "stem-derivation",
    name: "理工推导与例题",
    description: "聚焦定义定理、数学推导步骤、公式含义与典型例题拆解。",
    builtIn: true,
    sections: [
      {
        title: "核心定义、定理与符号约定",
        instruction: "列出本节引入的关键定义、公理、定理、适用前提及重要符号含义。",
      },
      {
        title: "关键推导与证明步骤",
        instruction: "按逻辑顺序列出核心推导过程、中间变形依据与边界条件，保留关键公式。",
      },
      {
        title: "典型例题与解题思路",
        instruction: "拆解课堂讲解的例题、计算步骤、常用解题技巧及易错点。",
      },
      {
        title: "公式速查与课后练习提示",
        instruction: "汇总核心公式及其适用条件，并给出针对性的自测题或常见误区提醒。",
      },
    ],
    chunkFocus:
      "重点保留定义、定理、假设条件、公式与符号约定、推导关键步骤、例题数据与易错点。",
  },
  {
    id: "humanities-seminar",
    name: "人文研讨与文献",
    description: "聚焦核心命题、文本细读引证、多方观点交锋与论文延展切入点。",
    builtIn: true,
    sections: [
      {
        title: "核心命题与议题背景",
        instruction: "提炼本节研讨的中心问题、历史或理论语境以及主要立场。",
      },
      {
        title: "文本细读与关键引证",
        instruction: "整理课堂引用的原著段落、案例材料、关键词辨析及其论证作用。",
      },
      {
        title: "观点交锋与批判性讨论",
        instruction: "梳理不同学者或课堂讨论中的反驳、张力、方法局限与回应。",
      },
      {
        title: "延伸思考与论文切入点",
        instruction: "总结可供论文写作或下次研讨跟进的问题线索、比较视角与待查资料。",
      },
    ],
    chunkFocus:
      "重点保留核心论点、引用的文本/文献/作者、不同观点之间的争论与反驳，以及研讨延伸问题。",
  },
  {
    id: "office-hours",
    name: "答疑与 Office Hours",
    description: "聚焦问题解答、概念误区排查、作业考试提示与后续行动清单。",
    builtIn: true,
    sections: [
      {
        title: "核心疑问与解答摘要",
        instruction: "按问题逐条归纳提问背景、教师或助教给出的直接结论与核心解释。",
      },
      {
        title: "概念误区与排查思路",
        instruction: "总结暴露出的理解偏差、调试或推导卡点以及正确的定位分析方法。",
      },
      {
        title: "作业、项目与考试提示",
        instruction: "整理评分标准、边界要求、参考资料或教师特别强调的注意事项。",
      },
      {
        title: "后续行动清单",
        instruction: "列出需要跟进的复习任务、作业修改项或待进一步确认的问题。",
      },
    ],
    chunkFocus:
      "重点保留具体提问、教师/助教的解答与排查思路、作业或考试要求，以及明确提到的后续行动项。",
  },
];

const BUILT_IN_TEMPLATE_MAP = new Map<string, BuiltInSummaryTemplate>(
  BUILT_IN_SUMMARY_TEMPLATES.map((template) => [template.id, template]),
);

const SINGLE_LINE_CONTROL_RE = /[\r\n\u0000-\u001f\u007f]/;
const MULTILINE_CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

function normalizeSingleLineText(value: string): string {
  return value.replace(/[ \u00a0\u3000]+/g, " ").trim();
}

function normalizeMultiLineText(value: string): string {
  return value.replace(/\r\n?/g, "\n").trim();
}

export function calculateCustomTemplateChars(
  template: CustomSummaryTemplateInput,
): number {
  let total = template.name.length + (template.guidance?.length ?? 0);
  for (const section of template.sections) {
    total += section.title.length + section.instruction.length;
  }
  return total;
}

export function isBuiltInSummaryTemplateId(
  id: string,
): id is BuiltInSummaryTemplateId {
  return BUILT_IN_TEMPLATE_MAP.has(id);
}

export function getBuiltInSummaryTemplate(
  id?: string | null,
): BuiltInSummaryTemplate {
  if (id && BUILT_IN_TEMPLATE_MAP.has(id)) {
    return BUILT_IN_TEMPLATE_MAP.get(id)!;
  }
  return BUILT_IN_SUMMARY_TEMPLATES[0];
}

export const builtInSummaryTemplateIdSchema = z.enum(
  BUILT_IN_SUMMARY_TEMPLATE_IDS,
);

const singleLineField = (maxLength: number, label: string) =>
  z
    .string()
    .refine(
      (value) => !SINGLE_LINE_CONTROL_RE.test(value),
      `${label}不能包含换行或控制字符。`,
    )
    .transform((value) => normalizeSingleLineText(value))
    .refine((value) => value.length > 0, `${label}不能为空。`)
    .refine(
      (value) => value.length <= maxLength,
      `${label}不能超过 ${maxLength} 个字符。`,
    );

const optionalMultiLineField = (maxLength: number, label: string) =>
  z
    .string()
    .transform((value) => normalizeMultiLineText(value))
    .refine(
      (value) => value.length <= maxLength,
      `${label}不能超过 ${maxLength} 个字符。`,
    )
    .refine(
      (value) => !MULTILINE_CONTROL_RE.test(value),
      `${label}包含不受支持的控制字符。`,
    );

export const summaryTemplateSectionSchema = z
  .object({
    title: singleLineField(MAX_SECTION_TITLE_CHARS, "章节标题"),
    instruction: optionalMultiLineField(
      MAX_SECTION_INSTRUCTION_CHARS,
      "章节说明",
    ).default(""),
  })
  .strict();

export const customSummaryTemplateSchema = z
  .object({
    name: singleLineField(MAX_TEMPLATE_NAME_CHARS, "模板名称"),
    sections: z
      .array(summaryTemplateSectionSchema)
      .min(1, "至少需要保留 1 个章节。")
      .max(
        MAX_TEMPLATE_SECTIONS,
        `最多只能设置 ${MAX_TEMPLATE_SECTIONS} 个章节。`,
      ),
    guidance: optionalMultiLineField(
      MAX_TEMPLATE_GUIDANCE_CHARS,
      "附加格式要求",
    ).optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    const totalChars = calculateCustomTemplateChars(value);
    if (totalChars > MAX_CUSTOM_TEMPLATE_TOTAL_CHARS) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `自定义模板总字数不能超过 ${MAX_CUSTOM_TEMPLATE_TOTAL_CHARS} 个字符。`,
      });
    }
  });

export const summaryTemplateRequestFields = {
  templateId: builtInSummaryTemplateIdSchema.optional(),
  customTemplate: customSummaryTemplateSchema.optional(),
};

export function resolveSummaryTemplate(
  selection?: SummaryTemplateSelection | null,
): ResolvedSummaryTemplate {
  if (selection?.customTemplate) {
    const parsed = customSummaryTemplateSchema.parse(selection.customTemplate);
    return {
      id: "custom",
      name: parsed.name,
      builtIn: false,
      sections: parsed.sections,
      ...(parsed.guidance ? { guidance: parsed.guidance } : {}),
    };
  }
  const builtIn = getBuiltInSummaryTemplate(selection?.templateId);
  return {
    id: builtIn.id,
    name: builtIn.name,
    description: builtIn.description,
    builtIn: true,
    sections: builtIn.sections,
    ...(builtIn.chunkFocus ? { chunkFocus: builtIn.chunkFocus } : {}),
  };
}

export function defaultSummaryTemplatePreferences(): SummaryTemplatePreferences {
  return {
    selectedTemplateId: DEFAULT_SUMMARY_TEMPLATE_ID,
    customTemplates: [],
  };
}

function sanitizeCustomTemplate(raw: unknown): CustomSummaryTemplate | null {
  if (!raw || typeof raw !== "object") return null;
  const candidate = raw as Record<string, unknown>;
  if (
    typeof candidate.id !== "string" ||
    !candidate.id.trim() ||
    candidate.id.length > MAX_TEMPLATE_ID_CHARS ||
    SINGLE_LINE_CONTROL_RE.test(candidate.id) ||
    isBuiltInSummaryTemplateId(candidate.id)
  ) {
    return null;
  }

  const parsed = customSummaryTemplateSchema.safeParse({
    name: typeof candidate.name === "string" ? candidate.name : "",
    sections: Array.isArray(candidate.sections) ? candidate.sections : [],
    ...(typeof candidate.guidance === "string"
      ? { guidance: candidate.guidance }
      : {}),
  });
  if (!parsed.success) return null;

  const updatedAt =
    typeof candidate.updatedAt === "string" &&
    candidate.updatedAt.length <= 64 &&
    !SINGLE_LINE_CONTROL_RE.test(candidate.updatedAt)
      ? candidate.updatedAt
      : undefined;

  return {
    id: candidate.id.trim(),
    name: parsed.data.name,
    sections: parsed.data.sections,
    ...(parsed.data.guidance ? { guidance: parsed.data.guidance } : {}),
    ...(updatedAt ? { updatedAt } : {}),
  };
}

export function readSummaryTemplatePreferences(
  storage: StorageAccess,
): SummaryTemplatePreferences {
  const defaults = defaultSummaryTemplatePreferences();
  try {
    const parsed = JSON.parse(
      storage.getItem(SUMMARY_TEMPLATES_STORAGE_KEY) || "null",
    );
    if (!parsed || typeof parsed !== "object" || parsed.version !== 1) {
      return defaults;
    }

    const customTemplates: CustomSummaryTemplate[] = [];
    const seenIds = new Set<string>();
    if (Array.isArray(parsed.customTemplates)) {
      for (const item of parsed.customTemplates) {
        if (customTemplates.length >= MAX_CUSTOM_TEMPLATES) break;
        const clean = sanitizeCustomTemplate(item);
        if (!clean || seenIds.has(clean.id)) continue;
        seenIds.add(clean.id);
        customTemplates.push(clean);
      }
    }

    const rawSelected =
      typeof parsed.selectedTemplateId === "string"
        ? parsed.selectedTemplateId.trim()
        : "";
    const selectedTemplateId =
      isBuiltInSummaryTemplateId(rawSelected) || seenIds.has(rawSelected)
        ? rawSelected
        : DEFAULT_SUMMARY_TEMPLATE_ID;

    return {
      selectedTemplateId,
      customTemplates,
    };
  } catch {
    return defaults;
  }
}

export function saveSummaryTemplatePreferences(
  storage: StorageAccess,
  prefs: SummaryTemplatePreferences,
): void {
  const customTemplates: CustomSummaryTemplate[] = [];
  const seenIds = new Set<string>();
  for (const item of prefs.customTemplates) {
    if (customTemplates.length >= MAX_CUSTOM_TEMPLATES) break;
    const clean = sanitizeCustomTemplate(item);
    if (!clean || seenIds.has(clean.id)) continue;
    seenIds.add(clean.id);
    customTemplates.push(clean);
  }
  const selectedTemplateId =
    isBuiltInSummaryTemplateId(prefs.selectedTemplateId) ||
    seenIds.has(prefs.selectedTemplateId)
      ? prefs.selectedTemplateId
      : DEFAULT_SUMMARY_TEMPLATE_ID;

  storage.setItem(
    SUMMARY_TEMPLATES_STORAGE_KEY,
    JSON.stringify({
      version: 1,
      selectedTemplateId,
      customTemplates,
    }),
  );
}

export function clearSummaryTemplatePreferences(storage: StorageAccess): void {
  storage.removeItem(SUMMARY_TEMPLATES_STORAGE_KEY);
}

export function resolveActiveTemplateSelection(
  prefs: SummaryTemplatePreferences,
): SummaryTemplateSelection {
  if (isBuiltInSummaryTemplateId(prefs.selectedTemplateId)) {
    return { templateId: prefs.selectedTemplateId };
  }
  const custom = prefs.customTemplates.find(
    (item) => item.id === prefs.selectedTemplateId,
  );
  if (custom) {
    return {
      customTemplate: {
        name: custom.name,
        sections: custom.sections.map((section) => ({
          title: section.title,
          instruction: section.instruction,
        })),
        ...(custom.guidance ? { guidance: custom.guidance } : {}),
      },
    };
  }
  return { templateId: DEFAULT_SUMMARY_TEMPLATE_ID };
}

export function readActiveSummaryTemplateSelection(
  storage: StorageAccess,
): SummaryTemplateSelection {
  return resolveActiveTemplateSelection(readSummaryTemplatePreferences(storage));
}

export function findSelectedSummaryTemplate(
  prefs: SummaryTemplatePreferences,
): ResolvedSummaryTemplate {
  if (isBuiltInSummaryTemplateId(prefs.selectedTemplateId)) {
    const builtIn = getBuiltInSummaryTemplate(prefs.selectedTemplateId);
    return {
      id: builtIn.id,
      name: builtIn.name,
      description: builtIn.description,
      builtIn: true,
      sections: builtIn.sections,
      ...(builtIn.chunkFocus ? { chunkFocus: builtIn.chunkFocus } : {}),
    };
  }
  const custom = prefs.customTemplates.find(
    (item) => item.id === prefs.selectedTemplateId,
  );
  if (custom) {
    return {
      id: custom.id,
      name: custom.name,
      builtIn: false,
      sections: custom.sections,
      ...(custom.guidance ? { guidance: custom.guidance } : {}),
    };
  }
  return resolveSummaryTemplate({ templateId: DEFAULT_SUMMARY_TEMPLATE_ID });
}

export function validateCustomTemplateDraft(
  draft: CustomSummaryTemplateInput,
  existingCount: number,
  isEditing: boolean,
):
  | { ok: true; value: CustomSummaryTemplateInput }
  | { ok: false; error: string } {
  if (!isEditing && existingCount >= MAX_CUSTOM_TEMPLATES) {
    return {
      ok: false,
      error: `最多只能保存 ${MAX_CUSTOM_TEMPLATES} 个自定义模板，请先删除不需要的模板。`,
    };
  }
  const normalized: CustomSummaryTemplateInput = {
    name: normalizeSingleLineText(draft.name),
    sections: draft.sections.map((section) => ({
      title: normalizeSingleLineText(section.title),
      instruction: normalizeMultiLineText(section.instruction),
    })),
    ...(draft.guidance && normalizeMultiLineText(draft.guidance)
      ? { guidance: normalizeMultiLineText(draft.guidance) }
      : {}),
  };
  const parsed = customSummaryTemplateSchema.safeParse(normalized);
  if (!parsed.success) {
    return {
      ok: false,
      error: parsed.error.issues[0]?.message || "自定义模板格式无效，请检查输入。",
    };
  }
  return { ok: true, value: parsed.data };
}

export function createCustomTemplateId(): string {
  if (
    typeof crypto !== "undefined" &&
    typeof crypto.randomUUID === "function"
  ) {
    return `custom-${crypto.randomUUID()}`;
  }
  return `custom-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}
