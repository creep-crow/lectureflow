import { sleepOrThrowAbort } from "./abortable-sleep";
import {
  formatSpeakerDisplayName,
  formatTime,
  type Analysis,
  type Classroom,
  type ClassroomData,
  type ClassroomPage,
  type Segment,
  type SpeakerLabels,
} from "./classroom-types";
import {
  buildClassroomPollPath,
  hasNewerRevision,
  isClassroomPollUnchanged,
  type ClassroomPollResponse,
} from "./classroom-polling";
import { displaySegments } from "./semantic-translation";
export type UpstreamErrorCategory = "permanent" | "rate_limit" | "transient";
export type ApiErrorMeta = {
  code?: string;
  retryAfter?: string;
  upstreamCategory?: UpstreamErrorCategory;
  upstreamStatus?: number;
  partial?: ClassroomData;
};
export const AUTH_ERROR_CODES = new Set([
  "LOCAL_SESSION_EXPIRED",
  "UNAUTHORIZED",
  "AUTH_REQUIRED",
  "SESSION_EXPIRED",
]);
export type RecoveryError = {
  message: string;
  status?: number;
  code?: string;
};
export function parseErrorCode(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}
export function parseUpstreamCategory(
  value: unknown,
): UpstreamErrorCategory | undefined {
  return value === "permanent" ||
    value === "rate_limit" ||
    value === "transient"
    ? value
    : undefined;
}
export function parseUpstreamStatus(value: unknown): number | undefined {
  return typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 100 &&
    value <= 599
    ? value
    : undefined;
}
export class ApiError extends Error {
  public code?: string;
  public retryAfter?: string;
  public upstreamCategory?: UpstreamErrorCategory;
  public upstreamStatus?: number;
  public partial?: ClassroomData;
  constructor(
    public status: number,
    message: string,
    retryAfterOrMeta?: string | ApiErrorMeta,
  ) {
    super(message);
    if (typeof retryAfterOrMeta === "string") {
      this.retryAfter = retryAfterOrMeta;
    } else if (retryAfterOrMeta) {
      this.code = parseErrorCode(retryAfterOrMeta.code);
      this.retryAfter = retryAfterOrMeta.retryAfter;
      this.upstreamCategory = retryAfterOrMeta.upstreamCategory;
      this.upstreamStatus = retryAfterOrMeta.upstreamStatus;
      if (retryAfterOrMeta.partial) this.partial = retryAfterOrMeta.partial;
    }
  }
}
export function toRecoveryError(
  error: unknown,
  fallback = "操作未完成，请重试。",
): RecoveryError {
  if (error instanceof ApiError) {
    return {
      message: error.message || fallback,
      status: error.status,
      code: error.code,
    };
  }
  if (error && typeof error === "object") {
    const rec = error as {
      message?: unknown;
      status?: unknown;
      code?: unknown;
    };
    const message =
      typeof rec.message === "string" && rec.message ? rec.message : fallback;
    return {
      message,
      status: typeof rec.status === "number" ? rec.status : undefined,
      code: parseErrorCode(rec.code),
    };
  }
  if (typeof error === "string" && error) {
    return { message: error };
  }
  return { message: fallback };
}
export function isAuthRecoveryError(
  error: RecoveryError | null | undefined,
): boolean {
  if (!error) return false;
  if (error.status === 401) return true;
  if (error.code && AUTH_ERROR_CODES.has(error.code)) return true;
  return false;
}

export function isLocalOrigin(
  loc: Pick<Location, "protocol" | "hostname"> | null | undefined = typeof location !==
  "undefined"
    ? location
    : undefined,
): boolean {
  if (!loc) return false;
  return (
    loc.protocol === "http:" &&
    (loc.hostname === "127.0.0.1" || loc.hostname === "localhost")
  );
}

export function isSameOriginPath(path: string): boolean {
  return path.startsWith("/") && !path.startsWith("//");
}

let localReauthPromise: Promise<boolean> | null = null;

export async function refreshLocalSession(
  fetchImpl: typeof fetch = fetch,
): Promise<boolean> {
  if (!isLocalOrigin()) return false;
  if (localReauthPromise) return localReauthPromise;
  localReauthPromise = (async () => {
    try {
      const response = await fetchImpl("/signin-with-chatgpt?return_to=%2F", {
        method: "GET",
        credentials: "same-origin",
        cache: "no-store",
        signal: AbortSignal.timeout(15000),
      });
      return response.ok || (response.status >= 300 && response.status < 400);
    } catch {
      return false;
    } finally {
      localReauthPromise = null;
    }
  })();
  return localReauthPromise;
}

const API_TIMEOUT_MS = 55000;
export const API_TIMEOUT_MESSAGE = "请求超时，请检查网络后重试。";

export type ApiRequestInit = RequestInit & {
  timeoutMs?: number;
};

export function resolveTimeoutMs(
  timeoutMs: number | undefined,
  fallbackMs: number,
): number {
  return typeof timeoutMs === "number" &&
    Number.isFinite(timeoutMs) &&
    timeoutMs > 0
    ? timeoutMs
    : fallbackMs;
}

export function isTimeoutAbortSignal(
  signal: AbortSignal | null | undefined,
): boolean {
  return (
    Boolean(signal?.aborted) &&
    (signal?.reason as { name?: unknown } | null | undefined)?.name ===
      "TimeoutError"
  );
}

function createAbortError(): Error {
  const err = new Error("请求已取消。");
  err.name = "AbortError";
  return err;
}

export function createCallerAbortError(
  signal: AbortSignal | null | undefined,
): Error {
  return isTimeoutAbortSignal(signal)
    ? new ApiError(0, API_TIMEOUT_MESSAGE)
    : createAbortError();
}

