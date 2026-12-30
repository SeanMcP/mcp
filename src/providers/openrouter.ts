import type {
  CompletionRequest,
  CompletionResponse,
  Message,
  ModelInfo,
  Provider,
  StreamCallbacks,
  ToolCall,
  Usage,
} from "./types.ts";

export interface OpenAICompatibleOptions {
  name?: string;
  apiKey: string;
  baseUrl?: string;
  extraHeaders?: Record<string, string>;
  maxRetries?: number;
  retryBaseDelayMs?: number;
  fetchImpl?: typeof fetch;
  sleepImpl?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

const RETRYABLE_STATUSES = new Set([408, 429, 500, 502, 503, 504]);

export function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function parseRetryAfterMs(header: string | null): number | null {
  if (!header) return null;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const dateMs = Date.parse(header);
  if (!Number.isNaN(dateMs)) return Math.max(0, dateMs - Date.now());
  return null;
}

export async function fetchWithRetry(
  url: string,
  init: RequestInit,
  options: {
    maxRetries?: number;
    baseDelayMs?: number;
    fetchImpl?: typeof fetch;
    sleepImpl?: (ms: number, signal?: AbortSignal) => Promise<void>;
  } = {},
): Promise<Response> {
  const maxRetries = options.maxRetries ?? 3;
  const baseDelayMs = options.baseDelayMs ?? 500;
  const fetchFn = options.fetchImpl ?? fetch;
  const sleepFn = options.sleepImpl ?? defaultSleep;
  const signal = init.signal ?? undefined;

  let lastError: unknown;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const res = await fetchFn(url, init);
      if (res.ok || !RETRYABLE_STATUSES.has(res.status) || attempt === maxRetries) {
        return res;
      }
      const retryAfter = parseRetryAfterMs(res.headers.get("retry-after"));
      const delay =
        retryAfter !== null
          ? Math.min(retryAfter, 15_000)
          : Math.min(baseDelayMs * 2 ** attempt, 10_000);
      await res.body?.cancel().catch(() => {});
      await sleepFn(delay, signal);
    } catch (err) {
      lastError = err;
      if (signal?.aborted || (err as Error)?.name === "AbortError") {
        throw err;
      }
      if (attempt === maxRetries) throw err;
      const delay = Math.min(baseDelayMs * 2 ** attempt, 10_000);
      await sleepFn(delay, signal);
    }
  }

  throw lastError;
}

type OpenAIContentPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string } };

interface OpenAIMessage {
  role: string;
  content: string | OpenAIContentPart[] | null;
  tool_call_id?: string;
  name?: string;
  tool_calls?: Array<{
    id: string;
    type: "function";
    function: { name: string; arguments: string };
  }>;
}

function toOpenAIMessages(messages: Message[]): OpenAIMessage[] {
  return messages.map((msg) => {
    if (msg.role === "user" && msg.images && msg.images.length > 0) {
      const parts: OpenAIContentPart[] = [];
      if (msg.content.length > 0) {
        parts.push({ type: "text", text: msg.content });
      }
      for (const img of msg.images) {
        parts.push({
          type: "image_url",
          image_url: { url: `data:${img.mimeType};base64,${img.base64}` },
        });
      }
      return { role: "user", content: parts };
    }
    if (msg.role === "assistant") {
      const out: OpenAIMessage = {
        role: "assistant",
        content: msg.content || null,
      };
      if (msg.toolCalls && msg.toolCalls.length > 0) {
        out.tool_calls = msg.toolCalls.map((tc) => ({
          id: tc.id,
          type: "function",
          function: { name: tc.name, arguments: tc.arguments },
        }));
      }
      return out;
    }
    if (msg.role === "tool") {
      return {
        role: "tool",
        tool_call_id: msg.toolCallId,
        name: msg.name,
        content: msg.content,
      };
    }
    return { role: msg.role, content: msg.content };
  });
}

interface SseDeltaChunk {
  error?: { message?: string; code?: number | string };
  choices?: Array<{
    finish_reason?: string | null;
    delta?: {
      content?: string | null;
      reasoning?: string | null;
      reasoning_content?: string | null;
      tool_calls?: Array<{
        index?: number;
        id?: string;
        function?: { name?: string; arguments?: string };
      }>;
    };
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
    cost?: number;
  };
}

