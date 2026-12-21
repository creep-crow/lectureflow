import { z } from "zod";

export const DEEPSEEK_URL = "https://api.deepseek.com";
export const OPENAI_URL = "https://api.openai.com/v1";
export const DEFAULT_TRANSLATION_ALLOWED_HOSTS = [
  "api.deepseek.com",
  "api.openai.com",
] as const;
export type TranslationProtocol = "deepseek" | "openai";

const ALLOWED_HOST_PATTERN =
  /^(\*\.)?[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/;

/** Parses a comma- or whitespace-separated TRANSLATION_ALLOWED_HOSTS setting. */
export function parseTranslationAllowedHosts(raw?: string | null): string[] {
  if (!raw) return [];
  const entries: string[] = [];
  for (const token of raw.split(/[\s,]+/)) {
    const normalized = token.trim().toLowerCase().replace(/\.$/, "");
    if (!normalized) continue;
    if (normalized === "*" || ALLOWED_HOST_PATTERN.test(normalized))
      entries.push(normalized);
  }
  return [...new Set(entries)];
}

/** Checks whether a hostname matches a configured host allowlist. */
export function isTranslationHostAllowed(
  hostname: string,
  allowedHosts: readonly string[],
  options?: { allowWildcardAll?: boolean },
): boolean {
  const host = hostname.trim().toLowerCase().replace(/\.$/, "");
  if (!host || !allowedHosts.length) return false;
  for (const entry of allowedHosts) {
    const pattern = entry.trim().toLowerCase().replace(/\.$/, "");
    if (!pattern) continue;
    if (pattern === "*") {
      if (options?.allowWildcardAll) return true;
      continue;
    }
    if (pattern.startsWith("*.")) {
      const suffix = pattern.slice(1);
      if (host.endsWith(suffix) && host.length > suffix.length) return true;
      continue;
    }
    if (host === pattern) return true;
  }
  return false;
}

function parseIpv4(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part) || (part.length > 1 && part.startsWith("0")))
      return null;
    const octet = Number(part);
    if (octet < 0 || octet > 255) return null;
    value = ((value << 8) | octet) >>> 0;
  }
  return value;
}

function inIpv4Cidr(value: number, base: number, prefix: number): boolean {
  const mask = prefix === 0 ? 0 : (~0 << (32 - prefix)) >>> 0;
  return (value & mask) === (base & mask);
}

const NON_PUBLIC_IPV4_CIDRS: ReadonlyArray<readonly [number, number]> = [
  [0x00000000, 8], // 0.0.0.0/8 unspecified
  [0x0a000000, 8], // 10.0.0.0/8 RFC1918 private
  [0x64400000, 10], // 100.64.0.0/10 CGNAT
  [0x7f000000, 8], // 127.0.0.0/8 loopback
  [0xa9fe0000, 16], // 169.254.0.0/16 link-local
  [0xac100000, 12], // 172.16.0.0/12 RFC1918 private
  [0xc0000000, 24], // 192.0.0.0/24 IETF protocol assignments
  [0xc0000200, 24], // 192.0.2.0/24 TEST-NET-1
  [0xc0a80000, 16], // 192.168.0.0/16 RFC1918 private
  [0xc6120000, 15], // 198.18.0.0/15 benchmarking
  [0xc6336400, 24], // 198.51.100.0/24 TEST-NET-2
  [0xcb007100, 24], // 203.0.113.0/24 TEST-NET-3
  [0xe0000000, 4], // 224.0.0.0/4 multicast
  [0xf0000000, 4], // 240.0.0.0/4 reserved & broadcast
];

function isPublicIpv4Number(value: number): boolean {
  for (const [base, prefix] of NON_PUBLIC_IPV4_CIDRS) {
    if (inIpv4Cidr(value, base, prefix)) return false;
  }
  return true;
}