export function composeFetchSignal(
  callerSignal: AbortSignal | null | undefined,
  timeoutMs = API_TIMEOUT_MS,
): {
  signal: AbortSignal;
  didTimeout: () => boolean;
  cleanup: () => void;
} {
  if (
    typeof AbortSignal.any === "function" &&
    typeof AbortSignal.timeout === "function"
  ) {
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const signal = callerSignal
      ? AbortSignal.any([callerSignal, timeoutSignal])
      : timeoutSignal;
    return {
      signal,
      didTimeout: () => timeoutSignal.aborted,
      cleanup: () => {},
    };
  }

  const controller = new AbortController();
  let timedOut = false;
  let cleaned = false;
  const onCallerAbort = () => {
    controller.abort(callerSignal?.reason);
  };
  if (callerSignal) {
    if (callerSignal.aborted) {
      controller.abort(callerSignal.reason);
    } else {
      callerSignal.addEventListener("abort", onCallerAbort, { once: true });
    }
  }
  const timer = setTimeout(() => {
    timedOut = true;
    const timeoutErr = new Error(API_TIMEOUT_MESSAGE);
    timeoutErr.name = "TimeoutError";
    controller.abort(timeoutErr);
  }, timeoutMs);
  return {
    signal: controller.signal,
    didTimeout: () => timedOut,
    cleanup: () => {
      if (cleaned) return;
      cleaned = true;
      clearTimeout(timer);
      callerSignal?.removeEventListener("abort", onCallerAbort);
    },
  };
}

export type FetchApiResponseOptions = ApiRequestInit & {
  defaultTimeoutMs?: number;
  fetchImpl?: typeof fetch;
  networkErrorMessage?: string;
  httpErrorMessage?: string | ((status: number) => string);
  createAbortError?: (signal: AbortSignal | null | undefined) => Error;
  isAbortError?: (error: unknown) => boolean;
};

export type FetchApiResponseResult = {
  response: Response;
  signal: AbortSignal;
  didTimeout: () => boolean;
  cleanup: () => void;
};

export function createStreamApiError(
  event: {
    status?: unknown;
    error?: unknown;
    code?: unknown;
    retryAfter?: unknown;
    upstreamCategory?: unknown;
    upstreamStatus?: unknown;
  },
  fallbackMessage: string,
): ApiError {
  return new ApiError(
    typeof event.status === "number" && event.status ? event.status : 502,
    typeof event.error === "string" && event.error
      ? event.error
      : fallbackMessage,
    {
      code: parseErrorCode(event.code),
      retryAfter:
        typeof event.retryAfter === "string" ? event.retryAfter : undefined,
      upstreamCategory: parseUpstreamCategory(event.upstreamCategory),
      upstreamStatus: parseUpstreamStatus(event.upstreamStatus),
    },
  );
}

export async function fetchApiResponse(
  path: string,
  options: FetchApiResponseOptions = {},
): Promise<FetchApiResponseResult> {
  const {
    timeoutMs: rawTimeoutMs,
    defaultTimeoutMs = API_TIMEOUT_MS,
    fetchImpl = fetch,
    networkErrorMessage = "网络连接失败，请检查网络后重试。",
    httpErrorMessage = (status: number) => `请求失败（${status}），请重试。`,
    createAbortError: makeAbortError = createCallerAbortError,
    isAbortError: checkAbortError,
    ...fetchOptions
  } = options;
  const timeoutMs = resolveTimeoutMs(rawTimeoutMs, defaultTimeoutMs);
  const callerSignal = fetchOptions.signal;

  const performFetch = async (): Promise<FetchApiResponseResult> => {
    if (callerSignal?.aborted) {
      throw makeAbortError(callerSignal);
    }
    const { signal, didTimeout, cleanup } = composeFetchSignal(
      callerSignal,
      timeoutMs,
    );
    try {
      const response = await fetchImpl(path, {
        ...fetchOptions,
        credentials: fetchOptions.credentials ?? "same-origin",
        headers: {
          "Content-Type": "application/json",
          ...fetchOptions.headers,
        },
        signal,
      });
      return { response, signal, didTimeout, cleanup };
    } catch (e) {
      cleanup();
      if (callerSignal?.aborted) {
        throw makeAbortError(callerSignal);
      }
      if (didTimeout() || (e as Error)?.name === "TimeoutError") {
        throw new ApiError(0, API_TIMEOUT_MESSAGE);
      }
      if (checkAbortError?.(e)) {
        throw makeAbortError(callerSignal);
      }
      throw new ApiError(0, networkErrorMessage);
    }
  };

  let attempt = await performFetch();
  try {
    if (
      attempt.response.status === 401 &&
      isSameOriginPath(path) &&
      isLocalOrigin() &&
      (await refreshLocalSession(fetchImpl))
    ) {
      attempt.cleanup();
      attempt = await performFetch();
    }
    if (callerSignal?.aborted) {
      throw makeAbortError(callerSignal);
    }
    if (attempt.didTimeout()) {
      throw new ApiError(0, API_TIMEOUT_MESSAGE);
    }
    if (!attempt.response.ok) {
      let body: unknown = null;
      try {
        body = await attempt.response.json();
      } catch (e) {
        if (callerSignal?.aborted) {
          throw makeAbortError(callerSignal);
        }
        if (attempt.didTimeout() || (e as Error)?.name === "TimeoutError") {
          throw new ApiError(0, API_TIMEOUT_MESSAGE);
        }
        /* Gateways may return non-JSON. */
      }
      const record =
        body && typeof body === "object"
          ? (body as Record<string, unknown>)
          : undefined;
      const fallbackMessage =
        typeof httpErrorMessage === "function"
          ? httpErrorMessage(attempt.response.status)
          : httpErrorMessage;
      const message =
        typeof record?.error === "string" && record.error
          ? record.error
          : fallbackMessage;
      throw new ApiError(attempt.response.status, message, {
        code: parseErrorCode(record?.code),
        retryAfter: attempt.response.headers.get("retry-after") || undefined,
        upstreamCategory: parseUpstreamCategory(record?.upstreamCategory),
        upstreamStatus: parseUpstreamStatus(record?.upstreamStatus),
      });
    }
    return attempt;
  } catch (error) {
    attempt.cleanup();
    throw error;
  }
}

