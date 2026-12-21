import { envVar, HttpError, secret, upstream } from "./server";
import { z } from "zod";
import {
  readCompletionStream,
  type TranslationProgress,
} from "./translation-stream";
import {
  DEFAULT_TRANSLATION_ALLOWED_HOSTS,
  isPublicIpAddress,
  isTranslationHostAllowed,
  normalizeTranslationUrl,
  parseTranslationAllowedHosts,
  translationEndpoint,
  type TranslationEndpoint,
  usesDefaultTranslationKey,
  type TranslationProtocol,
} from "./translation-config";

export interface ResolvedAddress {
  address: string;
  family: 4 | 6;
}
export type DnsLookupFn = (hostname: string) => Promise<ResolvedAddress[]>;
export interface TranslationTransportOptions {
  allowedHosts?: string | readonly string[] | null;
  dnsLookup?: DnsLookupFn;
  workersRuntime?: boolean;
}

const nativeFetch = globalThis.fetch;

function isCloudflareWorkersRuntime(): boolean {
  return (
    typeof navigator !== "undefined" &&
    navigator.userAgent === "Cloudflare-Workers"
  );
}

async function nodeDnsLookup(hostname: string): Promise<ResolvedAddress[]> {
  const dns = await import("node:dns/promises");
  const results = await dns.lookup(hostname, { all: true, verbatim: true });
  return results.map((entry) => ({
    address: entry.address,
    family: entry.family === 6 ? 6 : 4,
  }));
}

function resolveConfiguredAllowlist(
  override?: string | readonly string[] | null,
): readonly string[] | null {
  if (override !== undefined) {
    if (override === null) return null;
    if (typeof override === "string") {
      return override.trim() ? parseTranslationAllowedHosts(override) : null;
    }
    return override;
  }
  const raw = envVar("TRANSLATION_ALLOWED_HOSTS");
  if (!raw || !raw.trim()) return null;
  return parseTranslationAllowedHosts(raw);
}

async function validateTranslationDestination(
  hostname: string,
  transport?: TranslationTransportOptions,
): Promise<ResolvedAddress | null> {
  const isWorkers = transport?.workersRuntime ?? isCloudflareWorkersRuntime();
  const configuredAllowlist = resolveConfiguredAllowlist(
    transport?.allowedHosts,
  );
  if (configuredAllowlist !== null) {
    if (
      !isTranslationHostAllowed(hostname, configuredAllowlist, {
        allowWildcardAll: !isWorkers,
      })
    )
      throw new HttpError(
        400,
        "该翻译接口域名不在允许列表中，请使用官方接口或联系管理员配置 TRANSLATION_ALLOWED_HOSTS。",
      );
  } else if (isWorkers) {
    // Cloudflare Workers cannot perform socket-level DNS pinning; default to known public providers.
    if (!isTranslationHostAllowed(hostname, DEFAULT_TRANSLATION_ALLOWED_HOSTS))
      throw new HttpError(
        400,
        "当前运行环境仅允许访问官方翻译接口，如需自定义域名请配置 TRANSLATION_ALLOWED_HOSTS。",
      );
  }
  if (isWorkers) return null;

  const lookup = transport?.dnsLookup ?? nodeDnsLookup;
  let addresses: ResolvedAddress[];
  try {
    addresses = await lookup(hostname);
  } catch {
    throw new HttpError(400, "无法解析翻译接口域名，请检查网址后重试。");
  }
  if (!Array.isArray(addresses) || addresses.length === 0)
    throw new HttpError(400, "无法解析翻译接口域名，请检查网址后重试。");
  for (const entry of addresses) {
    if (!entry?.address || !isPublicIpAddress(entry.address))
      throw new HttpError(
        400,
        "翻译接口域名解析到了非公开网络地址，已拒绝连接。",
      );
  }
  return addresses[0];
}

