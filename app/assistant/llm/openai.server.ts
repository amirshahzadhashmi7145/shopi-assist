import OpenAI from "openai";
import type {
  ChatCompletionMessageParam,
  ChatCompletionTool,
} from "openai/resources/chat/completions";

import type {
  LlmMessage,
  LlmProvider,
  LlmRequest,
  LlmResponse,
  LlmToolCall,
} from "./provider";

export interface OpenAiProviderOptions {
  apiKey: string;
  model: string;
  /** Point at any OpenAI-compatible endpoint (Azure, OpenRouter, a local server). */
  baseURL?: string;
  maxOutputTokens?: number;
  /**
   * How freely the model words its answers: 0 keeps closest to what it was
   * given, 2 wanders most. Left out, none is sent and the model uses its own
   * default (1 for OpenAI's chat models).
   */
  temperature?: number;
  timeoutMs?: number;
  /** Injected in tests. */
  client?: Pick<OpenAI, "chat">;
}

export function toOpenAiMessages(
  messages: LlmMessage[],
): ChatCompletionMessageParam[] {
  return messages.map((message): ChatCompletionMessageParam => {
    switch (message.role) {
      case "system":
        return { role: "system", content: message.content };
      case "user":
        return { role: "user", content: message.content };
      case "tool":
        return {
          role: "tool",
          tool_call_id: message.toolCallId,
          content: message.content,
        };
      case "assistant":
        return {
          role: "assistant",
          content: message.content,
          ...(message.toolCalls?.length
            ? {
                tool_calls: message.toolCalls.map((call) => ({
                  id: call.id,
                  type: "function" as const,
                  function: { name: call.name, arguments: call.arguments },
                })),
              }
            : {}),
        };
    }
  });
}

/** True for the error a model gives when it will not take the temperature it was sent. */
function refusesTemperature(error: unknown): boolean {
  const failure = error as { status?: unknown; param?: unknown; message?: unknown } | null;
  if (!failure || failure.status !== 400) return false;
  return failure.param === "temperature" || /temperature/i.test(String(failure.message ?? ""));
}

/** True for the error a server gives when it does not know the prompt cache key. */
function refusesCacheKey(error: unknown): boolean {
  const failure = error as { status?: unknown; param?: unknown; message?: unknown } | null;
  if (!failure || failure.status !== 400) return false;
  return failure.param === "prompt_cache_key" || /prompt_cache_key/i.test(String(failure.message ?? ""));
}

/**
 * True for the error a reasoning model gives when it is sent tools without
 * being told not to reason: on this endpoint such a model takes tools only
 * with its reasoning switched off ("Function tools with reasoning_effort are
 * not supported ... set reasoning_effort to 'none'").
 */
function wantsReasoningOff(error: unknown): boolean {
  const failure = error as { status?: unknown; param?: unknown; message?: unknown } | null;
  if (!failure || failure.status !== 400) return false;
  return failure.param === "reasoning_effort" || /reasoning_effort/i.test(String(failure.message ?? ""));
}

/**
 * Chat Completions adapter. Works with GPT-4o and with any server that speaks
 * the same protocol.
 *
 * A temperature is sent when one is given. Some models (the reasoning ones)
 * take only their own default and refuse the request outright for any other
 * value. The first time that happens the request is sent again without one,
 * and none is sent from then on, so setting a temperature can never stop the
 * chat from answering.
 *
 * The same goes for the prompt cache key (`cacheKey` on the request), which
 * helps OpenAI bill the repeated beginning of a shop's prompts at its lower
 * price: a server that does not know it is asked again without, once.
 *
 * And for a reasoning model, which on this endpoint takes tools only with
 * its reasoning switched off: the first time it says so, the request is sent
 * again with `reasoning_effort: "none"`, and every request after that
 * carries it. The assistant answers from its tools and its instructions; it
 * is not asked to think at length.
 */
export function createOpenAiProvider(
  options: OpenAiProviderOptions,
): LlmProvider {
  const client =
    options.client ??
    new OpenAI({
      apiKey: options.apiKey,
      baseURL: options.baseURL,
      timeout: options.timeoutMs ?? 30_000,
      maxRetries: 1,
    });

  let temperature = options.temperature;
  let sendCacheKey = true;
  let reasoningOff = false;

  return {
    name: `openai:${options.model}`,

    async complete(request: LlmRequest): Promise<LlmResponse> {
      const tools: ChatCompletionTool[] = request.tools.map((tool) => ({
        type: "function",
        function: {
          name: tool.name,
          description: tool.description,
          parameters: tool.parameters,
        },
      }));

      const ask = (withTemperature: number | undefined, withCacheKey: boolean, withoutReasoning: boolean) =>
        client.chat.completions.create(
          {
            model: options.model,
            messages: toOpenAiMessages(request.messages),
            ...(tools.length
              ? { tools, tool_choice: request.toolChoice ?? ("auto" as const) }
              : {}),
            max_completion_tokens: options.maxOutputTokens ?? 1200,
            ...(withTemperature === undefined ? {} : { temperature: withTemperature }),
            ...(withCacheKey && request.cacheKey ? { prompt_cache_key: request.cacheKey } : {}),
            ...(withoutReasoning ? { reasoning_effort: "none" as const } : {}),
          },
          { signal: request.signal },
        );

      let completion;
      // At most three things can be refused, so at most four tries.
      for (let tries = 0; ; tries += 1) {
        try {
          completion = await ask(temperature, sendCacheKey, reasoningOff);
          break;
        } catch (error) {
          if (tries >= 3) throw error;
          if (!reasoningOff && wantsReasoningOff(error)) {
            reasoningOff = true;
            console.warn(
              `[shopi-assist] model ${options.model} takes tools only with reasoning off; sending reasoning_effort none`,
            );
          } else if (temperature !== undefined && refusesTemperature(error)) {
            // This model takes only its own default: stop sending one.
            temperature = undefined;
            console.warn(
              `[shopi-assist] model ${options.model} does not take a temperature; using its default`,
            );
          } else if (sendCacheKey && request.cacheKey && refusesCacheKey(error)) {
            sendCacheKey = false;
            console.warn(
              `[shopi-assist] model ${options.model} does not take a prompt cache key; sending none`,
            );
          } else {
            throw error;
          }
        }
      }

      const message = completion.choices[0]?.message;
      const toolCalls: LlmToolCall[] = [];
      for (const call of message?.tool_calls ?? []) {
        // Only plain function calls are supported; skip anything else.
        if (call.type !== "function") continue;
        toolCalls.push({
          id: call.id,
          name: call.function.name,
          arguments: call.function.arguments,
        });
      }

      return {
        content: message?.content ?? null,
        toolCalls,
        usage: completion.usage
          ? {
              inputTokens: completion.usage.prompt_tokens,
              outputTokens: completion.usage.completion_tokens,
              cachedInputTokens: completion.usage.prompt_tokens_details?.cached_tokens ?? 0,
            }
          : undefined,
      };
    },
  };
}
