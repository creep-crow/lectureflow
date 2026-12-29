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
  speaker_labels_revision?: number;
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
  bookmarked?: boolean;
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
export type ChatMessageRole = "user" | "assistant";
export type ChatMessage = {
  seq?: number;
  id: string;
  classroom_id: string;
  role: ChatMessageRole;
  content: string;
  model?: string | null;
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
export type SegmentGroupResponse = {
  classroom: {
    id: string;
    title: string;
    segments_revision: number;
  };
  segments: Segment[];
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

export type SpeakerLabelPatchUpdate = {
  speaker_labels: SpeakerLabels;
  speaker_labels_revision?: number;
};

export function mergeClassroomPreservingSpeakers(
  local: Classroom,
  incoming: Classroom,
  hasPendingSpeakers: boolean,
  options?: { preserveSegmentsRevision?: boolean },
): Classroom {
  const localRev = local.speaker_labels_revision ?? 0;
  const incomingRev = incoming.speaker_labels_revision ?? 0;
  const preserveLocalSpeakers = hasPendingSpeakers || localRev > incomingRev;
  return {
    ...incoming,
    ...(options?.preserveSegmentsRevision !== false
      ? { segments_revision: local.segments_revision ?? 0 }
      : {}),
    speaker_labels: preserveLocalSpeakers
      ? (local.speaker_labels ?? incoming.speaker_labels ?? {})
      : (incoming.speaker_labels ?? local.speaker_labels ?? {}),
    speaker_labels_revision: Math.max(localRev, incomingRev),
  };
}

export type SpeakerLabelRenameRequest = {
  classroomId: string;
  speakerId: string;
  displayName: string;
  getClassroom: () => Pick<
    Classroom,
    "id" | "speaker_labels" | "speaker_labels_revision"
  > | null;
  sendPatch: (
    classroomId: string,
    speakerLabels: SpeakerLabels,
    speakerLabelsRevision: number,
  ) => Promise<Pick<Classroom, "speaker_labels" | "speaker_labels_revision">>;
  refreshLatest?: (
    classroomId: string,
  ) => Promise<Pick<
    Classroom,
    "speaker_labels" | "speaker_labels_revision"
  > | null>;
  applyUpdate: (classroomId: string, update: SpeakerLabelPatchUpdate) => void;
  onError: (error: unknown) => void;
  rejectOnError?: boolean;
};

export type SpeakerLabelErrorKind = "conflict" | "retryable" | "terminal";

function getSpeakerLabelErrorStatus(error: unknown): number | undefined {
  const status =
    typeof error === "object" && error !== null && "status" in error
      ? (error as { status?: unknown }).status
      : undefined;
  return typeof status === "number" && Number.isFinite(status)
    ? status
    : undefined;
}

export function classifySpeakerLabelError(
  error: unknown,
): SpeakerLabelErrorKind {
  const status = getSpeakerLabelErrorStatus(error);
  if (status === 409) {
    return "conflict";
  }
  if (
    status === undefined ||
    status === 0 ||
    status === 401 ||
    status === 408 ||
    status === 429 ||
    status >= 500
  ) {
    return "retryable";
  }
  return "terminal";
}

type PendingSpeakerLabelEntry = {
  value: string | undefined;
  token: number;
  request: SpeakerLabelRenameRequest;
};

type ClassroomSpeakerQueueState = {
  chain: Promise<void>;
  confirmedLabels: SpeakerLabels;
  confirmedRevision: number;
  pendingByKey: Map<string, PendingSpeakerLabelEntry>;
  latestTokenByKey: Map<string, number>;
  nextToken: number;
  inFlightCount: number;
  enqueueInFlightCount: number;
  flushPromise: Promise<boolean> | null;
  flushTargetToken: number;
  retryBackoffMs: number;
  nextRetryAt: number;
  pausedForAuth: boolean;
};

export type SpeakerLabelRenameQueueOptions = {
  maxConflictRetries?: number;
  baseRetryDelayMs?: number;
  maxRetryDelayMs?: number;
  now?: () => number;
  isOnline?: () => boolean;
};

export type FlushSpeakerLabelPendingOptions = {
  background?: boolean;
  waitForInFlight?: boolean;
};

const DEFAULT_MAX_CONFLICT_RETRIES = 3;
const DEFAULT_BASE_RETRY_DELAY_MS = 4000;
const DEFAULT_MAX_RETRY_DELAY_MS = 60_000;

function applySingleSpeakerLabel(
  base: SpeakerLabels,
  speakerId: string,
  value: string | undefined,
): SpeakerLabels {
  const next: SpeakerLabels = { ...base };
  if (value) {
    next[speakerId] = value;
  } else {
    delete next[speakerId];
  }
  return next;
}

function applyPendingSpeakerLabels(
  confirmed: SpeakerLabels,
  pendingByKey: ReadonlyMap<
    string,
    { value: string | undefined; token: number }
  >,
): SpeakerLabels {
  const next: SpeakerLabels = { ...confirmed };
  for (const [key, entry] of pendingByKey.entries()) {
    if (entry.value) {
      next[key] = entry.value;
    } else {
      delete next[key];
    }
  }
  return next;
}

/**
 * Serializes per-classroom speaker label PATCH requests so rapid overlapping
 * renames execute against the latest server-confirmed `speaker_labels` and
 * `speaker_labels_revision`, never overwrite newer notes/segments revisions,
 * automatically rebase on HTTP 409 conflicts up to a bounded retry limit,
 * retain retryable transient failures for later flushing, and revert only the
 * failed `speakerId` key on terminal client errors when no newer local edit
 * superseded it.
 */
export class SpeakerLabelRenameQueue {
  private readonly states = new Map<string, ClassroomSpeakerQueueState>();
  private readonly maxConflictRetries: number;
  private readonly baseRetryDelayMs: number;
  private readonly maxRetryDelayMs: number;
  private readonly now: () => number;
  private readonly isOnline: () => boolean;

  constructor(options: SpeakerLabelRenameQueueOptions = {}) {
    this.maxConflictRetries = Math.max(
      0,
      Math.floor(options.maxConflictRetries ?? DEFAULT_MAX_CONFLICT_RETRIES),
    );
    this.baseRetryDelayMs = Math.max(
      0,
      Math.floor(options.baseRetryDelayMs ?? DEFAULT_BASE_RETRY_DELAY_MS),
    );
    this.maxRetryDelayMs = Math.max(
      this.baseRetryDelayMs,
      Math.floor(options.maxRetryDelayMs ?? DEFAULT_MAX_RETRY_DELAY_MS),
    );
    this.now = options.now ?? (() => Date.now());
    this.isOnline =
      options.isOnline ??
      (() => typeof navigator === "undefined" || navigator.onLine !== false);
  }

  private resetRetryState(state: ClassroomSpeakerQueueState): void {
    state.retryBackoffMs = 0;
    state.nextRetryAt = 0;
    state.pausedForAuth = false;
  }

  private recordRetryableFailure(
    state: ClassroomSpeakerQueueState,
    error: unknown,
  ): void {
    if (getSpeakerLabelErrorStatus(error) === 401) {
      state.pausedForAuth = true;
      state.retryBackoffMs = 0;
      state.nextRetryAt = 0;
      return;
    }
    state.pausedForAuth = false;
    state.retryBackoffMs =
      state.retryBackoffMs > 0
        ? Math.min(state.retryBackoffMs * 2, this.maxRetryDelayMs)
        : this.baseRetryDelayMs;
    state.nextRetryAt = this.now() + state.retryBackoffMs;
  }

  private getOrCreateState(
    classroomId: string,
    classroom: Pick<Classroom, "speaker_labels" | "speaker_labels_revision">,
  ): ClassroomSpeakerQueueState {
    const existing = this.states.get(classroomId);
    if (existing) {
      if (existing.pendingByKey.size === 0) {
        existing.confirmedLabels = { ...(classroom.speaker_labels ?? {}) };
        const incomingRev = classroom.speaker_labels_revision ?? 0;
        if (incomingRev > existing.confirmedRevision) {
          existing.confirmedRevision = incomingRev;
        }
      }
      return existing;
    }
    const created: ClassroomSpeakerQueueState = {
      chain: Promise.resolve(),
      confirmedLabels: { ...(classroom.speaker_labels ?? {}) },
      confirmedRevision: classroom.speaker_labels_revision ?? 0,
      pendingByKey: new Map(),
      latestTokenByKey: new Map(),
      nextToken: 0,
      inFlightCount: 0,
      enqueueInFlightCount: 0,
      flushPromise: null,
      flushTargetToken: 0,
      retryBackoffMs: 0,
      nextRetryAt: 0,
      pausedForAuth: false,
    };
    this.states.set(classroomId, created);
    return created;
  }

  hasPending(classroomId?: string): boolean {
    if (classroomId !== undefined) {
      const state = this.states.get(classroomId);
      return Boolean(
        state && (state.pendingByKey.size > 0 || state.inFlightCount > 0),
      );
    }
    for (const state of this.states.values()) {
      if (state.pendingByKey.size > 0 || state.inFlightCount > 0) {
        return true;
      }
    }
    return false;
  }

  syncClassroom(
    classroom: Pick<
      Classroom,
      "id" | "speaker_labels" | "speaker_labels_revision"
    > | null,
  ): void {
    if (!classroom) return;
    const state = this.states.get(classroom.id);
    if (!state) return;
    if (state.pendingByKey.size > 0) return;
    const incomingRev = classroom.speaker_labels_revision ?? 0;
    if (incomingRev >= state.confirmedRevision) {
      state.confirmedRevision = incomingRev;
      state.confirmedLabels = { ...(classroom.speaker_labels ?? {}) };
    }
  }

  private async runRenameAttempt(
    state: ClassroomSpeakerQueueState,
    req: SpeakerLabelRenameRequest,
    nextValue: string | undefined,
    token: number,
    options: { rejectOnError: boolean; suppressRetryableError?: boolean },
  ): Promise<"saved" | "retryable" | "terminal"> {
    const isSuperseded = () =>
      state.latestTokenByKey.get(req.speakerId) !== token;

    let conflictRetries = 0;

    while (true) {
      const payloadLabels = applySingleSpeakerLabel(
        state.confirmedLabels,
        req.speakerId,
        nextValue,
      );
      const sentRevision = state.confirmedRevision;

      try {
        const saved = await req.sendPatch(
          req.classroomId,
          payloadLabels,
          sentRevision,
        );
        state.confirmedLabels = { ...(saved.speaker_labels ?? payloadLabels) };
        state.confirmedRevision =
          saved.speaker_labels_revision ?? sentRevision + 1;

        if (state.pendingByKey.get(req.speakerId)?.token === token) {
          state.pendingByKey.delete(req.speakerId);
        }

        req.applyUpdate(req.classroomId, {
          speaker_labels: applyPendingSpeakerLabels(
            state.confirmedLabels,
            state.pendingByKey,
          ),
          speaker_labels_revision: state.confirmedRevision,
        });
        this.resetRetryState(state);
        return "saved";
      } catch (error) {
        const kind = classifySpeakerLabelError(error);

        if (kind === "conflict") {
          if (req.refreshLatest && conflictRetries < this.maxConflictRetries) {
            let refreshed: Pick<
              Classroom,
              "speaker_labels" | "speaker_labels_revision"
            > | null = null;
            try {
              refreshed = await req.refreshLatest(req.classroomId);
            } catch (refreshError) {
              const refreshKind = classifySpeakerLabelError(refreshError);
              if (refreshKind === "terminal") {
                if (!isSuperseded()) {
                  state.pendingByKey.delete(req.speakerId);
                  req.applyUpdate(req.classroomId, {
                    speaker_labels: applyPendingSpeakerLabels(
                      state.confirmedLabels,
                      state.pendingByKey,
                    ),
                  });
                }
                req.onError(refreshError);
                if (options.rejectOnError) {
                  throw refreshError;
                }
                return "terminal";
              }
              this.recordRetryableFailure(state, refreshError);
              if (!options.suppressRetryableError) {
                req.onError(refreshError);
              }
              if (options.rejectOnError) {
                throw refreshError;
              }
              return "retryable";
            }

            if (!refreshed) {
              this.recordRetryableFailure(state, error);
              if (!options.suppressRetryableError) {
                req.onError(error);
              }
              if (options.rejectOnError) {
                throw error;
              }
              return "retryable";
            }

            const refreshedRev = refreshed.speaker_labels_revision ?? 0;
            if (refreshedRev >= state.confirmedRevision) {
              state.confirmedRevision = refreshedRev;
              state.confirmedLabels = { ...(refreshed.speaker_labels ?? {}) };
            }
            req.applyUpdate(req.classroomId, {
              speaker_labels: applyPendingSpeakerLabels(
                state.confirmedLabels,
                state.pendingByKey,
              ),
              speaker_labels_revision: state.confirmedRevision,
            });

            if (isSuperseded()) {
              return "saved";
            }

            conflictRetries += 1;
            continue;
          }

          // Bounded 409 retry limit exhausted (or no refreshLatest available):
          // refresh latest state if possible, revert this key if not superseded, and surface error.
          const latestForKey = !isSuperseded();
          if (latestForKey) {
            state.pendingByKey.delete(req.speakerId);
          }
          if (req.refreshLatest) {
            let refreshed: Pick<
              Classroom,
              "speaker_labels" | "speaker_labels_revision"
            > | null = null;
            try {
              refreshed = await req.refreshLatest(req.classroomId);
            } catch {
              refreshed = null;
            }
            if (refreshed) {
              const refreshedRev = refreshed.speaker_labels_revision ?? 0;
              if (refreshedRev >= state.confirmedRevision) {
                state.confirmedRevision = refreshedRev;
                state.confirmedLabels = { ...(refreshed.speaker_labels ?? {}) };
              }
              req.applyUpdate(req.classroomId, {
                speaker_labels: applyPendingSpeakerLabels(
                  state.confirmedLabels,
                  state.pendingByKey,
                ),
                speaker_labels_revision: state.confirmedRevision,
              });
            } else if (latestForKey) {
              req.applyUpdate(req.classroomId, {
                speaker_labels: applyPendingSpeakerLabels(
                  state.confirmedLabels,
                  state.pendingByKey,
                ),
              });
            }
          } else if (latestForKey) {
            req.applyUpdate(req.classroomId, {
              speaker_labels: applyPendingSpeakerLabels(
                state.confirmedLabels,
                state.pendingByKey,
              ),
            });
          }
          req.onError(error);
          if (options.rejectOnError) {
            throw error;
          }
          return "terminal";
        }

        if (kind === "retryable") {
          // Keep pendingByKey entry and optimistic UI intact so future flushPending() retries it.
          this.recordRetryableFailure(state, error);
          if (!options.suppressRetryableError) {
            req.onError(error);
          }
          if (options.rejectOnError) {
            throw error;
          }
          return "retryable";
        }

        // Terminal client error (400, 403, 404, 422, etc.):
        // remove failed key if not superseded and revert only that key.
        if (!isSuperseded()) {
          state.pendingByKey.delete(req.speakerId);
          req.applyUpdate(req.classroomId, {
            speaker_labels: applyPendingSpeakerLabels(
              state.confirmedLabels,
              state.pendingByKey,
            ),
          });
        }
        req.onError(error);
        if (options.rejectOnError) {
          throw error;
        }
        return "terminal";
      }
    }
  }

  enqueue(req: SpeakerLabelRenameRequest): Promise<void> {
    const initial = req.getClassroom();
    if (!initial || initial.id !== req.classroomId) {
      return Promise.resolve();
    }

    const state = this.getOrCreateState(req.classroomId, initial);
    this.resetRetryState(state);
    const cleaned = req.displayName.trim();
    const nextValue = cleaned || undefined;
    const token = ++state.nextToken;

    state.latestTokenByKey.set(req.speakerId, token);
    state.pendingByKey.set(req.speakerId, {
      value: nextValue,
      token,
      request: req,
    });

    req.applyUpdate(req.classroomId, {
      speaker_labels: applyPendingSpeakerLabels(
        state.confirmedLabels,
        state.pendingByKey,
      ),
    });

    state.inFlightCount += 1;
    state.enqueueInFlightCount += 1;
    const task = state.chain.then(async () => {
      try {
        await this.runRenameAttempt(state, req, nextValue, token, {
          rejectOnError: Boolean(req.rejectOnError),
        });
      } finally {
        state.enqueueInFlightCount = Math.max(0, state.enqueueInFlightCount - 1);
        state.inFlightCount = Math.max(0, state.inFlightCount - 1);
      }
    });

    state.chain = task.catch(() => {});
    return task;
  }

  private flushClassroom(
    state: ClassroomSpeakerQueueState,
    options: FlushSpeakerLabelPendingOptions = {},
  ): Promise<boolean> {
    if (state.pendingByKey.size === 0 && state.inFlightCount === 0) {
      return Promise.resolve(true);
    }
    if (!options.waitForInFlight && state.enqueueInFlightCount > 0) {
      return Promise.resolve(false);
    }
    if (options.background) {
      if (
        !this.isOnline() ||
        state.pausedForAuth ||
        state.nextRetryAt > this.now()
      ) {
        return Promise.resolve(
          state.pendingByKey.size === 0 && state.inFlightCount === 0,
        );
      }
    } else {
      this.resetRetryState(state);
    }
    if (state.flushPromise && state.flushTargetToken === state.nextToken) {
      return state.flushPromise;
    }

    const targetToken = state.nextToken;
    const suppressRetryableError = Boolean(options.background);
    state.inFlightCount += 1;
    const flushTask = state.chain.then(async () => {
      try {
        const snapshot = [...state.pendingByKey.entries()];
        for (const [speakerId, entry] of snapshot) {
          if (state.pendingByKey.get(speakerId)?.token !== entry.token) {
            continue;
          }
          const outcome = await this.runRenameAttempt(
            state,
            entry.request,
            entry.value,
            entry.token,
            { rejectOnError: false, suppressRetryableError },
          );
          if (outcome === "retryable") {
            break;
          }
        }
        return state.pendingByKey.size === 0;
      } finally {
        state.inFlightCount = Math.max(0, state.inFlightCount - 1);
        if (state.flushPromise === flushTask) {
          state.flushPromise = null;
        }
      }
    });

    state.flushTargetToken = targetToken;
    state.flushPromise = flushTask;
    state.chain = flushTask.then(
      () => {},
      () => {},
    );
    return flushTask;
  }

  async flushPending(
    classroomId?: string,
    options: FlushSpeakerLabelPendingOptions = {},
  ): Promise<boolean> {
    if (options.background && !this.isOnline()) {
      return !this.hasPending(classroomId);
    }
    if (classroomId !== undefined) {
      const state = this.states.get(classroomId);
      if (!state) return true;
      const ok = await this.flushClassroom(state, options);
      return ok && !this.hasPending(classroomId);
    }
    const tasks: Promise<boolean>[] = [];
    for (const state of this.states.values()) {
      if (state.pendingByKey.size > 0 || state.inFlightCount > 0) {
        tasks.push(this.flushClassroom(state, options));
      }
    }
    if (!tasks.length) return true;
    const results = await Promise.all(tasks);
    return results.every(Boolean) && !this.hasPending();
  }
}