export async function pinnedHttpsFetch(
  targetUrl: URL,
  pinned: ResolvedAddress,
  init: {
    method: "GET" | "POST";
    headers: Record<string, string>;
    body?: string;
    signal: AbortSignal;
  },
): Promise<Response> {
  const [{ request: httpsRequest }, { Readable }] = await Promise.all([
    import("node:https"),
    import("node:stream"),
  ]);
  return await new Promise<Response>((resolve, reject) => {
    if (init.signal.aborted) {
      reject(
        init.signal.reason instanceof Error
          ? init.signal.reason
          : new Error("Aborted"),
      );
      return;
    }
    const headers: Record<string, string> = {
      ...init.headers,
      Host: targetUrl.host,
      ...(init.body !== undefined
        ? { "Content-Length": String(Buffer.byteLength(init.body)) }
        : {}),
    };
    let settled = false;
    const req = httpsRequest(
      {
        protocol: "https:",
        hostname: targetUrl.hostname,
        port: targetUrl.port ? Number(targetUrl.port) : 443,
        path: targetUrl.pathname + targetUrl.search,
        method: init.method,
        headers,
        servername: targetUrl.hostname,
        agent: false,
        lookup: (
          _host: string,
          options: unknown,
          callback: (
            err: NodeJS.ErrnoException | null,
            address: string | Array<{ address: string; family: number }>,
            family?: number,
          ) => void,
        ) => {
          if (
            typeof options === "object" &&
            options !== null &&
            "all" in options &&
            (options as { all?: boolean }).all
          ) {
            callback(null, [{ address: pinned.address, family: pinned.family }]);
            return;
          }
          callback(null, pinned.address, pinned.family);
        },
      },
      (res) => {
        const status = res.statusCode ?? 502;
        const responseHeaders = new Headers();
        for (const [key, value] of Object.entries(res.headers)) {
          if (Array.isArray(value)) {
            for (const item of value) responseHeaders.append(key, item);
          } else if (value !== undefined) {
            responseHeaders.set(key, value);
          }
        }
        res.once("close", cleanup);
        res.once("end", cleanup);
        settled = true;
        const hasNullBody =
          status === 204 ||
          status === 205 ||
          status === 304 ||
          (status >= 300 && status < 400);
        if (hasNullBody) {
          res.resume();
          resolve(
            new Response(null, {
              status,
              statusText: res.statusMessage ?? "",
              headers: responseHeaders,
            }),
          );
          return;
        }
        const bodyStream = Readable.toWeb(res) as ReadableStream<Uint8Array>;
        resolve(
          new Response(bodyStream, {
            status,
            statusText: res.statusMessage ?? "",
            headers: responseHeaders,
          }),
        );
      },
    );
    const onAbort = () => {
      const err =
        init.signal.reason instanceof Error
          ? init.signal.reason
          : new Error("Aborted");
      req.destroy(err);
      if (!settled) {
        settled = true;
        cleanup();
        reject(err);
      }
    };
    const cleanup = () => {
      init.signal.removeEventListener("abort", onAbort);
    };
    init.signal.addEventListener("abort", onAbort, { once: true });
    req.once("error", (err) => {
      if (!settled) {
        settled = true;
        cleanup();
        reject(err);
      }
    });
    if (init.body !== undefined) req.write(init.body);
    req.end();
  });
}

