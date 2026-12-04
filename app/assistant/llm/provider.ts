/**
 * Provider-neutral LLM contract. The engine only knows about this interface,
 * so swapping GPT-4o for another model means writing one adapter file.
 */

export type LlmMessage =
  | { role: "system"; content: string }
  | { role: "user"; content: string }
  | { role: "assistant"; content: string | null; toolCalls?: LlmToolCall[] }
  | { role: "tool"; toolCallId: string; name: string; content: string };

export interface LlmToolSpec {
  name: string;
  description: string;
  /** JSON Schema for the tool's arguments object. */
  parameters: Record<string, unknown>;
}

export interface LlmToolCall {
  id: string;
  name: string;
  /** Raw JSON string exactly as the model produced it. Validated before use. */
  arguments: string;
}

export interface LlmRequest {
  messages: LlmMessage[];
  tools: LlmToolSpec[];
  /**
   * "auto" (default) lets the model decide. "none" forces a plain-text answer
   * while still describing the tools, which keeps earlier tool calls in the
   * transcript valid.
   */
  toolChoice?: "auto" | "none";
  signal?: AbortSignal;
  /**
   * Names the requests that begin alike (one shop's, for one audience), so a
   * provider that bills repeated beginnings at less can send them where the
   * beginning is already known. It changes what a request costs and how fast
   * it is answered, never the answer. Never anything that names a person.
   */
  cacheKey?: string;
}

export interface LlmUsage {
  /** Everything sent to the model, cached or not. */
  inputTokens: number;
  outputTokens: number;
  /** The part of `inputTokens` the provider billed at its lower, cached price. */
  cachedInputTokens?: number;
}

export interface LlmResponse {
  content: string | null;
  toolCalls: LlmToolCall[];
  usage?: LlmUsage;
}

export interface LlmProvider {
  readonly name: string;
  complete(request: LlmRequest): Promise<LlmResponse>;
}