export async function parseOpenAISseStream(
  stream: ReadableStream<Uint8Array>,
  callbacks?: StreamCallbacks,
): Promise<CompletionResponse> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();

  let buffer = "";
  let content = "";
  let reasoning = "";
  let finishReason: string | undefined;
  let usage: Usage | undefined;
  const toolCallMap = new Map<number, ToolCall>();

  const processLine = (rawLine: string) => {
    const line = rawLine.trim();
    if (!line || line.startsWith(":") || !line.startsWith("data:")) return;
    const payload = line.slice(5).trim();
    if (payload === "[DONE]") return;

    let chunk: SseDeltaChunk;
    try {
      chunk = JSON.parse(payload) as SseDeltaChunk;
    } catch {
      return;
    }

    if (chunk.error) {
      const code = chunk.error.code ? ` (${chunk.error.code})` : "";
      throw new Error(`Stream error${code}: ${chunk.error.message ?? "unknown error"}`);
    }

    if (chunk.usage) {
      usage = {
        promptTokens: chunk.usage.prompt_tokens,
        completionTokens: chunk.usage.completion_tokens,
        totalTokens: chunk.usage.total_tokens,
        ...(typeof chunk.usage.cost === "number" ? { cost: chunk.usage.cost } : {}),
      };
    }

    const choice = chunk.choices?.[0];
    if (!choice) return;
    if (choice.finish_reason) finishReason = choice.finish_reason;

    const delta = choice.delta;
    if (!delta) return;

    const reasoningDelta =
      typeof delta.reasoning === "string"
        ? delta.reasoning
        : typeof delta.reasoning_content === "string"
          ? delta.reasoning_content
          : "";
    if (reasoningDelta.length > 0) {
      reasoning += reasoningDelta;
      callbacks?.onReasoningDelta?.(reasoningDelta);
    }

    if (typeof delta.content === "string" && delta.content.length > 0) {
      content += delta.content;
      callbacks?.onTextDelta?.(delta.content);
    }

    if (Array.isArray(delta.tool_calls)) {
      for (const tcDelta of delta.tool_calls) {
        const index = tcDelta.index ?? 0;
        const existing = toolCallMap.get(index) ?? {
          id: tcDelta.id ?? `call_${index}`,
          name: "",
          arguments: "",
        };
        if (tcDelta.id) existing.id = tcDelta.id;
        if (tcDelta.function?.name) existing.name += tcDelta.function.name;
        if (tcDelta.function?.arguments) {
          existing.arguments += tcDelta.function.arguments;
        }
        toolCallMap.set(index, existing);
      }
    }
  };

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      let newlineIndex = buffer.indexOf("\n");
      while (newlineIndex !== -1) {
        const line = buffer.slice(0, newlineIndex);
        buffer = buffer.slice(newlineIndex + 1);
        processLine(line);
        newlineIndex = buffer.indexOf("\n");
      }
    }

    if (buffer.trim()) processLine(buffer);
  } catch (err) {
    await reader.cancel().catch(() => {});
    throw err;
  }

  const toolCalls = [...toolCallMap.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, tc]) => tc)
    .filter((tc) => tc.name.length > 0);

  return {
    content,
    ...(reasoning ? { reasoning } : {}),
    toolCalls,
    finishReason,
    usage,
  };
}

function formatApiErrorMessage(
  providerName: string,
  endpoint: string,
  status: number,
  statusText: string,
  rawBody: string,
): string {
  const statusLabel = statusText ? `${status} ${statusText}` : `${status}`;
  let detail = rawBody.trim().slice(0, 500);
  if (rawBody.trim().startsWith("{")) {
    try {
      const parsed = JSON.parse(rawBody) as {
        error?: { message?: string; metadata?: { raw?: string } } | string;
        message?: string;
      };
      const extracted =
        typeof parsed.error === "string"
          ? parsed.error
          : parsed.error?.message ?? parsed.message;
      if (typeof extracted === "string" && extracted.trim()) {
        detail = extracted.trim();
      }
    } catch {
      // Fall back to raw text snippet
    }
  }

  let hint = "";
  if (/not a valid model id|model.*not found|invalid model|unknown model/i.test(detail)) {
    hint = " Use /model to switch models.";
  } else if (status === 401 || status === 403) {
    hint = " Check your API key in ~/.agents/auth.json or environment variables.";
  }

  const prefix = endpoint ? `${providerName} ${endpoint} API error` : `${providerName} API error`;
  return `${prefix} (${statusLabel}): ${detail || "Request failed"}${hint}`;
}

export class OpenAICompatibleProvider implements Provider {
  readonly name: string;
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly extraHeaders: Record<string, string>;
  private readonly maxRetries: number;
  private readonly retryBaseDelayMs: number;
  private readonly fetchImpl?: typeof fetch;
  private readonly sleepImpl?: (ms: number, signal?: AbortSignal) => Promise<void>;
  private modelsCache?: ModelInfo[];

  constructor(options: OpenAICompatibleOptions) {
    this.name = options.name ?? "openrouter";
    this.apiKey = options.apiKey;
    this.baseUrl = (
      options.baseUrl ?? "https://openrouter.ai/api/v1"
    ).replace(/\/+$/, "");
    this.extraHeaders = options.extraHeaders ?? {};
    this.maxRetries = options.maxRetries ?? 3;
    this.retryBaseDelayMs = options.retryBaseDelayMs ?? 500;
    this.fetchImpl = options.fetchImpl;
    this.sleepImpl = options.sleepImpl;
  }