export function translationConnection(
  req: Request,
  input: { protocol: TranslationProtocol; baseUrl: string },
) {
  let baseUrl: string;
  try {
    baseUrl = normalizeTranslationUrl(input.baseUrl, input.protocol);
  } catch {
    throw new HttpError(
      400,
      "请填写公开的 HTTPS 接口网址，不含查询参数或账号密码。",
    );
  }
  const supplied = req.headers.get("x-translation-key")?.trim();
  // A custom destination must never receive the server's stored DeepSeek credential.
  const key =
    supplied ||
    (usesDefaultTranslationKey(input.protocol, baseUrl)
      ? secret(req, "DEEPSEEK_API_KEY")
      : "");
  if (!key || key.length > 512 || /[\r\n]/.test(key))
    throw new HttpError(400, "请为所选翻译接口填写有效 API Key。");
  return {
    protocol: input.protocol,
    baseUrl,
    key,
    label: input.protocol === "deepseek" ? "DeepSeek" : "翻译接口",
  };
}
export async function translationFetch(
  connection: ReturnType<typeof translationConnection>,
  path: TranslationEndpoint,
  payload?: unknown,
  progress?: (event: TranslationProgress) => void,
  signal?: AbortSignal,
  transport?: TranslationTransportOptions,
) {
  const options = payload as
    | {
        stream?: boolean;
        thinking?: { type?: string };
        reasoning_effort?: string;
      }
    | undefined;
  const timeout = !payload
    ? 20000
    : options?.stream ||
        options?.thinking?.type === "enabled" ||
        (options?.reasoning_effort && options.reasoning_effort !== "none")
      ? 180000
      : 45000;
  const endpointUrl = translationEndpoint(
    connection.baseUrl,
    path,
    connection.protocol,
  );
  const targetUrl = new URL(endpointUrl);
  const pinned = await validateTranslationDestination(
    targetUrl.hostname,
    transport,
  );
  const method = payload ? "POST" : "GET";
  const headers = {
    Authorization: "Bearer " + connection.key,
    "Content-Type": "application/json",
  };
  const body = payload ? JSON.stringify(payload) : undefined;
  const combinedSignal = signal
    ? AbortSignal.any([signal, AbortSignal.timeout(timeout)])
    : AbortSignal.timeout(timeout);
  let response: Response;
  try {
    if (pinned && globalThis.fetch === nativeFetch) {
      response = await pinnedHttpsFetch(targetUrl, pinned, {
        method,
        headers,
        body,
        signal: combinedSignal,
      });
    } else {
      response = await fetch(endpointUrl, {
        method,
        headers,
        ...(body !== undefined ? { body } : {}),
        redirect: "manual",
        signal: combinedSignal,
      });
    }
  } catch {
    throw new HttpError(502, "无法连接翻译接口，请检查网址和网络后重试。");
  }
  if (response.status >= 300 && response.status < 400)
    throw new HttpError(502, "接口返回了重定向，请填写最终接口网址后重试。");
  await upstream(response, connection.label);
  try {
    if ((payload as { stream?: boolean })?.stream) {
      if (!response.headers.get("content-type")?.includes("text/event-stream"))
        throw new Error("Expected SSE");
      return await readCompletionStream(response, progress);
    }
    return await response.json();
  } catch {
    throw new HttpError(
      502,
      "翻译接口未返回完整有效内容，请检查流式开关、模型和网址。",
    );
  }
}
export interface CompletionUsage {
  promptTokens: number | null;
  completionTokens: number | null;
  totalTokens: number | null;
  reasoningTokens: number | null;
  audioTokens: null;
}

function toUsageInt(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0)
    return null;
  return Math.round(value);
}

export function completionUsage(data: unknown): CompletionUsage {
  const root =
    data && typeof data === "object" && !Array.isArray(data)
      ? (data as Record<string, unknown>)
      : null;
  const raw =
    root?.usage &&
    typeof root.usage === "object" &&
    !Array.isArray(root.usage)
      ? (root.usage as Record<string, unknown>)
      : null;
  if (!raw) {
    return {
      promptTokens: null,
      completionTokens: null,
      totalTokens: null,
      reasoningTokens: null,
      audioTokens: null,
    };
  }
  const details =
    raw.completion_tokens_details &&
    typeof raw.completion_tokens_details === "object" &&
    !Array.isArray(raw.completion_tokens_details)
      ? (raw.completion_tokens_details as Record<string, unknown>)
      : null;
  return {
    promptTokens: toUsageInt(raw.prompt_tokens),
    completionTokens: toUsageInt(raw.completion_tokens),
    totalTokens: toUsageInt(raw.total_tokens),
    reasoningTokens:
      toUsageInt(details?.reasoning_tokens) ?? toUsageInt(raw.reasoning_tokens),
    audioTokens: null,
  };
}

export function completionResult(data: unknown): {
  text: string;
  usage: CompletionUsage;
} {
  const result = z
    .object({
      choices: z
        .array(
          z.object({
            message: z.object({ content: z.string().nullable() }),
            finish_reason: z.string().nullish(),
          }),
        )
        .min(1),
    })
    .safeParse(data);
  if (
    !result.success ||
    !result.data.choices[0].message.content?.trim() ||
    result.data.choices[0].finish_reason === "length"
  )
    throw new HttpError(
      502,
      "翻译接口返回的内容为空或不完整，请检查模型后重试。",
    );
  return {
    text: result.data.choices[0].message.content!,
    usage: completionUsage(data),
  };
}

export function completionText(data: unknown) {
  return completionResult(data).text;
}

/** Parses a JSON object from model output, stripping optional leading/trailing markdown code fences. */
export function parseJsonObject(content: string): Record<string, unknown> {
  let trimmed = content.replace(/^\uFEFF/, "").trim();
  const fenced = trimmed.match(
    /^```(?:[a-zA-Z0-9_-]+)?(?:\s*\r?\n|\s*)([\s\S]*?)\s*```$/,
  );
  if (fenced) {
    trimmed = fenced[1].trim();
  }
  const parsed: unknown = JSON.parse(trimmed);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Expected a JSON object");
  }
  return parsed as Record<string, unknown>;
}

