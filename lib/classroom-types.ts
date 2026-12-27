export type SpeakerLabels = Record<string, string>;
export const EMPTY_SPEAKER_LABELS: SpeakerLabels = Object.freeze({});
export const EMPTY_AVAILABLE_SPEAKERS: readonly string[] = Object.freeze([]);
export type TranscriptTurn = {
  text: string;
  speaker?: string;
};
export type Folder = {
  id: string;
  name: string;
  created_at: string;
  updated_at: string;
  classroom_count: number;
};
export const UNFILED_FOLDER_ID = "unfiled";
export type Classroom = {
  id: string;
  title: string;
  created_at: string;
  notes: string;
  speaker_labels?: SpeakerLabels;
  folder_id?: string | null;
  folder_name?: string | null;
  tags?: string[];
  revision: number;
  segments_revision?: number;
  deleted_at?: string | null;
};
export type SearchScope = "all" | "transcript" | "notes" | "summary";
export type SearchMatchSource =
  | "title"
  | "english"
  | "chinese"
  | "notes"
  | "summary";
export type SearchMatchSnippet = {
  source: SearchMatchSource;
  text: string;
  offset_ms: number | null;
};
export type ClassroomRecord = Classroom & {
  segment_count: number;
  analysis_count: number;
  has_notes: number;
  excerpt: string | null;
  match_count?: number;
  matches?: SearchMatchSnippet[];
};
export type Segment = {
  seq?: number;
  id: string;
  offset_ms: number;
  english: string;
  chinese: string;
  translationError?: boolean;
  refinementError?: boolean;
  /** Raw fragment IDs translated together; only the first fragment stores this. */
  translation_group?: string[];
  /** Optional bounded speaker identifier (e.g. "speaker_1"). */
  speaker?: string | null;
  manually_edited?: boolean;
  /** True only for user-initiated translation retries replacing an empty manually edited translation. */
  explicit_retry?: boolean;
};
export type Analysis = {
  id: string;
  classroom_id: string;
  title: string;
  content: string;
  created_at: string;
};
export type ClassroomData = {
  classroom: Classroom;
  segments: Segment[];
  analyses: Analysis[];
  nextCursor: number | null;
  retired_segment_ids?: string[];
};
export type ClassroomPage = {
  classroom?: Classroom;
  segments: Segment[];
  analyses?: Analysis[];
  nextCursor: number | null;
  retired_segment_ids?: string[];
};
export type SegmentWriteResponse = {
  saved: number;
  segments_revision?: number;
};
export const LIVE_MODEL = "gemini-3.5-transcribe-live";
export const TRANSLATION_MODEL = "deepseek-flash";
export const formatTime = (ms: number) => {
  const s = Math.floor(ms / 1000);
  return [Math.floor(s / 3600), Math.floor(s / 60) % 60, s % 60]
    .slice(s >= 3600 ? 0 : 1)
    .map((n) => String(n).padStart(2, "0"))
    .join(":");
};

export const SPEAKER_ID_RE = /^[a-zA-Z0-9_-]{1,32}$/;
export const MAX_SPEAKER_LABEL_LENGTH = 60;
export const MAX_SPEAKER_LABELS_COUNT = 50;
export const MAX_FOLDER_NAME_LENGTH = 80;
export const MAX_CLASSROOM_TAG_LENGTH = 32;
export const MAX_CLASSROOM_TAGS_COUNT = 12;

export function sanitizeFolderName(raw: unknown): string {
  if (typeof raw !== "string") return "";
  return raw
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_FOLDER_NAME_LENGTH);
}

export function sanitizeClassroomTag(raw: unknown): string {
  if (typeof raw !== "string") return "";
  return raw
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^#+/, "")
    .trim()
    .slice(0, MAX_CLASSROOM_TAG_LENGTH);
}

export function sanitizeClassroomTags(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const result: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (result.length >= MAX_CLASSROOM_TAGS_COUNT) break;
    const clean = sanitizeClassroomTag(item);
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(clean);
  }
  return result;
}

export function parseClassroomTagsJson(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return sanitizeClassroomTags(raw);
  }
  if (typeof raw !== "string" || !raw.trim()) return [];
  try {
    return sanitizeClassroomTags(JSON.parse(raw));
  } catch {
    return [];
  }
}

export function parseClassroomTagsInput(raw: string): string[] {
  if (!raw.trim()) return [];
  return sanitizeClassroomTags(raw.split(/[,，\n]+/));
}

export type ClassroomTagsValidation = {
  tags: string[];
  tooMany: boolean;
  tooLongTags: string[];
  error: string | null;
};

