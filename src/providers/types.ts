export interface ImageAttachment {
  mimeType: string;
  base64: string;
  label?: string;
}

export interface ToolCall {
  id: string;
  name: string;
  arguments: string; // raw JSON string
}

export type Message =
  | { role: "system"; content: string }
  | { role: "user"; content: string; images?: ImageAttachment[] }
  | { role: "assistant"; content: string; toolCalls?: ToolCall[] }
  | { role: "tool"; toolCallId: string; name: string; content: string };

export interface ToolSpec {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export type ReasoningEffort = "off" | "low" | "medium" | "high" | "xhigh";

export interface Usage {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
  cost?: number;
}

export interface CompletionRequest {
  model: string;
  messages: Message[];
  tools?: ToolSpec[];
  temperature?: number;
  maxTokens?: number;
  reasoningEffort?: ReasoningEffort;
  responseFormat?: { type: "json_object" };
  signal?: AbortSignal;
}

export interface StreamCallbacks {
  onTextDelta?: (delta: string) => void;
  onReasoningDelta?: (delta: string) => void;
}

export interface CompletionResponse {
  content: string;
  reasoning?: string;
  toolCalls: ToolCall[];
  finishReason?: string;
  usage?: Usage;
}

export interface ModelInfo {
  id: string;
  name?: string;
  contextLength?: number;
  created?: number;
}

export interface Provider {
  readonly name: string;
  complete(
    request: CompletionRequest,
    callbacks?: StreamCallbacks,
  ): Promise<CompletionResponse>;
  listModels?(signal?: AbortSignal): Promise<ModelInfo[]>;
}
