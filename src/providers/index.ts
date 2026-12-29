import {
  createOpenRouterProvider,
  OpenAICompatibleProvider,
} from "./openrouter.ts";
import type { Provider } from "./types.ts";

export type ProviderFactory = (options: {
  apiKey: string;
  baseUrl?: string;
}) => Provider;

const DEFAULT_FACTORIES: Record<string, ProviderFactory> = {
  openrouter: ({ apiKey, baseUrl }) => createOpenRouterProvider(apiKey, baseUrl),
  openai: ({ apiKey, baseUrl }) =>
    new OpenAICompatibleProvider({
      name: "openai",
      apiKey,
      baseUrl: baseUrl ?? "https://api.openai.com/v1",
    }),
};

export class ProviderRegistry {
  private readonly factories = new Map<string, ProviderFactory>(
    Object.entries(DEFAULT_FACTORIES),
  );

  register(name: string, factory: ProviderFactory): void {
    this.factories.set(name, factory);
  }

  create(
    name: string,
    options: { apiKey: string; baseUrl?: string },
  ): Provider {
    const factory = this.factories.get(name);
    if (factory) return factory(options);

    if (options.baseUrl) {
      return new OpenAICompatibleProvider({
        name,
        apiKey: options.apiKey,
        baseUrl: options.baseUrl,
      });
    }

    throw new Error(
      `Unknown provider "${name}". Registered providers: ${[...this.factories.keys()].join(", ")}`,
    );
  }
}

export type {
  CompletionRequest,
  CompletionResponse,
  Message,
  ModelInfo,
  Provider,
  ReasoningEffort,
  StreamCallbacks,
  ToolCall,
  ToolSpec,
  Usage,
} from "./types.ts";
