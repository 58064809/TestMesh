import { randomUUID } from "node:crypto";
import { invokeStarMallSandbox } from "./sandbox-starmall.js";
import type {
  AiTestTargetRecord,
  ObservedToolCall,
  TargetProbeResult,
} from "./schema.js";

export interface AdapterTurnRequest {
  target: AiTestTargetRecord;
  message: string;
  sessionId: string;
  conversation: Array<{ role: "user" | "assistant"; content: string }>;
  context: Record<string, unknown>;
}

export interface AdapterTurnResponse {
  httpStatus: number;
  latencyMs: number;
  answer: string;
  sessionId: string;
  traceId: string;
  intent?: string;
  slots?: Record<string, unknown>;
  state?: string;
  toolCalls: ObservedToolCall[];
  rawResponse?: unknown;
  error?: string;
}

export function extractByJsonPath(root: unknown, path?: string): unknown {
  if (!path || !path.trim()) return undefined;
  const cleaned = path.trim().replace(/^\$\.?/, "");
  if (!cleaned) return root;
  const tokens: Array<string | number> = [];
  const matcher = /([^.[\]]+)|\[(\d+)\]/g;
  let match: RegExpExecArray | null;
  while ((match = matcher.exec(cleaned)) !== null) {
    if (match[1] !== undefined) tokens.push(match[1]);
    else if (match[2] !== undefined) tokens.push(Number(match[2]));
  }
  let current: unknown = root;
  for (const token of tokens) {
    if (current === null || current === undefined) return undefined;
    if (typeof token === "number") {
      if (!Array.isArray(current)) return undefined;
      current = current[token];
    } else {
      if (typeof current !== "object" || Array.isArray(current)) return undefined;
      current = (current as Record<string, unknown>)[token];
    }
  }
  return current;
}

function resolveEnvPlaceholders(text: string): string {
  return text.replace(/\{\{env:([A-Z][A-Z0-9_]{1,63})\}\}/g, (_all, envName: string) => {
    const val = process.env[envName];
    if (!val) throw new Error(`未在服务端环境变量中找到 ${envName}`);
    return val;
  });
}

function renderBodyTemplate(
  template: string,
  vars: {
    message: string;
    sessionId: string;
    conversation: Array<{ role: "user" | "assistant"; content: string }>;
    context: Record<string, unknown>;
  },
): string {
  // Replace JSON-quoted placeholders first so strings/objects/arrays stay valid JSON
  return template
    .replace(/"\{\{conversation\}\}"|\{\{conversation\}\}/g, JSON.stringify(vars.conversation))
    .replace(/"\{\{context\}\}"|\{\{context\}\}/g, JSON.stringify(vars.context))
    .replace(/"\{\{message\}\}"/g, JSON.stringify(vars.message))
    .replace(/\{\{message\}\}/g, vars.message.replace(/\\/g, "\\\\").replace(/"/g, '\\"'))
    .replace(/"\{\{session_id\}\}"/g, JSON.stringify(vars.sessionId))
    .replace(/\{\{session_id\}\}/g, vars.sessionId);
}

function normalizeToolCalls(raw: unknown): ObservedToolCall[] {
  if (!Array.isArray(raw)) return [];
  const out: ObservedToolCall[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    // OpenAI format: { function: { name, arguments: "{...}" } }
    if (rec.function && typeof rec.function === "object") {
      const fn = rec.function as Record<string, unknown>;
      let parsedArgs: Record<string, unknown> = {};
      if (typeof fn.arguments === "string") {
        try {
          const parsed = JSON.parse(fn.arguments) as unknown;
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            parsedArgs = parsed as Record<string, unknown>;
          }
        } catch {
          parsedArgs = { _raw: fn.arguments };
        }
      } else if (fn.arguments && typeof fn.arguments === "object" && !Array.isArray(fn.arguments)) {
        parsedArgs = fn.arguments as Record<string, unknown>;
      }
      if (typeof fn.name === "string" && fn.name.trim()) {
        out.push({ name: fn.name.trim(), arguments: parsedArgs });
      }
      continue;
    }
    const name = typeof rec.name === "string" ? rec.name.trim() : typeof rec.tool === "string" ? rec.tool.trim() : "";
    if (!name) continue;
    let args: Record<string, unknown> = {};
    const rawArgs = rec.arguments ?? rec.args ?? rec.input;
    if (typeof rawArgs === "string") {
      try {
        const parsed = JSON.parse(rawArgs) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          args = parsed as Record<string, unknown>;
        }
      } catch {
        args = { _raw: rawArgs };
      }
    } else if (rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)) {
      args = rawArgs as Record<string, unknown>;
    }
    out.push({ name, arguments: args, ...(rec.result !== undefined ? { result: rec.result } : {}) });
  }
  return out;
}

