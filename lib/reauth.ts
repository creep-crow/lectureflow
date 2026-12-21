export type ReauthResult =
  | { ok: true; method: "silent" | "popup" }
  | { ok: false; message: string };

export function isAuthErrorMessage(message: string): boolean {
  return message.includes("登录") || message.includes("打开本地课堂");
}

async function checkAuthenticated(
  fetchImpl: typeof fetch,
): Promise<boolean> {
  try {
    const response = await fetchImpl("/api/classrooms", {
      method: "GET",
      credentials: "same-origin",
      signal: AbortSignal.timeout(10000),
    });
    return response.ok;
  } catch {
    return false;
  }
}

/**
 * Refreshes authentication without navigating away from or reloading the active page,
 * preserving in-memory and IndexedDB state.
 */
export async function reauthenticateInline(
  returnTo = "/",
  options: {
    fetchImpl?: typeof fetch;
    openPopup?: typeof window.open;
    pollIntervalMs?: number;
    maxWaitMs?: number;
  } = {},
): Promise<ReauthResult> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const signinUrl =
    "/signin-with-chatgpt?return_to=" + encodeURIComponent(returnTo);

  // 1. Try silent same-origin re-auth (works directly for local server restarts).
  try {
    await fetchImpl(signinUrl, {
      method: "GET",
      credentials: "same-origin",
      redirect: "manual",
      signal: AbortSignal.timeout(10000),
    });
    if (await checkAuthenticated(fetchImpl)) {
      return { ok: true, method: "silent" };
    }
  } catch {
    // Fall through to popup flow if silent refresh fails.
  }

  // 2. Fallback to popup window so the active classroom tab is never reloaded.
  const openPopup =
    options.openPopup ??
    (typeof window !== "undefined" ? window.open.bind(window) : undefined);
  if (!openPopup) {
    return {
      ok: false,
      message: "会话已过期，无法在当前环境自动重新登录，请稍后重试。",
    };
  }

  const popup = openPopup(
    signinUrl,
    "lectureflow-reauth",
    "popup=yes,width=520,height=680",
  );
  if (!popup) {
    return {
      ok: false,
      message: "浏览器拦截了登录弹窗。请允许弹窗后重试，当前页面内容不会被清除。",
    };
  }

  const pollIntervalMs = options.pollIntervalMs ?? 800;
  const maxWaitMs = options.maxWaitMs ?? 120000;
  const deadline = Date.now() + maxWaitMs;

  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
    if (await checkAuthenticated(fetchImpl)) {
      try {
        popup.close();
      } catch {
        // Ignore cross-origin close errors.
      }
      return { ok: true, method: "popup" };
    }
    if (popup.closed) {
      if (await checkAuthenticated(fetchImpl)) {
        return { ok: true, method: "popup" };
      }
      return {
        ok: false,
        message: "登录窗口已关闭，尚未完成认证。当前页面内容仍已保留，可再次尝试。",
      };
    }
  }

  return {
    ok: false,
    message: "重新登录超时，请完成登录后点击重试。当前页面内容仍已保留。",
  };
}
