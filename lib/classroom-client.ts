import {
  formatTime,
  type Classroom,
  type ClassroomData,
  type ClassroomPage,
} from "./classroom-types";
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
export async function api<T>(
  path: string,
  options: RequestInit = {},
): Promise<T> {
  let response: Response;
  try {
    response = await fetch(path, {
      ...options,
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
export function downloadClassroom(data: ClassroomExportData) {
  const text =
    `# ${data.classroom.title}\n\n` +
    displaySegments(data.segments)
      .map((s) => `[${formatTime(s.offset_ms)}] ${s.english}\n\n${s.chinese}`)
      .join("\n\n") +
    `\n\n## 我的笔记\n\n${data.classroom.notes}\n\n` +
    data.analyses.map((a) => `## ${a.title}\n\n${a.content}`).join("\n\n");
  const url = URL.createObjectURL(
    new Blob([text], { type: "text/markdown;charset=utf-8" }),
  );
  const a = document.createElement("a");
  a.href = url;
  a.download = data.classroom.title.replace(/[<>:"/\\|?*]/g, "-") + ".md";
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
