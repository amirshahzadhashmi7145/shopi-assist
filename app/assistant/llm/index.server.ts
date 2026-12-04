import { createMockProvider } from "./mock";
import { createOpenAiProvider } from "./openai.server";
import type { LlmProvider } from "./provider";

export interface LlmStatus {
  /** True when a chat request can be served. */
  ready: boolean;
  provider: "openai" | "mock";
  model: string;
  /** Human-readable reason when not ready. Never contains secrets. */
  problem?: string;
}

type Env = Record<string, string | undefined>;

/** The model that answers unless the app server names another. */
export const DEFAULT_MODEL = "gpt-6-luna";

/**
 * Reads LLM configuration from the environment:
 *   LLM_PROVIDER             "openai" (default) or "mock"
 *   OPENAI_API_KEY           required for "openai"
 *   OPENAI_MODEL             default "gpt-6-luna"
 *   OPENAI_BASE_URL          optional, for OpenAI-compatible endpoints
 *   OPENAI_MAX_OUTPUT_TOKENS optional, default 1200
 */
export function getLlmStatus(env: Env = process.env): LlmStatus {
  const provider = (env.LLM_PROVIDER || "openai").toLowerCase();

  if (provider === "mock") {
    return { ready: true, provider: "mock", model: "mock" };
  }

  const model = env.OPENAI_MODEL || DEFAULT_MODEL;
  if (provider !== "openai") {
    return {
      ready: false,
      provider: "openai",
      model,
      problem: `Unknown LLM_PROVIDER "${provider}". Use "openai" or "mock".`,
    };
  }
  if (!env.OPENAI_API_KEY) {
    return {
      ready: false,
      provider: "openai",
      model,
      problem: "OPENAI_API_KEY is not set on the app server.",
    };
  }
  return { ready: true, provider: "openai", model };
}

/**
 * How freely the model words its answers, unless the app server says
 * otherwise. Low, so the same question gets close to the same answer; the
 * owner's choice for the model the app now runs on. What keeps an answer
 * true is not this number but the checks on each reply (chat.server.ts):
 * at the model's own default (1) an earlier model filled a gap with
 * something made up.
 */
export const DEFAULT_TEMPERATURE = 0.2;

/**
 * The temperature to send, from `OPENAI_TEMPERATURE`. Not set: the app's
 * default. Set to nothing, or to "default": none is sent, and the model uses
 * its own. A number from 0 to 2: that number. Anything else: the app's default.
 */
export function readTemperature(env: Env = process.env): number | undefined {
  const raw = env.OPENAI_TEMPERATURE;
  if (raw === undefined) return DEFAULT_TEMPERATURE;
  const text = raw.trim().toLowerCase();
  if (text === "" || text === "default") return undefined;
  const value = Number(text);
  return Number.isFinite(value) && value >= 0 && value <= 2 ? value : DEFAULT_TEMPERATURE;
}

interface CachedProvider {
  apiKey: string;
  model: string;
  baseURL: string | undefined;
  maxOutputTokens: number | undefined;
  temperature: number | undefined;
  provider: LlmProvider;
}

let cached: CachedProvider | undefined;

/** Returns the configured provider, or null when configuration is incomplete. */
export function getLlmProvider(env: Env = process.env): LlmProvider | null {
  const status = getLlmStatus(env);
  if (!status.ready) return null;

  if (status.provider === "mock") return createMockProvider();

  const apiKey = env.OPENAI_API_KEY!;
  const baseURL = env.OPENAI_BASE_URL || undefined;
  const maxOutputTokens = Number(env.OPENAI_MAX_OUTPUT_TOKENS) || undefined;
  const temperature = readTemperature(env);

  // Reuse one client (and its connection pool) until the configuration changes.
  const reusable =
    cached &&
    cached.apiKey === apiKey &&
    cached.model === status.model &&
    cached.baseURL === baseURL &&
    cached.maxOutputTokens === maxOutputTokens &&
    cached.temperature === temperature;

  if (!reusable) {
    cached = {
      apiKey,
      model: status.model,
      baseURL,
      maxOutputTokens,
      temperature,
      provider: createOpenAiProvider({
        apiKey,
        model: status.model,
        baseURL,
        maxOutputTokens,
        temperature,
      }),
    };
  }
  return cached!.provider;
}
