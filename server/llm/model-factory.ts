import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { ChatGoogleGenerativeAI } from "@langchain/google-genai";
import { ChatOpenAI } from "@langchain/openai";
import { MAX_OUTPUT_TOKENS, MODEL } from "../requirement-analysis/config.js";

export type LlmProvider = "openai" | "gemini";
export type ReasoningEffortLevel = "none" | "minimal" | "low" | "medium" | "high";

export const DEFAULT_GEMINI_BASE_URL = "https://generativelanguage.googleapis.com";
export const DEFAULT_GEMINI_OPENAI_BASE_URL = "https://generativelanguage.googleapis.com/v1beta/openai/";

export function detectModelProvider(model: string): LlmProvider {
  return /^gemini[-_]/i.test(model.trim()) ? "gemini" : "openai";
}

export function extractModelName(model: BaseChatModel, fallback = MODEL): string {
  if (model instanceof ChatOpenAI) return model.model || fallback;
  if (model instanceof ChatGoogleGenerativeAI) return model.model || fallback;
  const candidate = (model as { model?: unknown; modelName?: unknown }).model
    ?? (model as { modelName?: unknown }).modelName;
  return typeof candidate === "string" && candidate.trim() ? candidate.trim() : fallback;
}

export function resolveModelApiKey(model: string, env: NodeJS.ProcessEnv = process.env): {
  provider: LlmProvider;
  apiKey: string;
} {
  const provider = detectModelProvider(model);
  if (provider === "gemini") {
    const apiKey = (env.GEMINI_API_KEY || env.GOOGLE_API_KEY || "").trim();
    if (!apiKey) {
      throw new Error(`模型 ${model} 需要 Google AI Studio 密钥，但服务端未配置 GEMINI_API_KEY`);
    }
    return { provider, apiKey };
  }
  const apiKey = (env.OPENAI_API_KEY || "").trim();
  if (!apiKey) {
    throw new Error(`模型 ${model} 需要 OpenAI 密钥，但服务端未配置 OPENAI_API_KEY`);
  }
  return { provider, apiKey };
}

function toGeminiThinkingLevel(effort?: ReasoningEffortLevel): "LOW" | "MEDIUM" | "HIGH" {
  if (effort === "high") return "HIGH";
  if (effort === "medium") return "MEDIUM";
  return "LOW";
}

export function createChatModel(options: {
  apiKey: string;
  model?: string;
  timeout?: number;
  maxTokens?: number;
  reasoningEffort?: ReasoningEffortLevel;
  streaming?: boolean;
  maxRetries?: number;
}): BaseChatModel {
  const model = (options.model ?? MODEL).trim() || MODEL;
  const provider = detectModelProvider(model);

  if (provider === "gemini") {
    const baseUrl = process.env.GEMINI_BASE_URL?.trim() || undefined;
    return new ChatGoogleGenerativeAI({
      apiKey: options.apiKey,
      model,
      ...(baseUrl ? { baseUrl } : {}),
      maxOutputTokens: options.maxTokens ?? MAX_OUTPUT_TOKENS,
      maxRetries: options.maxRetries ?? 2,
      // Use non-streaming generateContent for Gemini to avoid SSE proxy half-close hangs in @google/generative-ai
      streaming: false,
      thinkingConfig: {
        thinkingLevel: toGeminiThinkingLevel(options.reasoningEffort),
      },
    });
  }

  return new ChatOpenAI({
    apiKey: options.apiKey,
    model,
    useResponsesApi: true,
    maxRetries: options.maxRetries ?? 0,
    maxTokens: options.maxTokens ?? MAX_OUTPUT_TOKENS,
    zdrEnabled: true,
    timeout: options.timeout,
    reasoning: { effort: options.reasoningEffort ?? "high" },
    streaming: options.streaming ?? false,
  });
}
