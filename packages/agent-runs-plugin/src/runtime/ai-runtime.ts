import { OptionalDependencyUnavailableError } from '@setu-ts/common';
import type {
  FlexibleSchema,
  LanguageModel,
  ModelMessage,
  Schema,
  ToolSet,
  UIMessageChunk,
} from 'ai';

/** Minimal real-SDK seam; fake implementations must honour these signatures. @internal */
export interface AiRuntime {
  readonly headers: Readonly<Record<string, string>>;
  /** Describe a tool input schema as JSON Schema, as the SDK does. */
  asSchema(schema: FlexibleSchema<unknown> | undefined): Schema<unknown>;
  /**
   * Describe a tool input schema for the model, keeping the raw JSON input:
   * validation runs on a copy, and a successful check returns the original
   * value, so transforms never reach the stored messages.
   */
  modelSchema(schema: FlexibleSchema<unknown> | undefined): Schema<unknown>;
  /** Whether a value is a model message, as the SDK's `modelMessageSchema` decides. */
  isModelMessage(value: unknown): boolean;
  model(options: {
    model: LanguageModel;
    messages: ModelMessage[];
    tools: ToolSet;
    maxOutputTokens: number;
    abortSignal: AbortSignal;
    system?: string;
  }): {
    readonly chunks: ReadableStream<UIMessageChunk>;
    /** Original model error captured by the UI stream's onError callback. */
    readonly failure: () => unknown;
    readonly result: () => Promise<{
      messages: ModelMessage[];
      finishReason: string;
      usage: unknown;
    }>;
  };
}
/** Real guarded loader; called once at registration. @internal */
export async function loadAi(): Promise<AiRuntime> {
  try {
    const ai = await import('ai');
    return {
      headers: ai.UI_MESSAGE_STREAM_HEADERS,
      asSchema: (schema) => ai.asSchema(schema),
      modelSchema: (schema) => {
        const s = ai.asSchema(schema);
        return ai.jsonSchema(() => s.jsonSchema, {
          async validate(value) {
            if (!s.validate) return { success: true, value };
            const result = await s.validate(structuredClone(value));
            return result.success ? { success: true, value } : result;
          },
        });
      },
      isModelMessage: (value) => ai.modelMessageSchema.safeParse(value).success,
      model(options) {
        let failure: unknown;
        // The SDK's default onError logs provider text. The UI error below
        // becomes a value-free failed run instead.
        const result = ai.streamText({ ...options, onError: () => {} });
        return {
          chunks: ai.toUIMessageStream({
            stream: result.stream,
            tools: options.tools,
            sendStart: false,
            sendFinish: false,
            onError: (error) => {
              failure = error;
              return 'Agent model call failed.';
            },
          }),
          failure: () => failure,
          async result() {
            return {
              messages: await result.responseMessages,
              finishReason: await result.finishReason,
              usage: await result.usage,
            };
          },
        };
      },
    };
  } catch (cause) {
    throw new OptionalDependencyUnavailableError('ai', {
      cause,
      requiredBy: '@setu-ts/agent-runs-plugin',
    });
  }
}
