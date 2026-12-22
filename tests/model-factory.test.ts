import { ChatGoogleGenerativeAI } from "@langchain/google-genai";
import { ChatOpenAI } from "@langchain/openai";
import { describe, expect, it } from "vitest";
import {
  createChatModel,
  detectModelProvider,
  extractModelName,
  resolveModelApiKey,
} from "../server/llm/model-factory.js";

describe("LLM multi-provider model factory", () => {
  it("detects Gemini vs OpenAI models by prefix", () => {
    expect(detectModelProvider("gemini-4-neon")).toBe("gemini");
    expect(detectModelProvider("GEMINI-3.8-FLASH")).toBe("gemini");
    expect(detectModelProvider("gemini_2.5_pro")).toBe("gemini");
    expect(detectModelProvider("gpt-6.2-sol")).toBe("openai");
    expect(detectModelProvider("o3")).toBe("openai");
  });

  it("resolves provider-specific API keys and fails explicitly when missing", () => {
    expect(resolveModelApiKey("gemini-4-neon", { GEMINI_API_KEY: "AIza-test-key" })).toEqual({
      provider: "gemini",
      apiKey: "AIza-test-key",
    });
    expect(resolveModelApiKey("gemini-4-argon", { GOOGLE_API_KEY: "AIza-google-key" })).toEqual({
      provider: "gemini",
      apiKey: "AIza-google-key",
    });
    expect(resolveModelApiKey("gpt-6.2-sol", { OPENAI_API_KEY: "sk-test-key" })).toEqual({
      provider: "openai",
      apiKey: "sk-test-key",
    });
    expect(() => resolveModelApiKey("gemini-4-neon", { OPENAI_API_KEY: "sk-only" }))
      .toThrow(/GEMINI_API_KEY/);
    expect(() => resolveModelApiKey("gpt-6.2-sol", { GEMINI_API_KEY: "AIza-only" }))
      .toThrow(/OPENAI_API_KEY/);
  });

  it("creates native ChatGoogleGenerativeAI for Gemini and ChatOpenAI Responses API for OpenAI", () => {
    const gemini = createChatModel({
      apiKey: "AIza-test",
      model: "gemini-4-neon",
      reasoningEffort: "high",
    });
    expect(gemini).toBeInstanceOf(ChatGoogleGenerativeAI);
    expect(extractModelName(gemini)).toBe("gemini-4-neon");
    expect((gemini as ChatGoogleGenerativeAI).thinkingConfig).toEqual({ thinkingLevel: "HIGH" });

    const openai = createChatModel({
      apiKey: "sk-test",
      model: "gpt-6.2-sol",
      reasoningEffort: "low",
    });
    expect(openai).toBeInstanceOf(ChatOpenAI);
    expect(extractModelName(openai)).toBe("gpt-6.2-sol");
    expect((openai as ChatOpenAI).useResponsesApi).toBe(true);
    expect((openai as ChatOpenAI).zdrEnabled).toBe(true);
    expect((openai as ChatOpenAI).reasoning).toEqual({ effort: "low" });
  });
});