export async function api<T>(
  path: string,
  options: ApiRequestInit = {},
): Promise<T> {
  const attempt = await fetchApiResponse(path, options);
  try {
    const { response, didTimeout } = attempt;
    let data: T | undefined;
    try {
      data = await response.json();
    } catch (e) {
      if (options.signal?.aborted) {
        throw createCallerAbortError(options.signal);
      }
      if (didTimeout() || (e as Error)?.name === "TimeoutError") {
        throw new ApiError(0, API_TIMEOUT_MESSAGE);
      }
      /* Gateways may return non-JSON. */
    }
    if (data === undefined)
      throw new ApiError(response.status, "服务返回了无法解析的数据，请重试。");
    return data;
  } finally {
    attempt.cleanup();
  }
}
const DEFAULT_CLASSROOM_PAGE_SIZE = 400;
const MAX_CLASSROOM_PAGE_SIZE = 1000;
function normalizeClassroomPageSize(pageSize?: number): number {
  if (typeof pageSize !== "number" || Number.isNaN(pageSize)) {
    return DEFAULT_CLASSROOM_PAGE_SIZE;
  }
  if (pageSize <= 1) return 1;
  if (pageSize >= MAX_CLASSROOM_PAGE_SIZE) return MAX_CLASSROOM_PAGE_SIZE;
  return Math.trunc(pageSize);
}
export type PrefetchedClassroomMeta = {
  classroom: Classroom;
  analyses: Analysis[];
  retired_segment_ids?: string[];
};
export type ReadFullClassroomOptions = {
  onProgress?: (
    partial: ClassroomData,
    info: { pagesLoaded: number; complete: boolean },
  ) => void;
  pageSize?: number;
  maxRetries?: number;
  retryBaseDelayMs?: number;
  retryMaxDelayMs?: number;
  prefetchedMeta?: PrefetchedClassroomMeta;
};
function isRetryableClassroomError(error: unknown, signal?: AbortSignal) {
  if (signal?.aborted) return false;
  if (error instanceof ApiError) {
    return error.status === 0 || error.status === 429 || error.status >= 500;
  }
  return false;
}
export async function readFullClassroom(
  id: string,
  signal?: AbortSignal,
  options: ReadFullClassroomOptions = {},
): Promise<ClassroomData> {
  const pageSize = normalizeClassroomPageSize(options.pageSize);
  const maxRetries = Math.max(0, options.maxRetries ?? 3);
  const retryBaseDelayMs = Math.max(0, options.retryBaseDelayMs ?? 300);
  const retryMaxDelayMs = Math.max(
    retryBaseDelayMs,
    options.retryMaxDelayMs ?? 3000,
  );
  const prefetchedMeta = options.prefetchedMeta;
  let classroom: ClassroomData["classroom"] | undefined =
      prefetchedMeta?.classroom,
    analyses: ClassroomData["analyses"] | undefined = prefetchedMeta?.analyses,
    retiredSegmentIds: string[] | undefined =
      prefetchedMeta?.retired_segment_ids,
    cursor: number | null = 0,
    pagesLoaded = 0;
  const segments: ClassroomData["segments"] = [];
  const makePartial = (): ClassroomData | undefined =>
    pagesLoaded > 0 && classroom && analyses
      ? {
          classroom,
          segments: segments.slice(),
          analyses,
          nextCursor: cursor,
          ...(retiredSegmentIds?.length
            ? { retired_segment_ids: retiredSegmentIds }
            : {}),
        }
      : undefined;
  do {
    const currentCursor: number = cursor;
    const omitMeta = currentCursor > 0 || Boolean(prefetchedMeta);
    const path = `/api/classrooms/${encodeURIComponent(id)}?cursor=${currentCursor}&limit=${pageSize}${omitMeta ? "&meta=0" : ""}`;
    let page: ClassroomPage | undefined;
    for (let attempt = 0; ; attempt++) {
      try {
        page = await api<ClassroomPage>(path, { signal });
        break;
      } catch (error) {
        if (
          attempt >= maxRetries ||
          !isRetryableClassroomError(error, signal)
        ) {
          const partial = makePartial();
          if (partial && error instanceof Error) {
            (error as Error & { partial?: ClassroomData }).partial = partial;
          }
          throw error;
        }
        const delay = Math.min(retryMaxDelayMs, retryBaseDelayMs * 2 ** attempt);
        try {
          await sleepOrThrowAbort(delay, signal, createAbortError);
        } catch (abortErr) {
          const partial = makePartial();
          if (partial && abortErr instanceof Error) {
            (abortErr as Error & { partial?: ClassroomData }).partial = partial;
          }
          throw abortErr;
        }
      }
    }
    if (classroom === undefined) {
      if (!page.classroom || !page.analyses)
        throw new ApiError(500, "服务返回了不完整的课堂数据，请重试。");
      classroom = page.classroom;
      analyses = page.analyses;
      retiredSegmentIds = page.retired_segment_ids;
    }
    segments.push(...page.segments);
    cursor = page.nextCursor;
    pagesLoaded++;
    if (options.onProgress) {
      options.onProgress(
        {
          classroom,
          segments: segments.slice(),
          analyses: analyses!,
          nextCursor: cursor,
          ...(retiredSegmentIds?.length
            ? { retired_segment_ids: retiredSegmentIds }
            : {}),
        },
        { pagesLoaded, complete: cursor === null },
      );
    }
  } while (cursor !== null);
  return {
    classroom: classroom!,
    segments,
    analyses: analyses!,
    nextCursor: null,
    ...(retiredSegmentIds?.length
      ? { retired_segment_ids: retiredSegmentIds }
      : {}),
  };
}
export function computeResumeBase(
  segments: readonly Pick<Segment, "offset_ms">[],
  elapsedMs: number,
  fresh: boolean,
): number {
  if (fresh || segments.length === 0) return 0;
  let maxOffset = 0;
  for (const segment of segments) {
    if (Number.isFinite(segment.offset_ms) && segment.offset_ms > maxOffset) {
      maxOffset = segment.offset_ms;
    }
  }
  return Math.max(maxOffset + 1000, elapsedMs);
}
export async function refreshClassroomIfStale({
  classroom,
  segments,
  analyses,
  signal,
  pollFn = (path, reqSignal) =>
    api<ClassroomPollResponse>(path, { signal: reqSignal }),
  readFullFn = readFullClassroom,
}: {
  classroom: Classroom;
  segments: Segment[];
  analyses: Analysis[];
  signal?: AbortSignal;
  pollFn?: (
    path: string,
    reqSignal?: AbortSignal,
  ) => Promise<ClassroomPollResponse>;
  readFullFn?: (
    id: string,
    reqSignal?: AbortSignal,
    options?: ReadFullClassroomOptions,
  ) => Promise<ClassroomData>;
}): Promise<{
  changed: boolean;
  segmentsReloaded: boolean;
  classroom: Classroom;
  segments: Segment[];
  analyses: Analysis[];
  retired_segment_ids?: string[];
}> {
  const path = buildClassroomPollPath(classroom.id, {
    revision: classroom.revision,
    segmentsRevision: classroom.segments_revision ?? 0,
    ...(classroom.speaker_labels_revision !== undefined
      ? { speakerLabelsRevision: classroom.speaker_labels_revision }
      : {}),
    analysisCount: analyses.length,
    latestAnalysisId: analyses[0]?.id ?? "",
  });
  const polled = await pollFn(path, signal);
  if (isClassroomPollUnchanged(polled)) {
    return {
      changed: false,
      segmentsReloaded: false,
      classroom,
      segments,
      analyses,
    };
  }
  if (
    hasNewerRevision(
      classroom.segments_revision,
      polled.classroom.segments_revision ?? 0,
    )
  ) {
    const prefetchedMeta: PrefetchedClassroomMeta = {
      classroom: polled.classroom,
      analyses: polled.analyses,
      ...(polled.retired_segment_ids !== undefined
        ? { retired_segment_ids: polled.retired_segment_ids }
        : {}),
    };
    const full = await readFullFn(classroom.id, signal, { prefetchedMeta });
    return {
      changed: true,
      segmentsReloaded: true,
      classroom: full.classroom,
      segments: full.segments,
      analyses: full.analyses,
      ...(full.retired_segment_ids?.length
        ? { retired_segment_ids: full.retired_segment_ids }
        : {}),
    };
  }
  return {
    changed: true,
    segmentsReloaded: false,
    classroom: {
      ...polled.classroom,
      segments_revision: classroom.segments_revision ?? 0,
    },
    segments,
    analyses: polled.analyses,
  };
}
export type ClassroomExportData = {
  classroom: Pick<Classroom, "title" | "notes"> &
    Partial<Pick<Classroom, "speaker_labels">>;
  segments: ClassroomData["segments"];
  analyses: ClassroomData["analyses"];
  nextCursor?: number | null;
  stale?: boolean;
};

