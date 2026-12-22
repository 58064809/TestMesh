import { registerHarnessProfile } from "deepagents";

// One shared official Deep Agents profile for both extraction and the isolated
// review experiment across supported providers (OpenAI + Google Gemini).
const SHARED_HARNESS_PROFILE = {
  generalPurposeSubagent: { enabled: false },
  excludedTools: ["ls", "glob", "grep", "write_file", "edit_file", "delete", "execute", "task", "write_todos", "eval"],
  excludedMiddleware: ["SummarizationMiddleware"],
};

registerHarnessProfile("openai", SHARED_HARNESS_PROFILE);
registerHarnessProfile("google", SHARED_HARNESS_PROFILE);