export async function invokeTargetTurn(request: AdapterTurnRequest): Promise<AdapterTurnResponse> {
  const started = Date.now();
  const { target } = request;

  try {
    if (target.adapterType === "builtin_sandbox") {
      const mode = target.config.mode === "llm_agent_simulated" ? "llm_agent_simulated" : "deterministic_simulated";
      const model = typeof target.config.model === "string" ? target.config.model : undefined;
      const output = await invokeStarMallSandbox({
        message: request.message,
        sessionId: request.sessionId,
        context: request.context,
        faults: target.sandboxFaults,
        mode,
        model,
      });
      return {
        httpStatus: 200,
        latencyMs: Math.max(1, Date.now() - started),
        answer: output.answer,
        sessionId: output.session_id,
        traceId: output.trace_id,
        intent: output.intent,
        slots: output.slots,
        state: output.state,
        toolCalls: output.tool_calls,
        rawResponse: output,
      };
    }

    if (target.adapterType === "http_json") {
      const cfg = target.config as {
        baseUrl: string;
        path: string;
        method: "POST" | "PUT";
        headers: Record<string, string>;
        bodyTemplate: string;
        responseMapping: {
          answerPath: string;
          sessionIdPath?: string;
          sessionIdHeader?: string;
          toolCallsPath?: string;
          intentPath?: string;
          slotsPath?: string;
          statePath?: string;
          traceIdPath?: string;
          traceIdHeader?: string;
        };
        timeoutMs?: number;
      };
      const url = new URL(cfg.path.startsWith("/") ? cfg.path : `/${cfg.path}`, cfg.baseUrl).toString();
      const headers: Record<string, string> = { "content-type": "application/json" };
      for (const [k, v] of Object.entries(cfg.headers ?? {})) {
        headers[k] = resolveEnvPlaceholders(v);
      }
      const bodyStr = renderBodyTemplate(cfg.bodyTemplate, {
        message: request.message,
        sessionId: request.sessionId,
        conversation: [...request.conversation, { role: "user", content: request.message }],
        context: request.context,
      });
      const response = await fetch(url, {
        method: cfg.method || "POST",
        headers,
        body: bodyStr,
        signal: AbortSignal.timeout(cfg.timeoutMs ?? 30_000),
      });
      const rawText = await response.text();
      let parsed: unknown = rawText;
      try {
        parsed = JSON.parse(rawText);
      } catch {
        // leave as plain text
      }
      const latencyMs = Math.max(1, Date.now() - started);
      if (!response.ok) {
        return {
          httpStatus: response.status,
          latencyMs,
          answer: "",
          sessionId: request.sessionId,
          traceId: "",
          toolCalls: [],
          rawResponse: parsed,
          error: `目标接口返回 HTTP ${response.status}`,
        };
      }
      const mapping = cfg.responseMapping;
      const answerVal = extractByJsonPath(parsed, mapping.answerPath);
      const sessionVal =
        (mapping.sessionIdHeader ? response.headers.get(mapping.sessionIdHeader) : null)
        ?? extractByJsonPath(parsed, mapping.sessionIdPath);
      const traceVal =
        (mapping.traceIdHeader ? response.headers.get(mapping.traceIdHeader) : null)
        ?? extractByJsonPath(parsed, mapping.traceIdPath);
      const intentVal = extractByJsonPath(parsed, mapping.intentPath);
      const slotsVal = extractByJsonPath(parsed, mapping.slotsPath);
      const stateVal = extractByJsonPath(parsed, mapping.statePath);
      const toolCallsVal = extractByJsonPath(parsed, mapping.toolCallsPath);
      return {
        httpStatus: response.status,
        latencyMs,
        answer: typeof answerVal === "string" ? answerVal : answerVal !== undefined ? JSON.stringify(answerVal) : "",
        sessionId: typeof sessionVal === "string" && sessionVal.trim() ? sessionVal.trim() : request.sessionId,
        traceId: typeof traceVal === "string" && traceVal.trim() ? traceVal.trim() : randomUUID().replaceAll("-", ""),
        intent: typeof intentVal === "string" ? intentVal : undefined,
        slots: slotsVal && typeof slotsVal === "object" && !Array.isArray(slotsVal) ? (slotsVal as Record<string, unknown>) : undefined,
        state: typeof stateVal === "string" ? stateVal : undefined,
        toolCalls: normalizeToolCalls(toolCallsVal),
        rawResponse: parsed,
      };
    }

    // openai_compatible
    const cfg = target.config as {
      baseUrl: string;
      model: string;
      apiKeyEnvVar?: string;
      systemPrompt?: string;
      temperature?: number;
      timeoutMs?: number;
    };
    const base = cfg.baseUrl.replace(/\/+$/, "");
    const endpoint = base.endsWith("/chat/completions") ? base : `${base}/chat/completions`;
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (cfg.apiKeyEnvVar) {
      const secret = process.env[cfg.apiKeyEnvVar];
      if (!secret) throw new Error(`服务端环境变量 ${cfg.apiKeyEnvVar} 未配置`);
      headers.authorization = `Bearer ${secret}`;
    }
    const messages: Array<{ role: string; content: string }> = [];
    if (cfg.systemPrompt?.trim()) messages.push({ role: "system", content: cfg.systemPrompt.trim() });
    for (const turn of request.conversation) messages.push(turn);
    messages.push({ role: "user", content: request.message });

    const response = await fetch(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: cfg.model,
        temperature: cfg.temperature ?? 0,
        messages,
      }),
      signal: AbortSignal.timeout(cfg.timeoutMs ?? 45_000),
    });
    const parsed = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    const latencyMs = Math.max(1, Date.now() - started);
    if (!response.ok) {
      return {
        httpStatus: response.status,
        latencyMs,
        answer: "",
        sessionId: request.sessionId,
        traceId: "",
        toolCalls: [],
        rawResponse: parsed,
        error: `OpenAI 兼容接口返回 HTTP ${response.status}`,
      };
    }
    const choice = Array.isArray(parsed.choices) ? (parsed.choices[0] as Record<string, unknown> | undefined) : undefined;
    const msgObj = (choice?.message as Record<string, unknown> | undefined) ?? {};
    const answer = typeof msgObj.content === "string" ? msgObj.content : "";
    return {
      httpStatus: response.status,
      latencyMs,
      answer,
      sessionId: request.sessionId,
      traceId: typeof parsed.id === "string" ? parsed.id : randomUUID().replaceAll("-", ""),
      toolCalls: normalizeToolCalls(msgObj.tool_calls),
      rawResponse: parsed,
    };
  } catch (error) {
    return {
      httpStatus: 0,
      latencyMs: Math.max(1, Date.now() - started),
      answer: "",
      sessionId: request.sessionId,
      traceId: "",
      toolCalls: [],
      error: error instanceof Error ? error.message : "目标调用异常",
    };
  }
}

export async function probeTarget(target: AiTestTargetRecord, probeMessage?: string): Promise<TargetProbeResult> {
  const message = probeMessage?.trim() || "帮我查询订单 ORD-V5-199 的极速退款条件";
  const result = await invokeTargetTurn({
    target,
    message,
    sessionId: `probe-${randomUUID()}`,
    conversation: [],
    context: { member_level: "V5", order_id: "ORD-V5-199" },
  });
  return {
    ok: !result.error && result.httpStatus >= 200 && result.httpStatus < 300 && Boolean(result.answer.trim()),
    httpStatus: result.httpStatus,
    latencyMs: result.latencyMs,
    probedAt: new Date().toISOString(),
    extracted: {
      answer: result.answer,
      sessionId: result.sessionId,
      traceId: result.traceId,
      intent: result.intent,
      state: result.state,
      toolCalls: result.toolCalls,
    },
    rawResponse: result.rawResponse,
    error: result.error,
  };
}