  async complete(
    request: CompletionRequest,
    callbacks?: StreamCallbacks,
  ): Promise<CompletionResponse> {
    const shouldStream = Boolean(
      callbacks?.onTextDelta || callbacks?.onReasoningDelta,
    );
    const body: Record<string, unknown> = {
      model: request.model,
      messages: toOpenAIMessages(request.messages),
      stream: shouldStream,
    };

    if (shouldStream) {
      body.stream_options = { include_usage: true };
    }

    if (request.tools && request.tools.length > 0) {
      body.tools = request.tools.map((t) => ({
        type: "function",
        function: {
          name: t.name,
          description: t.description,
          parameters: t.parameters,
        },
      }));
    }
    if (request.temperature !== undefined) body.temperature = request.temperature;
    if (request.maxTokens !== undefined) body.max_tokens = request.maxTokens;
    if (request.responseFormat) body.response_format = request.responseFormat;
    if (request.reasoningEffort) {
      body.reasoning =
        request.reasoningEffort === "off"
          ? { effort: "none", exclude: true }
          : { effort: request.reasoningEffort };
    }

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${this.apiKey}`,
      ...this.extraHeaders,
    };

    const res = await fetchWithRetry(
      `${this.baseUrl}/chat/completions`,
      {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: request.signal,
      },
      {
        maxRetries: this.maxRetries,
        baseDelayMs: this.retryBaseDelayMs,
        fetchImpl: this.fetchImpl,
        sleepImpl: this.sleepImpl,
      },
    );

    if (!res.ok) {
      const errorText = await res.text().catch(() => "");
      throw new Error(
        formatApiErrorMessage(
          this.name,
          "",
          res.status,
          res.statusText,
          errorText,
        ),
      );
    }

    if (shouldStream && res.body) {
      return parseOpenAISseStream(res.body, callbacks);
    }

    const data = (await res.json()) as {
      choices?: Array<{
        finish_reason?: string;
        message?: {
          content?: string | null;
          reasoning?: string | null;
          reasoning_content?: string | null;
          tool_calls?: Array<{
            id: string;
            function: { name: string; arguments: string };
          }>;
        };
      }>;
      usage?: {
        prompt_tokens?: number;
        completion_tokens?: number;
        total_tokens?: number;
        cost?: number;
      };
    };

    const choice = data.choices?.[0];
    const msg = choice?.message;
    const toolCalls: ToolCall[] = (msg?.tool_calls ?? []).map((tc) => ({
      id: tc.id,
      name: tc.function.name,
      arguments: tc.function.arguments ?? "{}",
    }));
    const reasoning = msg?.reasoning ?? msg?.reasoning_content ?? undefined;

    return {
      content: msg?.content ?? "",
      ...(reasoning ? { reasoning } : {}),
      toolCalls,
      finishReason: choice?.finish_reason,
      usage: data.usage
        ? {
            promptTokens: data.usage.prompt_tokens,
            completionTokens: data.usage.completion_tokens,
            totalTokens: data.usage.total_tokens,
            ...(typeof data.usage.cost === "number" ? { cost: data.usage.cost } : {}),
          }
        : undefined,
    };
  }

  async listModels(signal?: AbortSignal): Promise<ModelInfo[]> {
    if (this.modelsCache) return this.modelsCache;

    const res = await fetchWithRetry(
      `${this.baseUrl}/models`,
      {
        method: "GET",
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          ...this.extraHeaders,
        },
        signal,
      },
      {
        maxRetries: this.maxRetries,
        baseDelayMs: this.retryBaseDelayMs,
        fetchImpl: this.fetchImpl,
        sleepImpl: this.sleepImpl,
      },
    );

    if (!res.ok) {
      const errorText = await res.text().catch(() => "");
      throw new Error(
        formatApiErrorMessage(
          this.name,
          "models",
          res.status,
          res.statusText,
          errorText,
        ),
      );
    }

    const payload = (await res.json()) as {
      data?: Array<{
        id?: string;
        name?: string;
        context_length?: number;
        created?: number;
      }>;
    };

    const models: ModelInfo[] = (payload.data ?? [])
      .filter((item): item is { id: string; name?: string; context_length?: number; created?: number } =>
        typeof item?.id === "string" && item.id.length > 0,
      )
      .map((item) => ({
        id: item.id,
        ...(typeof item.name === "string" && item.name.trim()
          ? { name: item.name.trim() }
          : {}),
        ...(typeof item.context_length === "number"
          ? { contextLength: item.context_length }
          : {}),
        ...(typeof item.created === "number" ? { created: item.created } : {}),
      }));

    this.modelsCache = models;
    return models;
  }
}

export function createOpenRouterProvider(
  apiKey: string,
  baseUrl?: string,
): Provider {
  return new OpenAICompatibleProvider({
    name: "openrouter",
    apiKey,
    baseUrl: baseUrl ?? "https://openrouter.ai/api/v1",
    extraHeaders: {
      "HTTP-Referer": "https://github.com/seanmcp/mcp",
      "X-Title": "mcp",
    },
  });
}
