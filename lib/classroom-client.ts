import {
  formatTime,
  type Analysis,
  type Classroom,
  type ClassroomData,
  type ClassroomPage,
  type Segment,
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

export async function api<T>(
  path: string,
  options: ApiRequestInit = {},
): Promise<T> {
  const { timeoutMs: rawTimeoutMs, ...fetchOptions } = options;
  const timeoutMs = resolveTimeoutMs(rawTimeoutMs, API_TIMEOUT_MS);
  type FetchAttempt = {
    response: Response;
    didTimeout: () => boolean;
    cleanup: () => void;
  };
  const performFetch = async (): Promise<FetchAttempt> => {
    if (fetchOptions.signal?.aborted) {
      throw createCallerAbortError(fetchOptions.signal);
    }
    const { signal, didTimeout, cleanup } = composeFetchSignal(
      fetchOptions.signal,
      timeoutMs,
    );
    try {
      const response = await fetch(path, {
        ...fetchOptions,
        credentials: fetchOptions.credentials ?? "same-origin",
        headers: {
          "Content-Type": "application/json",
          ...fetchOptions.headers,
        },
        signal,
      });
      return { response, didTimeout, cleanup };
    } catch (e) {
      cleanup();
      if (fetchOptions.signal?.aborted) {
        throw createCallerAbortError(fetchOptions.signal);
      }
      throw new ApiError(
        0,
        didTimeout() || (e as Error)?.name === "TimeoutError"
          ? API_TIMEOUT_MESSAGE
          : "网络连接失败，请检查网络后重试。",
      );
    }
  };
  let attempt = await performFetch();
  try {
    if (
      attempt.response.status === 401 &&
      isSameOriginPath(path) &&
      isLocalOrigin() &&
      (await refreshLocalSession())
    ) {
      attempt.cleanup();
      attempt = await performFetch();
    }
    if (fetchOptions.signal?.aborted) {
      throw createCallerAbortError(fetchOptions.signal);
    }
    const { response, didTimeout } = attempt;
    if (didTimeout()) {
      throw new ApiError(0, API_TIMEOUT_MESSAGE);
    }
    let data:
      | (T & {
          error?: string;
          code?: unknown;
          upstreamCategory?: unknown;
          upstreamStatus?: unknown;
        })
      | undefined;
    try {
      data = await response.json();
    } catch (e) {
      if (fetchOptions.signal?.aborted) {
        throw createCallerAbortError(fetchOptions.signal);
      }
      if (didTimeout() || (e as Error)?.name === "TimeoutError") {
        throw new ApiError(0, API_TIMEOUT_MESSAGE);
      }
      /* Gateways may return non-JSON. */
    }
    if (!response.ok)
      throw new ApiError(
        response.status,
        data?.error || `请求失败（${response.status}），请重试。`,
        {
          code: parseErrorCode(data?.code),
          retryAfter: response.headers.get("retry-after") || undefined,
          upstreamCategory: parseUpstreamCategory(data?.upstreamCategory),
          upstreamStatus: parseUpstreamStatus(data?.upstreamStatus),
        },
      );
    if (data === undefined)
      throw new ApiError(response.status, "服务返回了无法解析的数据，请重试。");
    return data;
  } finally {
    attempt.cleanup();
  }
}
const DEFAULT_CLASSROOM_PAGE_SIZE = 1000;
const MAX_CLASSROOM_PAGE_SIZE = 1000;
function normalizeClassroomPageSize(pageSize?: number): number {
  if (typeof pageSize !== "number" || Number.isNaN(pageSize)) {
    return DEFAULT_CLASSROOM_PAGE_SIZE;
  }
  if (pageSize <= 1) return 1;
  if (pageSize >= MAX_CLASSROOM_PAGE_SIZE) return MAX_CLASSROOM_PAGE_SIZE;
  return Math.trunc(pageSize);
}
export type ReadFullClassroomOptions = {
  onProgress?: (
    partial: ClassroomData,
    info: { pagesLoaded: number; complete: boolean },
  ) => void;
  pageSize?: number;
  maxRetries?: number;
  retryBaseDelayMs?: number;
  retryMaxDelayMs?: number;
};
function isRetryableClassroomError(error: unknown, signal?: AbortSignal) {
  if (signal?.aborted) return false;
  if (error instanceof ApiError) {
    return error.status === 0 || error.status === 429 || error.status >= 500;
  }
  return false;
}
function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) {
    if (signal?.aborted) {
      const err = new Error("请求已取消。");
      err.name = "AbortError";
      return Promise.reject(err);
    }
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      const err = new Error("请求已取消。");
      err.name = "AbortError";
      reject(err);
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      const err = new Error("请求已取消。");
      err.name = "AbortError";
      reject(err);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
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
  let classroom: ClassroomData["classroom"] | undefined,
    analyses: ClassroomData["analyses"] | undefined,
    cursor: number | null = 0,
    pagesLoaded = 0;
  const segments: ClassroomData["segments"] = [];
  const makePartial = (): ClassroomData | undefined =>
    classroom && analyses
      ? {
          classroom,
          segments: segments.slice(),
          analyses,
          nextCursor: cursor,
        }
      : undefined;
  do {
    const currentCursor: number = cursor;
    const path = `/api/classrooms/${encodeURIComponent(id)}?cursor=${currentCursor}&limit=${pageSize}${currentCursor > 0 ? "&meta=0" : ""}`;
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
          await sleepWithAbort(delay, signal);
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
    }
    segments.push(...page.segments);
    cursor = page.nextCursor;
    pagesLoaded++;
    if (options.onProgress) {
      const complete = cursor === null;
      options.onProgress(
        {
          classroom,
          segments: complete ? segments : segments.slice(),
          analyses: analyses!,
          nextCursor: cursor,
        },
        { pagesLoaded, complete },
      );
    }
  } while (cursor !== null);
  return {
    classroom: classroom!,
    segments,
    analyses: analyses!,
    nextCursor: null,
  };
}
export type ClassroomExportData = {
  classroom: Pick<Classroom, "title" | "notes">;
  segments: ClassroomData["segments"];
  analyses: ClassroomData["analyses"];
  nextCursor?: number | null;
};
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
  readFullFn?: (id: string, reqSignal?: AbortSignal) => Promise<ClassroomData>;
}): Promise<{
  changed: boolean;
  segmentsReloaded: boolean;
  classroom: Classroom;
  segments: Segment[];
  analyses: Analysis[];
}> {
  const path = buildClassroomPollPath(classroom.id, {
    revision: classroom.revision,
    segmentsRevision: classroom.segments_revision ?? 0,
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
    const full = await readFullFn(classroom.id, signal);
    return {
      changed: true,
      segmentsReloaded: true,
      classroom: full.classroom,
      segments: full.segments,
      analyses: full.analyses,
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
export type ClassroomExportOptions = {
  partial?: boolean;
  stale?: boolean;
};
export function buildClassroomExport(
  data: ClassroomExportData,
  options: ClassroomExportOptions = {},
) {
  const partial = options.partial ?? data.nextCursor != null;
  const stale = options.stale ?? false;
  const notices: string[] = [];
  if (partial) {
    notices.push(
      `> 注意：课堂转写尚未完整读取，以下仅包含已加载的前 ${data.segments.length} 段原文。`,
    );
  }
  if (stale) {
    notices.push(
      "> 注意：导出前同步最新课堂数据失败，以下内容为当前本地快照，可能不是最新版本。",
    );
  }
  const notice = notices.length ? `${notices.join("\n>\n")}\n\n` : "";
  const content =
    `# ${data.classroom.title}\n\n` +
    notice +
    displaySegments(data.segments)
      .map((s) => `[${formatTime(s.offset_ms)}] ${s.english}\n\n${s.chinese}`)
      .join("\n\n") +
    `\n\n## 我的笔记\n\n${data.classroom.notes}\n\n` +
    data.analyses.map((a) => `## ${a.title}\n\n${a.content}`).join("\n\n");
  const safeTitle = data.classroom.title.replace(/[<>:"/\\|?*]/g, "-");
  const suffix = `${partial ? "-部分" : ""}${stale ? "-本地快照" : ""}`;
  const filename = `${safeTitle}${suffix}.md`;
  return { filename, content, partial, stale };
}
export function formatClassroomMarkdown(
  data: ClassroomExportData,
  options?: ClassroomExportOptions,
): string {
  return buildClassroomExport(data, options).content;
}
export function downloadClassroom(
  data: ClassroomExportData,
  options?: ClassroomExportOptions,
) {
  const { filename, content } = buildClassroomExport(data, options);
  const url = URL.createObjectURL(
    new Blob([content], { type: "text/markdown;charset=utf-8" }),
  );
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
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
