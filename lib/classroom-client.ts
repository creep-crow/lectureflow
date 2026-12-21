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
  retryAfter?: string;
  upstreamCategory?: UpstreamErrorCategory;
  upstreamStatus?: number;
};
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
  public retryAfter?: string;
  public upstreamCategory?: UpstreamErrorCategory;
  public upstreamStatus?: number;
  constructor(
    public status: number,
    message: string,
    retryAfterOrMeta?: string | ApiErrorMeta,
  ) {
    super(message);
    if (typeof retryAfterOrMeta === "string") {
      this.retryAfter = retryAfterOrMeta;
    } else if (retryAfterOrMeta) {
      this.retryAfter = retryAfterOrMeta.retryAfter;
      this.upstreamCategory = retryAfterOrMeta.upstreamCategory;
      this.upstreamStatus = retryAfterOrMeta.upstreamStatus;
    }
  }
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

export async function api<T>(
  path: string,
  options: RequestInit = {},
): Promise<T> {
  const performFetch = async (): Promise<Response> => {
    try {
      return await fetch(path, {
        ...options,
        credentials: options.credentials ?? "same-origin",
        headers: { "Content-Type": "application/json", ...options.headers },
        signal: options.signal || AbortSignal.timeout(55000),
      });
    } catch (e) {
      throw new ApiError(
        0,
        (e as Error)?.name === "TimeoutError"
          ? "请求超时，请检查网络后重试。"
          : "网络连接失败，请检查网络后重试。",
      );
    }
  };
  let response = await performFetch();
  if (
    response.status === 401 &&
    isSameOriginPath(path) &&
    isLocalOrigin() &&
    (await refreshLocalSession())
  ) {
    response = await performFetch();
  }
  let data:
    | (T & {
        error?: string;
        upstreamCategory?: unknown;
        upstreamStatus?: unknown;
      })
    | undefined;
  try {
    data = await response.json();
  } catch {
    /* Gateways may return non-JSON. */
  }
  if (!response.ok)
    throw new ApiError(
      response.status,
      data?.error || `请求失败（${response.status}），请重试。`,
      {
        retryAfter: response.headers.get("retry-after") || undefined,
        upstreamCategory: parseUpstreamCategory(data?.upstreamCategory),
        upstreamStatus: parseUpstreamStatus(data?.upstreamStatus),
      },
    );
  if (data === undefined)
    throw new ApiError(response.status, "服务返回了无法解析的数据，请重试。");
  return data;
}
export async function readFullClassroom(
  id: string,
  signal?: AbortSignal,
): Promise<ClassroomData> {
  let classroom: ClassroomData["classroom"] | undefined,
    analyses: ClassroomData["analyses"] | undefined,
    cursor: number | null = 0;
  const segments: ClassroomData["segments"] = [];
  do {
    const page: ClassroomPage = await api(
      `/api/classrooms/${encodeURIComponent(id)}?cursor=${cursor}${cursor > 0 ? "&meta=0" : ""}`,
      { signal },
    );
    if (classroom === undefined) {
      if (!page.classroom || !page.analyses)
        throw new ApiError(500, "服务返回了不完整的课堂数据，请重试。");
      classroom = page.classroom;
      analyses = page.analyses;
    }
    segments.push(...page.segments);
    cursor = page.nextCursor;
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
};
export function computeResumeBase(
  segments: readonly Pick<Segment, "offset_ms">[],
  elapsedMs: number,
  fresh: boolean,
): number {
  const last = segments.at(-1)?.offset_ms;
  return fresh || last === undefined ? 0 : Math.max(last + 1000, elapsedMs);
}
export function mergePendingSegments(
  serverSegments: Segment[],
  localSegments: Segment[],
  pendingIds?: ReadonlySet<string>,
): Segment[] {
  if (!pendingIds?.size) return serverSegments;
  const localById = new Map<string, Segment>();
  for (const s of localSegments) {
    if (pendingIds.has(s.id)) localById.set(s.id, s);
  }
  if (!localById.size) return serverSegments;
  const seen = new Set<string>();
  const merged = serverSegments.map((s) => {
    const local = localById.get(s.id);
    if (!local) return s;
    seen.add(s.id);
    return local;
  });
  for (const s of localSegments) {
    if (pendingIds.has(s.id) && !seen.has(s.id)) {
      seen.add(s.id);
      merged.push(s);
    }
  }
  return merged;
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
export function formatClassroomMarkdown(data: ClassroomExportData): string {
  return (
    `# ${data.classroom.title}\n\n` +
    displaySegments(data.segments)
      .map((s) => `[${formatTime(s.offset_ms)}] ${s.english}\n\n${s.chinese}`)
      .join("\n\n") +
    `\n\n## 我的笔记\n\n${data.classroom.notes}\n\n` +
    data.analyses.map((a) => `## ${a.title}\n\n${a.content}`).join("\n\n")
  );
}
export function downloadClassroom(data: ClassroomExportData) {
  const text = formatClassroomMarkdown(data);
  const url = URL.createObjectURL(
    new Blob([text], { type: "text/markdown;charset=utf-8" }),
  );
  const a = document.createElement("a");
  a.href = url;
  a.download = data.classroom.title.replace(/[<>:"/\\|?*]/g, "-") + ".md";
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