export type ClassroomExportFormat =
  | "md"
  | "txt"
  | "srt"
  | "vtt"
  | "csv"
  | "json"
  | "html";

export type ClassroomExportLanguage = "bilingual" | "en" | "zh";

export type ClassroomExportSections = {
  transcript: boolean;
  notes: boolean;
  summaries: boolean;
};

export type ClassroomExportOptions = {
  format?: ClassroomExportFormat;
  sections?: Partial<ClassroomExportSections>;
  language?: ClassroomExportLanguage;
  includeTimestamps?: boolean;
  includeSpeakers?: boolean;
  partial?: boolean;
  stale?: boolean;
};

export type ClassroomExportResult = {
  filename: string;
  content: string;
  mimeType: string;
  extension: string;
  format: ClassroomExportFormat;
  partial: boolean;
  stale: boolean;
};

export const DEFAULT_CUE_DURATION_MS = 4000;

export const EXPORT_FORMAT_META: Record<
  ClassroomExportFormat,
  {
    label: string;
    extension: string;
    mimeType: string;
    subtitleOnly: boolean;
  }
> = {
  md: {
    label: "Markdown",
    extension: "md",
    mimeType: "text/markdown;charset=utf-8",
    subtitleOnly: false,
  },
  srt: {
    label: "SRT 字幕",
    extension: "srt",
    mimeType: "application/x-subrip;charset=utf-8",
    subtitleOnly: true,
  },
  vtt: {
    label: "WebVTT",
    extension: "vtt",
    mimeType: "text/vtt;charset=utf-8",
    subtitleOnly: true,
  },
  txt: {
    label: "纯文本",
    extension: "txt",
    mimeType: "text/plain;charset=utf-8",
    subtitleOnly: false,
  },
  csv: {
    label: "CSV",
    extension: "csv",
    mimeType: "text/csv;charset=utf-8",
    subtitleOnly: false,
  },
  json: {
    label: "JSON",
    extension: "json",
    mimeType: "application/json;charset=utf-8",
    subtitleOnly: false,
  },
  html: {
    label: "打印 / PDF",
    extension: "html",
    mimeType: "text/html;charset=utf-8",
    subtitleOnly: false,
  },
};

function clampExportMs(ms: number): number {
  return Number.isFinite(ms) ? Math.max(0, Math.round(ms)) : 0;
}

export function formatSubtitleTimestamp(
  ms: number,
  separator: "," | ".",
): string {
  const totalMs = clampExportMs(ms);
  const hours = Math.floor(totalMs / 3600000);
  const minutes = Math.floor((totalMs % 3600000) / 60000);
  const seconds = Math.floor((totalMs % 60000) / 1000);
  const millis = totalMs % 1000;
  return (
    String(hours).padStart(2, "0") +
    ":" +
    String(minutes).padStart(2, "0") +
    ":" +
    String(seconds).padStart(2, "0") +
    separator +
    String(millis).padStart(3, "0")
  );
}

export function sanitizeExportFilename(
  title: string,
  extension: string,
  partial: boolean,
  stale = false,
): string {
  const cleaned = (title || "")
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, "-")
    .replace(/[. ]+$/g, "")
    .trim();
  const base = cleaned || "课堂导出";
  const ext = extension.replace(/^\.+/, "") || "txt";
  const suffix = `${partial ? "-部分" : ""}${stale ? "-本地快照" : ""}`;
  return `${base}${suffix}.${ext}`;
}

const CSV_FORMULA_PREFIX_RE = /^(?:[\t\r]|\s*[=+\-@])/;