function parseIpv6Groups(raw: string): number[] | null {
  let ip = raw.trim();
  if (ip.startsWith("[") && ip.endsWith("]")) ip = ip.slice(1, -1);
  if (!ip || ip.includes("%")) return null;

  const doubleColonParts = ip.split("::");
  if (doubleColonParts.length > 2) return null;

  const parseSide = (side: string, allowIpv4Tail: boolean): number[] | null => {
    if (!side) return [];
    const tokens = side.split(":");
    const groups: number[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i];
      if (allowIpv4Tail && i === tokens.length - 1 && token.includes(".")) {
        const ipv4 = parseIpv4(token);
        if (ipv4 === null) return null;
        groups.push((ipv4 >>> 16) & 0xffff, ipv4 & 0xffff);
      } else {
        if (!/^[0-9a-fA-F]{1,4}$/.test(token)) return null;
        groups.push(parseInt(token, 16));
      }
    }
    return groups;
  };

  if (doubleColonParts.length === 1) {
    const groups = parseSide(doubleColonParts[0], true);
    return groups && groups.length === 8 ? groups : null;
  }

  const left = parseSide(doubleColonParts[0], false);
  const right = parseSide(doubleColonParts[1], true);
  if (!left || !right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function isPublicIpv6(ip: string): boolean {
  const g = parseIpv6Groups(ip);
  if (!g) return false;

  // ::/96 (covers :: unspecified, ::1 loopback, and deprecated IPv4-compatible)
  if (
    g[0] === 0 &&
    g[1] === 0 &&
    g[2] === 0 &&
    g[3] === 0 &&
    g[4] === 0 &&
    g[5] === 0
  )
    return false;

  // ::ffff:0:0/96 IPv4-mapped IPv6
  if (
    g[0] === 0 &&
    g[1] === 0 &&
    g[2] === 0 &&
    g[3] === 0 &&
    g[4] === 0 &&
    g[5] === 0xffff
  )
    return false;

  // ::ffff:0:0:0/96 IPv4-translated
  if (
    g[0] === 0 &&
    g[1] === 0 &&
    g[2] === 0 &&
    g[3] === 0 &&
    g[4] === 0xffff &&
    g[5] === 0
  )
    return false;

  // fc00::/7 Unique Local Addresses (ULA)
  if ((g[0] & 0xfe00) === 0xfc00) return false;
  // fe80::/10 Link-Local
  if ((g[0] & 0xffc0) === 0xfe80) return false;
  // fec0::/10 Deprecated Site-Local
  if ((g[0] & 0xffc0) === 0xfec0) return false;
  // ff00::/8 Multicast
  if ((g[0] & 0xff00) === 0xff00) return false;
  // 100::/64 Discard-Only
  if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return false;
  // 2001:db8::/32 Documentation
  if (g[0] === 0x2001 && g[1] === 0x0db8) return false;
  // 2001::/32 Teredo
  if (g[0] === 0x2001 && g[1] === 0x0000) return false;
  // 2002::/16 6to4 (reject if embedded IPv4 is non-public)
  if (g[0] === 0x2002) {
    const embedded = ((g[1] << 16) | g[2]) >>> 0;
    if (!isPublicIpv4Number(embedded)) return false;
  }
  // 64:ff9b::/96 NAT64 well-known prefix & 64:ff9b:1::/48 local-use NAT64
  if (g[0] === 0x0064 && g[1] === 0xff9b) {
    if (g[2] === 0x0001) return false;
    if (g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
      const embedded = ((g[6] << 16) | g[7]) >>> 0;
      if (!isPublicIpv4Number(embedded)) return false;
    }
  }
  return true;
}

/** Returns true only for syntactically valid, globally routable public IPv4/IPv6 addresses. */
export function isPublicIpAddress(ip: string): boolean {
  const trimmed = ip.trim();
  if (!trimmed) return false;
  if (trimmed.includes(":")) return isPublicIpv6(trimmed);
  const ipv4 = parseIpv4(trimmed);
  return ipv4 !== null && isPublicIpv4Number(ipv4);
}
export const translationFields = {
  protocol: z.enum(["deepseek", "openai"]).default("deepseek"),
  baseUrl: z.string().trim().max(500).default(DEEPSEEK_URL),
  stream: z.boolean().default(false),
  thinking: z.boolean().default(false),
  thinkingControl: z.boolean().default(false),
};
export const modelId = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .regex(/^[a-zA-Z0-9_.:/@+-]+$/);

/** Only OpenAI-compatible mode preserves explicit endpoint paths. */
export function normalizeTranslationUrl(
  value: string,
  protocol: TranslationProtocol = "deepseek",
) {
  const url = new URL(value);
  const host = url.hostname.toLowerCase();
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (url.port && url.port !== "443") ||
    !host.includes(".") ||
    host.endsWith(".") ||
    /^[\d.]+$/.test(host) ||
    host.includes(":") ||
    /(^|\.)(localhost|local|internal|lan|home|test|invalid)$/.test(host) ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal")
  )
    throw new Error("请填写公开的 HTTPS 接口网址，不含查询参数或账号密码。");
  if (
    protocol === "openai" &&
    /\/(chat\/completions|models)\/?$/.test(url.pathname)
  )
    return url.toString();
  if (protocol === "deepseek")
    url.pathname = url.pathname.replace(/\/(chat\/completions|models)\/?$/, "");
  url.pathname = url.pathname.replace(/\/+$/, "");
  return url.toString().replace(/\/$/, "");
}
export type TranslationEndpoint = "/chat/completions" | "/models";
/** An explicit chat URL is used directly; model discovery uses its sibling route. */
export function translationEndpoint(
  value: string,
  endpoint: TranslationEndpoint,
  protocol: TranslationProtocol,
) {
  const normalized = normalizeTranslationUrl(value, protocol);
  if (protocol === "deepseek") return normalized + endpoint;
  const url = new URL(normalized);
  const match = url.pathname.match(/\/(chat\/completions|models)\/?$/);
  if (match) {
    if (match[1] === endpoint.slice(1)) return normalized;
    url.pathname = url.pathname.slice(0, match.index) + endpoint;
    return url.toString();
  }
  return normalized + endpoint;
}
export function usesDefaultTranslationKey(
  protocol: TranslationProtocol,
  baseUrl: string,
) {
  return (
    protocol === "deepseek" &&
    [DEEPSEEK_URL, DEEPSEEK_URL + "/v1"].includes(
      normalizeTranslationUrl(baseUrl, protocol),
    )
  );
}
export type TranslationStage = "draft" | "refine";
/** Ephemeral drafts never enable model reasoning; refinement honors the user's thinking setting. */
export function translationStageOptions(
  stage: TranslationStage,
  thinking = false,
  thinkingControl = false,
) {
  return {
    thinking: stage === "refine" ? thinking : false,
    thinkingControl,
  };
}
export function completionOptions(
  protocol: TranslationProtocol,
  baseUrl: string,
  json = false,
  stream = false,
  thinking = false,
  thinkingControl = false,
) {
  return {
    stream,
    ...(json ? { response_format: { type: "json_object" } } : {}),
    ...(protocol === "deepseek"
      ? {
          thinking: { type: thinking ? "enabled" : "disabled" },
          ...(thinking ? {} : { temperature: 0.1 }),
          max_tokens: 8192,
        }
      : new URL(baseUrl).hostname === "api.openai.com"
        ? { max_completion_tokens: 8192 }
        : { max_tokens: 8192 }),
    ...(protocol === "openai" && (thinking || thinkingControl)
      ? { reasoning_effort: thinking ? "medium" : "none" }
      : {}),
  };
}