export function validateClassroomTagsInput(raw: string): ClassroomTagsValidation {
  if (!raw.trim()) {
    return { tags: [], tooMany: false, tooLongTags: [], error: null };
  }
  const tags: string[] = [];
  const tooLongTags: string[] = [];
  const seen = new Set<string>();
  for (const part of raw.split(/[,，\n]+/)) {
    const clean = part
      .replace(/[\u0000-\u001f\u007f]+/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .replace(/^#+/, "")
      .trim();
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    tags.push(clean);
    if (clean.length > MAX_CLASSROOM_TAG_LENGTH) {
      tooLongTags.push(clean);
    }
  }
  const tooMany = tags.length > MAX_CLASSROOM_TAGS_COUNT;
  let error: string | null = null;
  if (tooMany) {
    error = `最多只能添加 ${MAX_CLASSROOM_TAGS_COUNT} 个标签（当前 ${tags.length} 个），请删减后再保存。`;
  } else if (tooLongTags.length > 0) {
    error = `单个标签长度不能超过 ${MAX_CLASSROOM_TAG_LENGTH} 个字符，请缩短超长标签后再保存。`;
  }
  return { tags, tooMany, tooLongTags, error };
}

export function normalizeSpeakerId(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const numbered = /^(?:speaker[\s_-]*|s)(\d{1,3})$/i.exec(trimmed);
  if (numbered) {
    const num = Number.parseInt(numbered[1], 10);
    if (Number.isFinite(num) && num >= 1 && num <= 99) {
      return `speaker_${num}`;
    }
  }
  const bareNum = /^(\d{1,2})$/.exec(trimmed);
  if (bareNum) {
    const num = Number.parseInt(bareNum[1], 10);
    if (Number.isFinite(num) && num >= 1 && num <= 99) {
      return `speaker_${num}`;
    }
  }
  if (SPEAKER_ID_RE.test(trimmed)) {
    return trimmed;
  }
  return undefined;
}

export function sanitizeSpeakerDisplayName(raw: unknown): string {
  if (typeof raw !== "string") return "";
  return raw
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_SPEAKER_LABEL_LENGTH);
}

export function sanitizeSpeakerLabels(raw: unknown): SpeakerLabels {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const result: SpeakerLabels = {};
  let count = 0;
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (count >= MAX_SPEAKER_LABELS_COUNT) break;
    if (!SPEAKER_ID_RE.test(key)) continue;
    const label = sanitizeSpeakerDisplayName(value);
    if (!label) continue;
    result[key] = label;
    count++;
  }
  return result;
}

export function parseSpeakerLabelsJson(raw: unknown): SpeakerLabels {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    return sanitizeSpeakerLabels(raw);
  }
  if (typeof raw !== "string" || !raw.trim()) return {};
  try {
    return sanitizeSpeakerLabels(JSON.parse(raw));
  } catch {
    return {};
  }
}

export function formatSpeakerDisplayName(
  speakerId: string | null | undefined,
  speakerLabels?: SpeakerLabels | null,
): string {
  if (!speakerId) return "";
  const custom = speakerLabels?.[speakerId];
  if (custom) {
    const clean = sanitizeSpeakerDisplayName(custom);
    if (clean) return clean;
  }
  const match = /^speaker_(\d+)$/i.exec(speakerId);
  if (match) {
    return `Speaker ${Number.parseInt(match[1], 10)}`;
  }
  return speakerId;
}

export function getSpeakerColorIndex(speakerId: string | null | undefined): number {
  if (!speakerId) return 0;
  const match = /^speaker_(\d+)$/i.exec(speakerId);
  if (match) {
    const num = Number.parseInt(match[1], 10);
    if (Number.isFinite(num) && num >= 1) {
      return (num - 1) % 6;
    }
  }
  let hash = 0;
  for (let i = 0; i < speakerId.length; i++) {
    hash = (hash * 31 + speakerId.charCodeAt(i)) >>> 0;
  }
  return hash % 6;
}

export function collectClassroomSpeakers(
  segments: readonly Pick<Segment, "speaker">[],
  speakerLabels?: SpeakerLabels | null,
): string[] {
  const seen = new Set<string>();
  const ordered: string[] = [];
  for (const seg of segments) {
    if (seg.speaker && SPEAKER_ID_RE.test(seg.speaker) && !seen.has(seg.speaker)) {
      seen.add(seg.speaker);
      ordered.push(seg.speaker);
    }
  }
  if (speakerLabels) {
    for (const id of Object.keys(speakerLabels)) {
      if (SPEAKER_ID_RE.test(id) && !seen.has(id)) {
        seen.add(id);
        ordered.push(id);
      }
    }
  }
  return ordered;
}

export function serializeAvailableSpeakers(
  segments: readonly Pick<Segment, "speaker">[] | undefined,
  speakerLabels: SpeakerLabels,
): string {
  const seen = new Set<string>();
  const out: string[] = [];
  if (segments) {
    for (const seg of segments) {
      const id = seg.speaker?.trim();
      if (id && !seen.has(id)) {
        seen.add(id);
        out.push(id);
      }
    }
  }
  for (const id of Object.keys(speakerLabels)) {
    if (id && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out.length === 0 ? "" : JSON.stringify(out);
}

export function deserializeAvailableSpeakers(
  serialized: string,
): readonly string[] {
  if (!serialized) return EMPTY_AVAILABLE_SPEAKERS;
  return Object.freeze(JSON.parse(serialized) as string[]);
}

export function nextDefaultSpeakerId(existingIds: readonly string[]): string {
  const used = new Set(existingIds);
  for (let i = 1; i <= 99; i++) {
    const candidate = `speaker_${i}`;
    if (!used.has(candidate)) return candidate;
  }
  return `speaker_${Date.now().toString(36)}`;
}