export function escapeCsvField(
  value: string | number | null | undefined,
): string {
  const raw = value == null ? "" : String(value);
  const str = CSV_FORMULA_PREFIX_RE.test(raw) ? `'${raw}` : raw;
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function escapeVttCueText(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function normalizeSubtitleLines(lines: readonly string[]): string[] {
  const result: string[] = [];
  for (const raw of lines) {
    const normalized = raw.replace(/\r\n?/g, "\n");
    for (const line of normalized.split("\n")) {
      if (line.trim().length > 0) {
        result.push(line);
      }
    }
  }
  return result;
}

function partialNoticeText(segmentCount: number): string {
  return `注意：课堂转写尚未完整读取，以下仅包含已加载的前 ${segmentCount} 段原文。`;
}

function staleNoticeText(): string {
  return "注意：导出前同步最新课堂数据失败，以下内容为当前本地快照，可能不是最新版本。";
}

function exportNoticeTexts(
  segmentCount: number,
  partial: boolean,
  stale: boolean,
): string[] {
  const notices: string[] = [];
  if (partial) {
    notices.push(partialNoticeText(segmentCount));
  }
  if (stale) {
    notices.push(staleNoticeText());
  }
  return notices;
}

function normalizeExportSections(
  sections?: Partial<ClassroomExportSections>,
): ClassroomExportSections {
  return {
    transcript: sections?.transcript ?? true,
    notes: sections?.notes ?? true,
    summaries: sections?.summaries ?? true,
  };
}

function segmentTextLines(
  segment: Pick<Segment, "english" | "chinese">,
  language: ClassroomExportLanguage,
): string[] {
  const en = segment.english.trim();
  const zh = segment.chinese.trim();
  if (language === "en") {
    return en ? [en] : [];
  }
  if (language === "zh") {
    return zh ? [zh] : [];
  }
  const lines: string[] = [];
  if (en) lines.push(en);
  if (zh) lines.push(zh);
  return lines;
}

type SubtitleCue = {
  index: number;
  startMs: number;
  endMs: number;
  lines: string[];
};

type PreparedSubtitleCue = {
  originalIndex: number;
  startMs: number;
  maxMemberStartMs: number;
  lines: string[];
};

function resolveMaxMemberStartMs(
  segment: Segment,
  startMs: number,
  memberStartMsById: ReadonlyMap<string, number>,
): number {
  const ids = segment.translation_group;
  if (!ids?.length || ids[0] !== segment.id) {
    return startMs;
  }
  let maxStartMs = startMs;
  for (const id of ids) {
    const memberStartMs = memberStartMsById.get(id);
    if (memberStartMs === undefined) {
      return startMs;
    }
    if (memberStartMs > maxStartMs) {
      maxStartMs = memberStartMs;
    }
  }
  return maxStartMs;
}

function resolveExportSpeakerName(
  segment: Pick<Segment, "speaker">,
  speakerLabels: SpeakerLabels | undefined,
  includeSpeakers: boolean,
): string {
  if (!includeSpeakers || !segment.speaker) return "";
  return formatSpeakerDisplayName(segment.speaker, speakerLabels);
}

function buildSubtitleCues(
  segments: readonly Segment[],
  language: ClassroomExportLanguage,
  speakerLabels?: SpeakerLabels,
  includeSpeakers = true,
): SubtitleCue[] {
  const memberStartMsById = new Map<string, number>();
  for (const segment of segments) {
    memberStartMsById.set(segment.id, clampExportMs(segment.offset_ms));
  }

  const displayed = displaySegments([...segments]);
  const ordered: PreparedSubtitleCue[] = [];
  for (let originalIndex = 0; originalIndex < displayed.length; originalIndex++) {
    const segment = displayed[originalIndex];
    const lines = normalizeSubtitleLines(segmentTextLines(segment, language));
    if (lines.length === 0) continue;
    const speakerName = resolveExportSpeakerName(
      segment,
      speakerLabels,
      includeSpeakers,
    );
    if (speakerName) {
      lines[0] = `${speakerName}: ${lines[0]}`;
    }
    const startMs = clampExportMs(segment.offset_ms);
    ordered.push({
      originalIndex,
      startMs,
      maxMemberStartMs: resolveMaxMemberStartMs(
        segment,
        startMs,
        memberStartMsById,
      ),
      lines,
    });
  }
  ordered.sort((a, b) => a.startMs - b.startMs || a.originalIndex - b.originalIndex);

  const cues: SubtitleCue[] = [];
  for (let runStart = 0; runStart < ordered.length; ) {
    const runStartMs = ordered[runStart].startMs;
    let runEndExclusive = runStart + 1;
    let runMaxMemberStartMs = ordered[runStart].maxMemberStartMs;
    while (
      runEndExclusive < ordered.length &&
      ordered[runEndExclusive].startMs === runStartMs
    ) {
      if (ordered[runEndExclusive].maxMemberStartMs > runMaxMemberStartMs) {
        runMaxMemberStartMs = ordered[runEndExclusive].maxMemberStartMs;
      }
      runEndExclusive++;
    }

    const runLength = runEndExclusive - runStart;
    const nextCue = ordered[runEndExclusive];
    const runSpanEndMs = nextCue
      ? nextCue.startMs
      : Math.max(
          runMaxMemberStartMs + DEFAULT_CUE_DURATION_MS,
          runStartMs + runLength * DEFAULT_CUE_DURATION_MS,
        );
    const spanMs = runSpanEndMs - runStartMs;

    if (spanMs < runLength) {
      const combinedLines: string[] = [];
      for (let k = 0; k < runLength; k++) {
        combinedLines.push(...ordered[runStart + k].lines);
      }
      cues.push({
        index: cues.length + 1,
        startMs: runStartMs,
        endMs: runSpanEndMs,
        lines: combinedLines,
      });
    } else {
      for (let k = 0; k < runLength; k++) {
        const cueStartMs =
          k === 0
            ? runStartMs
            : runStartMs + Math.floor((spanMs * k) / runLength);
        const cueEndMs =
          k === runLength - 1
            ? runSpanEndMs
            : runStartMs + Math.floor((spanMs * (k + 1)) / runLength);
        cues.push({
          index: cues.length + 1,
          startMs: cueStartMs,
          endMs: cueEndMs,
          lines: ordered[runStart + k].lines,
        });
      }
    }

    runStart = runEndExclusive;
  }
  return cues;
}

function serializeMarkdown(
  data: ClassroomExportData,
  sections: ClassroomExportSections,
  language: ClassroomExportLanguage,
  includeTimestamps: boolean,
  includeSpeakers: boolean,
  partial: boolean,
  stale: boolean,
): string {
  const parts: string[] = [`# ${data.classroom.title}`];
  const notices = exportNoticeTexts(data.segments.length, partial, stale);
  if (notices.length > 0) {
    parts.push(notices.map((notice) => `> ${notice}`).join("\n>\n"));
  }

  if (sections.transcript) {
    const displayed = displaySegments(data.segments);
    const segmentBlocks: string[] = [];
    for (const s of displayed) {
      const bookmarkPrefix = s.bookmarked ? "★ " : "";
      const tsPrefix = includeTimestamps
        ? `[${formatTime(clampExportMs(s.offset_ms))}] `
        : "";
      const speakerName = resolveExportSpeakerName(
        s,
        data.classroom.speaker_labels,
        includeSpeakers,
      );
      const speakerPrefix = speakerName ? `**${speakerName}**: ` : "";
      const prefix = `${bookmarkPrefix}${tsPrefix}${speakerPrefix}`;
      if (language === "bilingual") {
        segmentBlocks.push(`${prefix}${s.english}\n\n${s.chinese}`);
      } else if (language === "en") {
        if (s.english.trim()) {
          segmentBlocks.push(`${prefix}${s.english}`);
        }
      } else {
        if (s.chinese.trim()) {
          segmentBlocks.push(`${prefix}${s.chinese}`);
        }
      }
    }
    if (segmentBlocks.length > 0) {
      parts.push(segmentBlocks.join("\n\n"));
    }
  }

  if (sections.notes) {
    parts.push(`## 我的笔记\n\n${data.classroom.notes}`);
  }

  if (sections.summaries && data.analyses.length > 0) {
    parts.push(
      data.analyses.map((a) => `## ${a.title}\n\n${a.content}`).join("\n\n"),
    );
  }

  return parts.join("\n\n");
}

function serializePlainText(
  data: ClassroomExportData,
  sections: ClassroomExportSections,
  language: ClassroomExportLanguage,
  includeTimestamps: boolean,
  includeSpeakers: boolean,
  partial: boolean,
  stale: boolean,
): string {
  const parts: string[] = [data.classroom.title];
  const notices = exportNoticeTexts(data.segments.length, partial, stale);
  if (notices.length > 0) {
    parts.push(notices.join("\n"));
  }

  if (sections.transcript) {
    const transcriptText = formatTranscriptForCopy(data.segments, {
      language,
      includeTimestamps,
      includeSpeakers,
      speakerLabels: data.classroom.speaker_labels,
    });
    if (transcriptText) {
      parts.push(transcriptText);
    }
  }

  if (sections.notes) {
    parts.push(`=== 我的笔记 ===\n${data.classroom.notes}`);
  }

  if (sections.summaries && data.analyses.length > 0) {
    parts.push(
      data.analyses
        .map((a) => `=== ${a.title} ===\n${a.content}`)
        .join("\n\n"),
    );
  }

  return parts.join("\n\n");
}

function serializeSrt(
  data: ClassroomExportData,
  language: ClassroomExportLanguage,
  includeSpeakers: boolean,
): string {
  const cues = buildSubtitleCues(
    data.segments,
    language,
    data.classroom.speaker_labels,
    includeSpeakers,
  );
  return cues
    .map(
      (cue) =>
        `${cue.index}\n${formatSubtitleTimestamp(cue.startMs, ",")} --> ${formatSubtitleTimestamp(cue.endMs, ",")}\n${cue.lines.join("\n")}`,
    )
    .join("\n\n");
}

function serializeVtt(
  data: ClassroomExportData,
  language: ClassroomExportLanguage,
  includeSpeakers: boolean,
  partial: boolean,
  stale: boolean,
): string {
  const blocks: string[] = ["WEBVTT"];
  for (const notice of exportNoticeTexts(data.segments.length, partial, stale)) {
    const safeLines = normalizeSubtitleLines([notice]).map((line) =>
      line.replace(/-->/g, "--&gt;"),
    );
    if (safeLines.length > 0) {
      blocks.push(`NOTE ${safeLines.join("\n")}`);
    }
  }
  const cues = buildSubtitleCues(
    data.segments,
    language,
    data.classroom.speaker_labels,
    includeSpeakers,
  );
  for (const cue of cues) {
    const escapedLines = cue.lines.map(escapeVttCueText);
    blocks.push(
      `${cue.index}\n${formatSubtitleTimestamp(cue.startMs, ".")} --> ${formatSubtitleTimestamp(cue.endMs, ".")}\n${escapedLines.join("\n")}`,
    );
  }
  return blocks.join("\n\n");
}

function serializeCsv(
  data: ClassroomExportData,
  sections: ClassroomExportSections,
  language: ClassroomExportLanguage,
  includeTimestamps: boolean,
  includeSpeakers: boolean,
  partial: boolean,
  stale: boolean,
): string {
  const notices = exportNoticeTexts(data.segments.length, partial, stale);
  const displayed = sections.transcript ? displaySegments(data.segments) : [];
  const includeSpeakerColumn =
    includeSpeakers && displayed.some((s) => Boolean(s.speaker));
  const includeEnglish = sections.transcript && language !== "zh";
  const includeChinese = sections.transcript && language !== "en";
  const includeTitle = sections.notes || sections.summaries;
  const includeContent =
    sections.notes || sections.summaries || notices.length > 0;

  const headers: string[] = ["section"];
  if (includeTimestamps) {
    headers.push("timestamp", "offset_ms");
  }
  if (includeSpeakerColumn) headers.push("speaker");
  if (includeEnglish) headers.push("english");
  if (includeChinese) headers.push("chinese");
  if (includeTitle) headers.push("title");
  if (includeContent) headers.push("content");

  const rows: string[] = [headers.map(escapeCsvField).join(",")];

  const pushRow = (record: Record<string, string | number>) => {
    rows.push(
      headers.map((col) => escapeCsvField(record[col] ?? "")).join(","),
    );
  };

  for (const notice of notices) {
    pushRow({
      section: "notice",
      content: notice,
    });
  }

  if (sections.transcript) {
    for (const s of displayed) {
      const lines = segmentTextLines(s, language);
      if (lines.length === 0) continue;
      const ms = clampExportMs(s.offset_ms);
      pushRow({
        section: "transcript",
        timestamp: formatTime(ms),
        offset_ms: ms,
        speaker: resolveExportSpeakerName(
          s,
          data.classroom.speaker_labels,
          includeSpeakers,
        ),
        english: s.english,
        chinese: s.chinese,
      });
    }
  }

  if (sections.notes) {
    pushRow({
      section: "notes",
      title: "我的笔记",
      content: data.classroom.notes,
    });
  }

  if (sections.summaries) {
    for (const analysis of data.analyses) {
      pushRow({
        section: "summary",
        title: analysis.title,
        content: analysis.content,
      });
    }
  }

  return rows.join("\n");
}

function serializeJson(
  data: ClassroomExportData,
  sections: ClassroomExportSections,
  language: ClassroomExportLanguage,
  includeTimestamps: boolean,
  includeSpeakers: boolean,
  partial: boolean,
  stale: boolean,
): string {
  const notices = exportNoticeTexts(data.segments.length, partial, stale);
  const payload: Record<string, unknown> = {
    title: data.classroom.title,
    partial,
    stale,
    notice: notices.length > 0 ? notices.join("\n") : null,
    language,
    includeTimestamps,
    sections,
  };
  if (
    includeSpeakers &&
    data.classroom.speaker_labels &&
    Object.keys(data.classroom.speaker_labels).length > 0
  ) {
    payload.speaker_labels = data.classroom.speaker_labels;
  }

  if (sections.transcript) {
    payload.transcript = displaySegments(data.segments)
      .filter((s) => segmentTextLines(s, language).length > 0)
      .map((s) => {
        const ms = clampExportMs(s.offset_ms);
        const item: Record<string, unknown> = { id: s.id };
        if (includeTimestamps) {
          item.offset_ms = ms;
          item.timestamp = formatTime(ms);
        }
        if (includeSpeakers && s.speaker) {
          item.speaker = s.speaker;
          item.speaker_name = formatSpeakerDisplayName(
            s.speaker,
            data.classroom.speaker_labels,
          );
        }
        if (language !== "zh") {
          item.english = s.english;
        }
        if (language !== "en") {
          item.chinese = s.chinese;
        }
        return item;
      });
  }

  if (sections.notes) {
    payload.notes = data.classroom.notes;
  }

  if (sections.summaries) {
    payload.summaries = data.analyses.map((a) => ({
      id: a.id,
      title: a.title,
      content: a.content,
      created_at: a.created_at,
    }));
  }

  return JSON.stringify(payload, null, 2);
}

function serializePrintableHtml(
  data: ClassroomExportData,
  sections: ClassroomExportSections,
  language: ClassroomExportLanguage,
  includeTimestamps: boolean,
  includeSpeakers: boolean,
  partial: boolean,
  stale: boolean,
): string {
  const escapedTitle = escapeHtml(data.classroom.title || "课堂导出");
  const bodyParts: string[] = [];

  for (const notice of exportNoticeTexts(data.segments.length, partial, stale)) {
    bodyParts.push(
      `<aside class="notice" role="note">${escapeHtml(notice)}</aside>`,
    );
  }

  if (sections.transcript) {
    const rows = displaySegments(data.segments)
      .map((s) => {
        const lines = segmentTextLines(s, language);
        if (lines.length === 0) return "";
        const tsHtml = includeTimestamps
          ? `<div class="ts">${escapeHtml(formatTime(clampExportMs(s.offset_ms)))}</div>`
          : "";
        const speakerName = resolveExportSpeakerName(
          s,
          data.classroom.speaker_labels,
          includeSpeakers,
        );
        const speakerHtml = speakerName
          ? `<div class="speaker">${escapeHtml(speakerName)}</div>`
          : "";
        const enHtml =
          language !== "zh" && s.english.trim()
            ? `<p class="en">${escapeHtml(s.english)}</p>`
            : "";
        const zhHtml =
          language !== "en" && s.chinese.trim()
            ? `<p class="zh">${escapeHtml(s.chinese)}</p>`
            : "";
        return `<article class="segment">${tsHtml}<div class="segment-text">${speakerHtml}${enHtml}${zhHtml}</div></article>`;
      })
      .filter(Boolean)
      .join("\n");

    bodyParts.push(
      `<section class="section"><h2>课堂原文</h2>${rows || '<p class="empty">暂无转写内容。</p>'}</section>`,
    );
  }

  if (sections.notes) {
    const notesContent = data.classroom.notes.trim()
      ? `<div class="content-block">${escapeHtml(data.classroom.notes)}</div>`
      : '<p class="empty">暂无笔记。</p>';
    bodyParts.push(
      `<section class="section"><h2>我的笔记</h2>${notesContent}</section>`,
    );
  }

  if (sections.summaries) {
    const summariesHtml = data.analyses.length
      ? data.analyses
          .map(
            (a) =>
              `<article class="summary-card"><h3>${escapeHtml(a.title)}</h3><div class="content-block">${escapeHtml(a.content)}</div></article>`,
          )
          .join("\n")
      : '<p class="empty">暂无 AI 总结。</p>';
    bodyParts.push(
      `<section class="section"><h2>AI 总结</h2>${summariesHtml}</section>`,
    );
  }

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapedTitle}</title>
<style>
  @page { margin: 16mm; }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    padding: 32px 24px;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
    color: #1f2e2b;
    background: #ffffff;
    line-height: 1.7;
    font-size: 14px;
  }
  main {
    max-width: 820px;
    margin: 0 auto;
  }
  header {
    border-bottom: 2px solid #267c65;
    padding-bottom: 12px;
    margin-bottom: 24px;
  }
  h1 {
    margin: 0;
    font-size: 24px;
    color: #162621;
  }
  .notice {
    padding: 12px 14px;
    margin-bottom: 20px;
    border: 1px solid #e6cfa3;
    border-radius: 8px;
    background: #fffaf0;
    color: #7a4d25;
    font-size: 13px;
  }
  .section {
    margin-bottom: 28px;
  }
  h2 {
    margin: 0 0 14px;
    font-size: 17px;
    color: #1e4d3b;
    border-bottom: 1px solid #e5e9e3;
    padding-bottom: 6px;
  }
  h3 {
    margin: 0 0 8px;
    font-size: 15px;
    color: #1f2e2b;
  }
  .segment {
    display: flex;
    gap: 14px;
    padding: 10px 0;
    border-bottom: 1px solid #f0f3ef;
    break-inside: avoid;
  }
  .ts {
    flex: 0 0 54px;
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    font-size: 12px;
    color: #52625a;
    padding-top: 2px;
  }
  .segment-text {
    flex: 1;
    min-width: 0;
  }
  .speaker {
    display: inline-block;
    margin-bottom: 4px;
    padding: 1px 7px;
    border-radius: 999px;
    background: #eef5f2;
    color: #1e4d3b;
    font-size: 11px;
    font-weight: 600;
  }
  .en {
    margin: 0;
    color: #1f2e2b;
  }
  .zh {
    margin: 4px 0 0;
    color: #43534b;
    font-size: 13px;
  }
  .summary-card {
    padding: 12px 14px;
    margin-bottom: 14px;
    border: 1px solid #e5e9e3;
    border-radius: 8px;
    break-inside: avoid;
  }
  .content-block {
    white-space: pre-wrap;
    word-break: break-word;
  }
  .empty {
    color: #52625a;
    font-size: 13px;
  }
  @media print {
    body { padding: 0; }
    .summary-card { border-color: #d0d7d2; }
  }
</style>
</head>
<body>
<main>
  <header>
    <h1>${escapedTitle}</h1>
  </header>
  ${bodyParts.join("\n  ")}
</main>
</body>
</html>`;
}

export function formatTranscriptForCopy(
  segments: readonly Segment[],
  options: {
    language?: ClassroomExportLanguage;
    includeTimestamps?: boolean;
    includeSpeakers?: boolean;
    speakerLabels?: SpeakerLabels;
  } = {},
): string {
  const language = options.language ?? "bilingual";
  const includeTimestamps = options.includeTimestamps ?? true;
  const includeSpeakers = options.includeSpeakers ?? true;
  const blocks: string[] = [];
  for (const s of displaySegments([...segments])) {
    const lines = segmentTextLines(s, language);
    if (lines.length === 0) continue;
    const tsPrefix = includeTimestamps
      ? `[${formatTime(clampExportMs(s.offset_ms))}] `
      : "";
    const speakerName = resolveExportSpeakerName(
      s,
      options.speakerLabels,
      includeSpeakers,
    );
    const speakerPrefix = speakerName ? `${speakerName}: ` : "";
    const prefix = `${tsPrefix}${speakerPrefix}`;
    if (lines.length === 1) {
      blocks.push(`${prefix}${lines[0]}`);
    } else {
      blocks.push(`${prefix}${lines[0]}\n${lines[1]}`);
    }
  }
  return blocks.join("\n\n");
}

export function buildClassroomExport(
  data: ClassroomExportData,
  options: ClassroomExportOptions = {},
): ClassroomExportResult {
  const format: ClassroomExportFormat = options.format ?? "md";
  const meta = EXPORT_FORMAT_META[format];
  const partial = options.partial ?? data.nextCursor != null;
  const stale = options.stale ?? data.stale ?? false;
  const language: ClassroomExportLanguage = options.language ?? "bilingual";
  const includeTimestamps = meta.subtitleOnly
    ? true
    : (options.includeTimestamps ?? true);
  const includeSpeakers = options.includeSpeakers ?? true;
  const sections = meta.subtitleOnly
    ? { transcript: true, notes: false, summaries: false }
    : normalizeExportSections(options.sections);

  let content: string;
  switch (format) {
    case "md":
      content = serializeMarkdown(
        data,
        sections,
        language,
        includeTimestamps,
        includeSpeakers,
        partial,
        stale,
      );
      break;
    case "txt":
      content = serializePlainText(
        data,
        sections,
        language,
        includeTimestamps,
        includeSpeakers,
        partial,
        stale,
      );
      break;
    case "srt":
      content = serializeSrt(data, language, includeSpeakers);
      break;
    case "vtt":
      content = serializeVtt(data, language, includeSpeakers, partial, stale);
      break;
    case "csv":
      content = serializeCsv(
        data,
        sections,
        language,
        includeTimestamps,
        includeSpeakers,
        partial,
        stale,
      );
      break;
    case "json":
      content = serializeJson(
        data,
        sections,
        language,
        includeTimestamps,
        includeSpeakers,
        partial,
        stale,
      );
      break;
    case "html":
      content = serializePrintableHtml(
        data,
        sections,
        language,
        includeTimestamps,
        includeSpeakers,
        partial,
        stale,
      );
      break;
  }

  const filename = sanitizeExportFilename(
    data.classroom.title,
    meta.extension,
    partial,
    stale,
  );
  return {
    filename,
    content,
    mimeType: meta.mimeType,
    extension: meta.extension,
    format,
    partial,
    stale,
  };
}

export function downloadClassroom(
  data: ClassroomExportData,
  options?: ClassroomExportOptions,
) {
  const { filename, content, mimeType } = buildClassroomExport(data, options);
  const url = URL.createObjectURL(new Blob([content], { type: mimeType }));
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
export function isCompleteDurableBackupOptions(
  options?: ClassroomExportOptions,
): boolean {
  if (!options) return true;
  if (options.partial) return false;
  const format = options.format ?? "md";
  if (EXPORT_FORMAT_META[format].subtitleOnly) return false;
  const language = options.language ?? "bilingual";
  if (language !== "bilingual") return false;
  const sections = options.sections;
  if (sections) {
    if (!sections.transcript || !sections.notes || !sections.summaries) {
      return false;
    }
  }
  return true;
}

export function printClassroomExport(
  data: ClassroomExportData,
  options?: ClassroomExportOptions,
): boolean {
  if (typeof document === "undefined" || !document.body) {
    return false;
  }
  const { content } = buildClassroomExport(data, {
    ...options,
    format: "html",
  });
  const iframe = document.createElement("iframe");
  iframe.setAttribute("aria-hidden", "true");
  iframe.style.position = "fixed";
  iframe.style.width = "0";
  iframe.style.height = "0";
  iframe.style.border = "0";
  iframe.style.right = "0";
  iframe.style.bottom = "0";
  document.body.appendChild(iframe);

  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    iframe.remove();
  };

  const doc = iframe.contentDocument;
  const win = iframe.contentWindow;
  if (!doc || !win) {
    cleanup();
    return false;
  }

  doc.open();
  doc.write(content);
  doc.close();

  win.addEventListener?.("afterprint", cleanup, { once: true });
  win.focus();
  win.print();
  setTimeout(cleanup, 60000);
  return true;
}

export type GroupedClassroomExportSection = {
  classroomId: string;
  title?: string;
  segments: ClassroomData["segments"];
};
export type GroupedClassroomExportData = {
  title: string;
  groups: readonly GroupedClassroomExportSection[];
};
export function buildGroupedClassroomExport(data: GroupedClassroomExportData) {
  const sections = data.groups.map((group) => {
    const heading = group.title
      ? `${group.title} (${group.classroomId})`
      : `课堂 (${group.classroomId})`;
    const body = displaySegments(group.segments)
      .map((s) => `[${formatTime(s.offset_ms)}] ${s.english}\n\n${s.chinese}`)
      .join("\n\n");
    return `## ${heading}\n\n${body}`;
  });
  const content = `# ${data.title}\n\n${sections.join("\n\n")}\n`;
  const safeTitle = data.title.replace(/[<>:"/\\|?*]/g, "-");
  const filename = `${safeTitle}.md`;
  return { filename, content };
}
export function downloadGroupedClassroomBackup(
  data: GroupedClassroomExportData,
) {
  const { filename, content } = buildGroupedClassroomExport(data);
  const url = URL.createObjectURL(
    new Blob([content], { type: "text/markdown;charset=utf-8" }),
  );
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
