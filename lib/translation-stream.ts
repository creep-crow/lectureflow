export type TranslationProgress = {
  type: "progress";
  characters: number;
  thinking: boolean;
  delta?: string;
  stage?: "single" | "chunk" | "synthesize";
  chunkIndex?: number;
  chunkTotal?: number;
};

export type StreamErrorEvent = {
  type: "error";
  status?: unknown;
  error?: unknown;
  code?: unknown;
  retryAfter?: unknown;
  upstreamCategory?: unknown;
  upstreamStatus?: unknown;
};

export type ReadJsonResultStreamOptions = {
  signal?: AbortSignal;
  onProgress?: (event: TranslationProgress) => void;
  onError: (event: StreamErrorEvent) => never;
};

/** Parse SSE incrementally, including UTF-8 and CRLF split across network packets. */
export async function readEventStream(
  response: Response,
  receive: (data: string) => void,
  signal?: AbortSignal,
) {
  if (!response.body) throw new Error("流式接口未返回内容。");
  const throwIfAborted = () => {
    if (signal?.aborted) {
      throw signal.reason ?? new Error("请求已取消。");
    }
  };
  throwIfAborted();
  const reader = response.body.getReader(),
    decoder = new TextDecoder();
  let buffer = "",
    lines: string[] = [];
  const onAbort = () => {
    void reader.cancel(signal?.reason).catch(() => {});
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  const dispatch = () => {
    throwIfAborted();
    if (lines.length) receive(lines.join("\n"));
    lines = [];
  };
  const consume = (line: string) => {
    line = line.replace(/\r$/, "");
    if (!line) dispatch();
    else if (line.startsWith("data:"))
      lines.push(line.slice(5).replace(/^ /, ""));
    if (lines.reduce((n, line) => n + line.length, 0) > 1000000)
      throw new Error("流式事件过大。");
  };
  try {
    while (true) {
      throwIfAborted();
      const chunk = await reader.read();
      throwIfAborted();
      buffer += decoder.decode(chunk.value, { stream: !chunk.done });
      let end: number;
      while ((end = buffer.indexOf("\n")) >= 0) {
        throwIfAborted();
        consume(buffer.slice(0, end));
        buffer = buffer.slice(end + 1);
      }
      throwIfAborted();
      if (buffer.length > 1000000) throw new Error("流式事件过大。");
      if (chunk.done) {
        if (buffer) consume(buffer);
        dispatch();
        break;
      }
    }
  } finally {
    signal?.removeEventListener("abort", onAbort);
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export async function readJsonResultStream<T>(
  response: Response,
  options: ReadJsonResultStreamOptions,
): Promise<T | undefined> {
  let result: T | undefined;
  await readEventStream(
    response,
    (raw) => {
      const event = JSON.parse(raw) as Record<string, unknown> | null;
      if (!event || typeof event !== "object") return;
      if (event.type === "error") {
        options.onError(event as StreamErrorEvent);
      }
      if (event.type === "result") {
        result = event.data as T;
      }
      if (
        event.type === "progress" &&
        typeof event.characters === "number" &&
        Number.isFinite(event.characters) &&
        event.characters >= 0
      ) {
        const stage =
          event.stage === "single" ||
          event.stage === "chunk" ||
          event.stage === "synthesize"
            ? event.stage
            : undefined;
        options.onProgress?.({
          type: "progress",
          characters: event.characters,
          thinking: Boolean(event.thinking),
          ...(typeof event.delta === "string" && event.delta.length > 0
            ? { delta: event.delta }
            : {}),
          ...(stage ? { stage } : {}),
          ...(typeof event.chunkIndex === "number" &&
          Number.isFinite(event.chunkIndex)
            ? { chunkIndex: event.chunkIndex }
            : {}),
          ...(typeof event.chunkTotal === "number" &&
          Number.isFinite(event.chunkTotal)
            ? { chunkTotal: event.chunkTotal }
            : {}),
        });
      }
    },
    options.signal,
  );
  return result;
}
export type ReadCompletionStreamOptions = {
  includeDelta?: boolean;
};

export async function readCompletionStream(
  response: Response,
  progress?: (event: TranslationProgress) => void,
  signal?: AbortSignal,
  options?: ReadCompletionStreamOptions,
) {
  const includeDelta = options?.includeDelta === true;
  let content = "",
    finish: string | null = null,
    usage: Record<string, unknown> | undefined,
    done = false;
  await readEventStream(
    response,
    (raw) => {
      if (raw === "[DONE]") {
        done = true;
        return;
      }
      if (done) return;
      const event = JSON.parse(raw);
      if (event.error) throw new Error("翻译接口返回了流式错误。");
      if (
        event.usage &&
        typeof event.usage === "object" &&
        !Array.isArray(event.usage)
      ) {
        usage = event.usage as Record<string, unknown>;
      }
      const choice =
        event.choices?.find((item: { index?: number }) => item.index === 0) ||
        event.choices?.[0];
      if (!choice) return;
      if (
        typeof choice.delta?.reasoning_content === "string" &&
        choice.delta.reasoning_content
      )
        progress?.({ type: "progress", characters: 0, thinking: true });
      if (typeof choice.delta?.content === "string") {
        content += choice.delta.content;
        if (content.length > 256000) throw new Error("流式翻译内容过大。");
        progress?.({
          type: "progress",
          characters: choice.delta.content.length,
          thinking: false,
          ...(includeDelta && choice.delta.content.length > 0
            ? { delta: choice.delta.content }
            : {}),
        });
      }
      if (typeof choice.finish_reason === "string") finish = choice.finish_reason;
    },
    signal,
  );
  if (!finish || !content.trim())
    throw new Error("流式翻译提前结束或没有完整内容。");
  return {
    choices: [{ message: { content }, finish_reason: finish }],
    ...(usage ? { usage } : {}),
  };
}
