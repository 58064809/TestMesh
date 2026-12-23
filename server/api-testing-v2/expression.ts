import { createHash, createHmac, randomInt as cryptoRandomInt, randomUUID } from "node:crypto";

export interface GeneratorContext {
  now?: Date;
  uuid?: () => string;
  randomInt?: (min: number, max: number) => number;
}

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function assertSafeKey(key: string, context: string): void {
  if (FORBIDDEN_KEYS.has(key)) {
    throw new Error(`Forbidden property access "${key}" in ${context}`);
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!deepEqual(a[i], b[i])) return false;
    }
    return true;
  }
  if (Array.isArray(b)) return false;
  if (isPlainObject(a) && isPlainObject(b)) {
    const keysA = Object.keys(a);
    const keysB = Object.keys(b);
    if (keysA.length !== keysB.length) return false;
    for (const key of keysA) {
      if (!Object.prototype.hasOwnProperty.call(b, key)) return false;
      if (!deepEqual(a[key], b[key])) return false;
    }
    return true;
  }
  return false;
}

// ============================================================================
// Variable Path Resolution (shared by interpolateValue, evaluateCondition, runner)
// ============================================================================

type VarPathSegment =
  | { kind: "prop"; key: string }
  | { kind: "index"; index: number };

const IDENT_START_RE = /[A-Za-z_]/;
const IDENT_CHAR_RE = /[A-Za-z0-9_]/;

function parseVarPath(rawPath: string, context: string): VarPathSegment[] {
  const expr = rawPath.trim();
  if (!expr) {
    throw new Error(`Empty variable path in ${context}`);
  }
  const segments: VarPathSegment[] = [];
  let pos = 0;

  // Root identifier
  if (!IDENT_START_RE.test(expr[pos] ?? "")) {
    throw new Error(`Invalid variable path "${expr}" in ${context}`);
  }
  const start = pos;
  pos += 1;
  while (pos < expr.length && IDENT_CHAR_RE.test(expr[pos] ?? "")) {
    pos += 1;
  }
  const rootKey = expr.slice(start, pos);
  assertSafeKey(rootKey, context);
  segments.push({ kind: "prop", key: rootKey });

  while (pos < expr.length) {
    const ch = expr[pos];
    if (ch === ".") {
      pos += 1;
      if (pos >= expr.length || !IDENT_START_RE.test(expr[pos] ?? "")) {
        throw new Error(`Invalid property segment in "${expr}" in ${context}`);
      }
      const segStart = pos;
      pos += 1;
      while (pos < expr.length && IDENT_CHAR_RE.test(expr[pos] ?? "")) {
        pos += 1;
      }
      const key = expr.slice(segStart, pos);
      assertSafeKey(key, context);
      segments.push({ kind: "prop", key });
    } else if (ch === "[") {
      pos += 1;
      while (pos < expr.length && expr[pos] === " ") pos += 1;
      const quote = expr[pos];
      if (quote === "'" || quote === '"') {
        pos += 1;
        let key = "";
        let closed = false;
        while (pos < expr.length) {
          const c = expr[pos];
          if (c === "\\" && pos + 1 < expr.length) {
            key += expr[pos + 1];
            pos += 2;
            continue;
          }
          if (c === quote) {
            pos += 1;
            closed = true;
            break;
          }
          key += c;
          pos += 1;
        }
        if (!closed) {
          throw new Error(`Unterminated quoted key in "${expr}" in ${context}`);
        }
        while (pos < expr.length && expr[pos] === " ") pos += 1;
        if (expr[pos] !== "]") {
          throw new Error(`Expected "]" in "${expr}" in ${context}`);
        }
        pos += 1;
        assertSafeKey(key, context);
        segments.push({ kind: "prop", key });
      } else {
        const numStart = pos;
        if (expr[pos] === "-") pos += 1;
        if (pos >= expr.length || !/\d/.test(expr[pos] ?? "")) {
          throw new Error(`Expected array index in "${expr}" in ${context}`);
        }
        while (pos < expr.length && /\d/.test(expr[pos] ?? "")) {
          pos += 1;
        }
        const index = Number.parseInt(expr.slice(numStart, pos), 10);
        while (pos < expr.length && expr[pos] === " ") pos += 1;
        if (expr[pos] !== "]") {
          throw new Error(`Expected "]" in "${expr}" in ${context}`);
        }
        pos += 1;
        segments.push({ kind: "index", index });
      }
    } else if (ch === "(") {
      throw new Error(`Function calls are not allowed in ${context}: "${expr}"`);
    } else {
      throw new Error(`Unexpected character "${ch}" in "${expr}" in ${context}`);
    }
  }

  return segments;
}

function resolveSegments(
  segments: readonly VarPathSegment[],
  vars: Record<string, unknown>,
): { found: boolean; value: unknown } {
  let current: unknown = vars;
  for (const seg of segments) {
    if (seg.kind === "prop") {
      if (!isPlainObject(current) || !Object.prototype.hasOwnProperty.call(current, seg.key)) {
        return { found: false, value: undefined };
      }
      current = current[seg.key];
    } else {
      if (!Array.isArray(current)) {
        return { found: false, value: undefined };
      }
      const idx = seg.index < 0 ? current.length + seg.index : seg.index;
      if (idx < 0 || idx >= current.length) {
        return { found: false, value: undefined };
      }
      current = current[idx];
    }
  }
  if (current === undefined) {
    return { found: false, value: undefined };
  }
  return { found: true, value: current };
}

export function resolveVariablePath(
  pathExpr: string,
  vars: Record<string, unknown>,
): { found: boolean; value: unknown } {
  const segments = parseVarPath(pathExpr, "variable path");
  return resolveSegments(segments, vars);
}

// ============================================================================
// Template Interpolation & Safe Built-In Function Evaluator (Zero eval)
// ============================================================================

const MAX_FUNC_NESTING_DEPTH = 6;
const MAX_CONCAT_ARGS = 32;
const FUNC_CALL_HEAD_RE = /^([a-zA-Z_][a-zA-Z0-9_]*)\s*\(([\s\S]*)\)$/;
const NUMBER_LITERAL_RE = /^-?\d+(?:\.\d+)?$/;

function scanTemplateParts(
  template: string,
): Array<{ kind: "text"; value: string } | { kind: "expr"; value: string }> {
  const parts: Array<{ kind: "text"; value: string } | { kind: "expr"; value: string }> = [];
  let cursor = 0;
  let textStart = 0;

  while (cursor < template.length) {
    if (template[cursor] === "$" && template[cursor + 1] === "{") {
      if (cursor > textStart) {
        parts.push({ kind: "text", value: template.slice(textStart, cursor) });
      }
      let pos = cursor + 2;
      let braceDepth = 1;
      let inQuote: "'" | '"' | null = null;
      while (pos < template.length && braceDepth > 0) {
        const ch = template[pos];
        if (inQuote) {
          if (ch === "\\" && pos + 1 < template.length) {
            pos += 2;
            continue;
          }
          if (ch === inQuote) {
            inQuote = null;
          }
          pos += 1;
          continue;
        }
        if (ch === "'" || ch === '"') {
          inQuote = ch;
        } else if (ch === "{") {
          braceDepth += 1;
        } else if (ch === "}") {
          braceDepth -= 1;
          if (braceDepth === 0) break;
        }
        pos += 1;
      }
      if (braceDepth !== 0) {
        throw new Error(`Unterminated template expression in "${template}"`);
      }
      parts.push({ kind: "expr", value: template.slice(cursor + 2, pos) });
      cursor = pos + 1;
      textStart = cursor;
    } else {
      cursor += 1;
    }
  }

  if (textStart < template.length) {
    parts.push({ kind: "text", value: template.slice(textStart) });
  }
  return parts;
}

function splitFunctionArgs(rawArgs: string): string[] {
  const trimmed = rawArgs.trim();
  if (!trimmed) return [];

  const args: string[] = [];
  let start = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  let inQuote: "'" | '"' | null = null;

  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (inQuote) {
      if (ch === "\\" && i + 1 < trimmed.length) {
        i += 1;
        continue;
      }
      if (ch === inQuote) {
        inQuote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      inQuote = ch;
    } else if (ch === "(") {
      parenDepth += 1;
    } else if (ch === ")") {
      parenDepth -= 1;
      if (parenDepth < 0) {
        throw new Error(`Unmatched ")" in function arguments: "${rawArgs}"`);
      }
    } else if (ch === "[") {
      bracketDepth += 1;
    } else if (ch === "]") {
      bracketDepth -= 1;
      if (bracketDepth < 0) {
        throw new Error(`Unmatched "]" in function arguments: "${rawArgs}"`);
      }
    } else if (ch === "," && parenDepth === 0 && bracketDepth === 0) {
      const arg = trimmed.slice(start, i).trim();
      if (!arg) {
        throw new Error(`Empty function argument in "${rawArgs}"`);
      }
      args.push(arg);
      start = i + 1;
    }
  }

  if (inQuote) {
    throw new Error(`Unterminated string literal in function arguments: "${rawArgs}"`);
  }
  if (parenDepth !== 0 || bracketDepth !== 0) {
    throw new Error(`Unbalanced brackets/parentheses in function arguments: "${rawArgs}"`);
  }

  const tail = trimmed.slice(start).trim();
  if (!tail) {
    throw new Error(`Trailing comma in function arguments: "${rawArgs}"`);
  }
  args.push(tail);
  return args;
}

function parseQuotedLiteral(raw: string): { ok: true; value: string } | { ok: false } {
  if (raw.length < 2) return { ok: false };
  const quote = raw[0];
  if ((quote !== "'" && quote !== '"') || raw[raw.length - 1] !== quote) {
    return { ok: false };
  }
  let out = "";
  for (let i = 1; i < raw.length - 1; i += 1) {
    const ch = raw[i];
    if (ch === "\\") {
      if (i + 1 >= raw.length - 1) {
        throw new Error(`Invalid escape sequence in string literal: ${raw}`);
      }
      const next = raw[i + 1];
      if (next === "n") out += "\n";
      else if (next === "r") out += "\r";
      else if (next === "t") out += "\t";
      else out += next;
      i += 1;
      continue;
    }
    if (ch === quote) {
      // Unescaped quote in the middle means this is not a single quoted literal
      return { ok: false };
    }
    out += ch;
  }
  return { ok: true, value: out };
}

function requireExactArity(fnName: string, args: unknown[], expected: number): void {
  if (args.length !== expected) {
    throw new Error(
      `Function ${fnName}() expects exactly ${expected} argument(s), got ${args.length}`,
    );
  }
}

const MAX_RANDOM_INT_SPAN = 0xffff_ffff_ffff; // Node crypto.randomInt requires max - min < 2^48
const MAX_SAFE_DATE_MS = 8.64e15;

function requireSafeIntArg(fnName: string, value: unknown, argIndex: number): number {
  const num =
    typeof value === "number"
      ? value
      : typeof value === "string" && /^-?\d+$/.test(value.trim())
        ? Number.parseInt(value.trim(), 10)
        : Number.NaN;
  if (!Number.isSafeInteger(num)) {
    throw new Error(
      `Function ${fnName}() argument #${argIndex + 1} must be a safe integer (received ${typeof value})`,
    );
  }
  return num;
}

function evaluateBuiltinFunction(
  fnName: string,
  rawArgList: string,
  vars: Record<string, unknown>,
  generatorCtx: GeneratorContext | undefined,
  depth: number,
): unknown {
  if (depth > MAX_FUNC_NESTING_DEPTH) {
    throw new Error(`Function nesting depth exceeds maximum (${MAX_FUNC_NESTING_DEPTH})`);
  }
  const argTokens = splitFunctionArgs(rawArgList);
  const evalArg = (token: string): unknown =>
    evaluateTemplateToken(token, vars, generatorCtx, depth);
  const evalAllArgs = (): unknown[] => argTokens.map(evalArg);

  switch (fnName) {
    case "uuid": {
      requireExactArity(fnName, argTokens, 0);
      return generatorCtx?.uuid ? generatorCtx.uuid() : randomUUID();
    }
    case "timestamp": {
      requireExactArity(fnName, argTokens, 0);
      const now = generatorCtx?.now ?? new Date();
      return Math.floor(now.getTime() / 1000);
    }
    case "timestamp_ms": {
      requireExactArity(fnName, argTokens, 0);
      const now = generatorCtx?.now ?? new Date();
      return now.getTime();
    }
    case "now_iso": {
      requireExactArity(fnName, argTokens, 0);
      const now = generatorCtx?.now ?? new Date();
      return now.toISOString();
    }
    case "timestamp_offset": {
      const args = evalAllArgs();
      requireExactArity(fnName, args, 1);
      const deltaSeconds = requireSafeIntArg(fnName, args[0], 0);
      const now = generatorCtx?.now ?? new Date();
      return Math.floor(now.getTime() / 1000) + deltaSeconds;
    }
    case "timestamp_ms_offset": {
      const args = evalAllArgs();
      requireExactArity(fnName, args, 1);
      const deltaMs = requireSafeIntArg(fnName, args[0], 0);
      const now = generatorCtx?.now ?? new Date();
      return now.getTime() + deltaMs;
    }
    case "now_iso_offset": {
      const args = evalAllArgs();
      requireExactArity(fnName, args, 1);
      const deltaSeconds = requireSafeIntArg(fnName, args[0], 0);
      const now = generatorCtx?.now ?? new Date();
      const targetMs = now.getTime() + deltaSeconds * 1000;
      if (!Number.isFinite(targetMs) || Math.abs(targetMs) > MAX_SAFE_DATE_MS) {
        throw new Error(`Invalid timestamp offset in now_iso_offset(): out of valid Date range`);
      }
      return new Date(targetMs).toISOString();
    }
    case "random_int": {
      const args = evalAllArgs();
      requireExactArity(fnName, args, 2);
      const min = requireSafeIntArg(fnName, args[0], 0);
      const max = requireSafeIntArg(fnName, args[1], 1);
      if (min > max) {
        throw new Error(`Invalid random_int bounds in template expression: random_int(${min}, ${max})`);
      }
      if (max >= Number.MAX_SAFE_INTEGER || max - min >= MAX_RANDOM_INT_SPAN) {
        throw new Error(`Invalid random_int range: span must be smaller than 2^48`);
      }
      if (generatorCtx?.randomInt) {
        return generatorCtx.randomInt(min, max);
      }
      return min === max ? min : cryptoRandomInt(min, max + 1);
    }
    case "concat": {
      const args = evalAllArgs();
      if (args.length < 1 || args.length > MAX_CONCAT_ARGS) {
        throw new Error(
          `Function concat() expects between 1 and ${MAX_CONCAT_ARGS} arguments, got ${args.length}`,
        );
      }
      return args.map(stringifyInterpolatedValue).join("");
    }
    case "lower": {
      const args = evalAllArgs();
      requireExactArity(fnName, args, 1);
      return stringifyInterpolatedValue(args[0]).toLowerCase();
    }
    case "upper": {
      const args = evalAllArgs();
      requireExactArity(fnName, args, 1);
      return stringifyInterpolatedValue(args[0]).toUpperCase();
    }
    case "base64_encode": {
      const args = evalAllArgs();
      requireExactArity(fnName, args, 1);
      return Buffer.from(stringifyInterpolatedValue(args[0]), "utf8").toString("base64");
    }
    case "base64_decode": {
      const args = evalAllArgs();
      requireExactArity(fnName, args, 1);
      return Buffer.from(stringifyInterpolatedValue(args[0]), "base64").toString("utf8");
    }
    case "url_encode": {
      const args = evalAllArgs();
      requireExactArity(fnName, args, 1);
      return encodeURIComponent(stringifyInterpolatedValue(args[0]));
    }
    case "url_decode": {
      const args = evalAllArgs();
      requireExactArity(fnName, args, 1);
      return decodeURIComponent(stringifyInterpolatedValue(args[0]));
    }
    case "md5": {
      const args = evalAllArgs();
      requireExactArity(fnName, args, 1);
      return createHash("md5")
        .update(stringifyInterpolatedValue(args[0]), "utf8")
        .digest("hex");
    }
    case "sha256": {
      const args = evalAllArgs();
      requireExactArity(fnName, args, 1);
      return createHash("sha256")
        .update(stringifyInterpolatedValue(args[0]), "utf8")
        .digest("hex");
    }
    case "sha512": {
      const args = evalAllArgs();
      requireExactArity(fnName, args, 1);
      return createHash("sha512")
        .update(stringifyInterpolatedValue(args[0]), "utf8")
        .digest("hex");
    }
    case "hmac_sha256": {
      const args = evalAllArgs();
      requireExactArity(fnName, args, 2);
      return createHmac("sha256", stringifyInterpolatedValue(args[1]))
        .update(stringifyInterpolatedValue(args[0]), "utf8")
        .digest("hex");
    }
    case "hmac_sha256_base64": {
      const args = evalAllArgs();
      requireExactArity(fnName, args, 2);
      return createHmac("sha256", stringifyInterpolatedValue(args[1]))
        .update(stringifyInterpolatedValue(args[0]), "utf8")
        .digest("base64");
    }
    default:
      throw new Error(`Unsupported function call in template expression: ${fnName}(${rawArgList})`);
  }
}

function evaluateTemplateToken(
  rawExpr: string,
  vars: Record<string, unknown>,
  generatorCtx?: GeneratorContext,
  depth = 0,
): unknown {
  const expr = rawExpr.trim();
  if (!expr) {
    throw new Error("Empty template expression ${}");
  }

  // Literals (only relevant when passed as function arguments, or explicit literals)
  const quoted = parseQuotedLiteral(expr);
  if (quoted.ok) {
    return quoted.value;
  }
  if (depth > 0) {
    if (expr === "true") return true;
    if (expr === "false") return false;
    if (expr === "null") return null;
    if (NUMBER_LITERAL_RE.test(expr)) {
      const num = Number(expr);
      if (Number.isFinite(num)) return num;
    }
  }

  const funcMatch = FUNC_CALL_HEAD_RE.exec(expr);
  if (funcMatch) {
    return evaluateBuiltinFunction(funcMatch[1], funcMatch[2], vars, generatorCtx, depth + 1);
  }

  if (expr.includes("(") || expr.includes(")")) {
    throw new Error(`Unsupported function call in template expression: ${expr}`);
  }

  const segments = parseVarPath(expr, "template interpolation");
  const resolved = resolveSegments(segments, vars);
  if (!resolved.found) {
    throw new Error(`Missing template variable: ${expr}`);
  }
  return resolved.value;
}

function stringifyInterpolatedValue(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === null) return "null";
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}

export function interpolateValue(
  template: unknown,
  vars: Record<string, unknown>,
  generatorCtx?: GeneratorContext,
): unknown {
  if (typeof template === "string") {
    if (!template.includes("${")) {
      return template;
    }
    const parts = scanTemplateParts(template);
    if (parts.length === 1 && parts[0].kind === "expr") {
      return evaluateTemplateToken(parts[0].value, vars, generatorCtx);
    }
    return parts
      .map((part) =>
        part.kind === "text"
          ? part.value
          : stringifyInterpolatedValue(evaluateTemplateToken(part.value, vars, generatorCtx)),
      )
      .join("");
  }

  if (Array.isArray(template)) {
    return template.map((item) => interpolateValue(item, vars, generatorCtx));
  }

  if (isPlainObject(template)) {
    const out: Record<string, unknown> = {};
    for (const [rawKey, rawVal] of Object.entries(template)) {
      const resolvedKey = rawKey.includes("${")
        ? stringifyInterpolatedValue(interpolateValue(rawKey, vars, generatorCtx))
        : rawKey;
      assertSafeKey(resolvedKey, "interpolated object key");
      out[resolvedKey] = interpolateValue(rawVal, vars, generatorCtx);
    }
    return out;
  }

  return template;
}

export function evaluateVariablesInOrder(
  target: Record<string, unknown>,
  entries: Record<string, unknown> | undefined,
  generatorCtx?: GeneratorContext,
): Record<string, unknown> {
  if (!entries) return target;
  for (const [key, rawValue] of Object.entries(entries)) {
    assertSafeKey(key, "variable initialization");
    target[key] = interpolateValue(rawValue, target, generatorCtx);
  }
  return target;
}

// ============================================================================
// Pure TS Safe Condition Tokenizer + Recursive-Descent Parser (Zero eval)
// ============================================================================

type CondToken =
  | { kind: "number"; value: number }
  | { kind: "string"; value: string }
  | { kind: "ident"; value: string }
  | { kind: "op"; value: "==" | "!=" | ">=" | "<=" | ">" | "<" | "!" }
  | { kind: "lparen" }
  | { kind: "rparen" }
  | { kind: "lbracket" }
  | { kind: "rbracket" }
  | { kind: "dot" }
  | { kind: "comma" }
  | { kind: "minus" }
  | { kind: "eof" };

function tokenizeCondition(input: string): CondToken[] {
  const tokens: CondToken[] = [];
  let pos = 0;

  while (pos < input.length) {
    const ch = input[pos];
    if (/\s/.test(ch)) {
      pos += 1;
      continue;
    }

    // Two-char operators
    const two = input.slice(pos, pos + 2);
    if (two === "==" || two === "!=" || two === ">=" || two === "<=") {
      tokens.push({ kind: "op", value: two });
      pos += 2;
      continue;
    }

    // Single-char operators & punctuation
    if (ch === ">" || ch === "<" || ch === "!") {
      tokens.push({ kind: "op", value: ch });
      pos += 1;
      continue;
    }
    if (ch === "(") {
      tokens.push({ kind: "lparen" });
      pos += 1;
      continue;
    }
    if (ch === ")") {
      tokens.push({ kind: "rparen" });
      pos += 1;
      continue;
    }
    if (ch === "[") {
      tokens.push({ kind: "lbracket" });
      pos += 1;
      continue;
    }
    if (ch === "]") {
      tokens.push({ kind: "rbracket" });
      pos += 1;
      continue;
    }
    if (ch === ".") {
      tokens.push({ kind: "dot" });
      pos += 1;
      continue;
    }
    if (ch === ",") {
      tokens.push({ kind: "comma" });
      pos += 1;
      continue;
    }
    if (ch === "-") {
      tokens.push({ kind: "minus" });
      pos += 1;
      continue;
    }

    // String literals
    if (ch === "'" || ch === '"') {
      const quote = ch;
      pos += 1;
      let str = "";
      let closed = false;
      while (pos < input.length) {
        const c = input[pos];
        if (c === "\\" && pos + 1 < input.length) {
          const next = input[pos + 1];
          if (next === "n") str += "\n";
          else if (next === "t") str += "\t";
          else if (next === "r") str += "\r";
          else str += next;
          pos += 2;
          continue;
        }
        if (c === quote) {
          pos += 1;
          closed = true;
          break;
        }
        str += c;
        pos += 1;
      }
      if (!closed) {
        throw new Error(`Unterminated string literal in condition: ${input}`);
      }
      tokens.push({ kind: "string", value: str });
      continue;
    }

    // Numbers
    if (/\d/.test(ch)) {
      const start = pos;
      while (pos < input.length && /\d/.test(input[pos] ?? "")) pos += 1;
      if (input[pos] === "." && /\d/.test(input[pos + 1] ?? "")) {
        pos += 1;
        while (pos < input.length && /\d/.test(input[pos] ?? "")) pos += 1;
      }
      const value = Number(input.slice(start, pos));
      if (!Number.isFinite(value)) {
        throw new Error(`Invalid number literal in condition: ${input}`);
      }
      tokens.push({ kind: "number", value });
      continue;
    }

    // Identifiers / keywords
    if (IDENT_START_RE.test(ch)) {
      const start = pos;
      pos += 1;
      while (pos < input.length && IDENT_CHAR_RE.test(input[pos] ?? "")) pos += 1;
      tokens.push({ kind: "ident", value: input.slice(start, pos) });
      continue;
    }

    throw new Error(`Unexpected token "${ch}" in condition expression: ${input}`);
  }

  tokens.push({ kind: "eof" });
  return tokens;
}

type CompOp =
  | "=="
  | "!="
  | ">"
  | ">="
  | "<"
  | "<="
  | "in"
  | "not_in"
  | "contains"
  | "not_contains";

type CondAst =
  | { kind: "literal"; value: unknown }
  | { kind: "array"; items: CondAst[] }
  | { kind: "varPath"; segments: VarPathSegment[] }
  | { kind: "exists"; segments: VarPathSegment[] }
  | { kind: "not"; expr: CondAst }
  | { kind: "logical"; op: "and" | "or"; left: CondAst; right: CondAst }
  | { kind: "compare"; op: CompOp; left: CondAst; right: CondAst };

class ConditionParser {
  private pos = 0;

  constructor(private readonly tokens: readonly CondToken[]) {}

  private peek(offset = 0): CondToken {
    return this.tokens[this.pos + offset] ?? { kind: "eof" };
  }

  private consume(): CondToken {
    const tok = this.peek();
    if (this.pos < this.tokens.length) this.pos += 1;
    return tok;
  }

  private isIdent(word: string, offset = 0): boolean {
    const tok = this.peek(offset);
    return tok.kind === "ident" && tok.value === word;
  }

  parse(): CondAst {
    const ast = this.parseOr();
    const trailing = this.peek();
    if (trailing.kind !== "eof") {
      throw new Error(`Unexpected trailing token in condition expression: ${JSON.stringify(trailing)}`);
    }
    return ast;
  }

  private parseOr(): CondAst {
    let left = this.parseAnd();
    while (this.isIdent("or")) {
      this.consume();
      const right = this.parseAnd();
      left = { kind: "logical", op: "or", left, right };
    }
    return left;
  }

  private parseAnd(): CondAst {
    let left = this.parseNot();
    while (this.isIdent("and")) {
      this.consume();
      const right = this.parseNot();
      left = { kind: "logical", op: "and", left, right };
    }
    return left;
  }

  private parseNot(): CondAst {
    const tok = this.peek();
    if ((tok.kind === "op" && tok.value === "!") || this.isIdent("not")) {
      this.consume();
      return { kind: "not", expr: this.parseNot() };
    }
    return this.parseComparison();
  }

  private parseComparison(): CondAst {
    // Prefix: exists foo.bar  OR  exists(foo.bar)
    if (this.isIdent("exists")) {
      this.consume();
      if (this.peek().kind === "lparen") {
        this.consume();
        const varNode = this.parseVarPathNode();
        if (this.peek().kind !== "rparen") {
          throw new Error('Expected ")" after exists(<varPath>)');
        }
        this.consume();
        return { kind: "exists", segments: varNode.segments };
      }
      const varNode = this.parseVarPathNode();
      return { kind: "exists", segments: varNode.segments };
    }

    const left = this.parsePrimary();

    // Suffix: foo.bar exists
    if (this.isIdent("exists")) {
      if (left.kind !== "varPath") {
        throw new Error('Suffix "exists" can only be applied to a variable path');
      }
      this.consume();
      return { kind: "exists", segments: left.segments };
    }

    const compOp = this.tryConsumeCompOp();
    if (compOp) {
      const right = this.parsePrimary();
      return { kind: "compare", op: compOp, left, right };
    }

    return left;
  }

  private tryConsumeCompOp(): CompOp | null {
    const tok = this.peek();
    if (
      tok.kind === "op" &&
      (tok.value === "==" ||
        tok.value === "!=" ||
        tok.value === ">" ||
        tok.value === ">=" ||
        tok.value === "<" ||
        tok.value === "<=")
    ) {
      this.consume();
      return tok.value;
    }
    if (this.isIdent("in")) {
      this.consume();
      return "in";
    }
    if (this.isIdent("not_in")) {
      this.consume();
      return "not_in";
    }
    if (this.isIdent("not") && this.isIdent("in", 1)) {
      this.consume();
      this.consume();
      return "not_in";
    }
    if (this.isIdent("contains")) {
      this.consume();
      return "contains";
    }
    if (this.isIdent("not_contains")) {
      this.consume();
      return "not_contains";
    }
    return null;
  }

  private parsePrimary(): CondAst {
    const tok = this.peek();

    if (tok.kind === "lparen") {
      this.consume();
      const inner = this.parseOr();
      if (this.peek().kind !== "rparen") {
        throw new Error('Unclosed "(" in condition expression');
      }
      this.consume();
      return inner;
    }

    if (tok.kind === "lbracket") {
      this.consume();
      const items: CondAst[] = [];
      if (this.peek().kind !== "rbracket") {
        items.push(this.parseOr());
        while (this.peek().kind === "comma") {
          this.consume();
          items.push(this.parseOr());
        }
      }
      if (this.peek().kind !== "rbracket") {
        throw new Error('Unclosed "[" in array literal');
      }
      this.consume();
      return { kind: "array", items };
    }

    if (tok.kind === "string" || tok.kind === "number") {
      this.consume();
      return { kind: "literal", value: tok.value };
    }

    if (tok.kind === "minus") {
      this.consume();
      const numTok = this.peek();
      if (numTok.kind !== "number") {
        throw new Error('Expected number after unary "-" in condition expression');
      }
      this.consume();
      return { kind: "literal", value: -numTok.value };
    }

    if (tok.kind === "ident") {
      if (tok.value === "true") {
        this.consume();
        return { kind: "literal", value: true };
      }
      if (tok.value === "false") {
        this.consume();
        return { kind: "literal", value: false };
      }
      if (tok.value === "null") {
        this.consume();
        return { kind: "literal", value: null };
      }
      return this.parseVarPathNode();
    }

    throw new Error(`Unexpected token in condition expression: ${JSON.stringify(tok)}`);
  }

  private parseVarPathNode(): { kind: "varPath"; segments: VarPathSegment[] } {
    const first = this.peek();
    if (first.kind !== "ident") {
      throw new Error(`Expected variable identifier, got ${JSON.stringify(first)}`);
    }
    this.consume();
    assertSafeKey(first.value, "condition expression");
    const segments: VarPathSegment[] = [{ kind: "prop", key: first.value }];

    while (true) {
      const next = this.peek();
      if (next.kind === "dot") {
        this.consume();
        const propTok = this.peek();
        if (propTok.kind !== "ident") {
          throw new Error('Expected property identifier after "." in condition expression');
        }
        this.consume();
        assertSafeKey(propTok.value, "condition expression");
        segments.push({ kind: "prop", key: propTok.value });
      } else if (next.kind === "lbracket") {
        this.consume();
        const idxTok = this.peek();
        if (idxTok.kind === "string") {
          this.consume();
          assertSafeKey(idxTok.value, "condition expression");
          segments.push({ kind: "prop", key: idxTok.value });
        } else if (idxTok.kind === "number" && Number.isInteger(idxTok.value)) {
          this.consume();
          segments.push({ kind: "index", index: idxTok.value });
        } else if (idxTok.kind === "minus") {
          this.consume();
          const negNum = this.peek();
          if (negNum.kind !== "number" || !Number.isInteger(negNum.value)) {
            throw new Error("Expected integer index inside [...]");
          }
          this.consume();
          segments.push({ kind: "index", index: -negNum.value });
        } else {
          throw new Error("Expected integer index or quoted string key inside [...]");
        }
        if (this.peek().kind !== "rbracket") {
          throw new Error('Expected "]" after subscript in condition expression');
        }
        this.consume();
      } else if (next.kind === "lparen") {
        throw new Error(
          `Function calls are not allowed in condition expressions near "${first.value}(...)"`,
        );
      } else {
        break;
      }
    }

    return { kind: "varPath", segments };
  }
}

function evaluateInOp(left: unknown, right: unknown): boolean {
  if (Array.isArray(right)) {
    return right.some((item) => deepEqual(left, item));
  }
  if (typeof right === "string" && typeof left === "string") {
    return right.includes(left);
  }
  if (isPlainObject(right) && typeof left === "string") {
    return Object.prototype.hasOwnProperty.call(right, left);
  }
  return false;
}

function evaluateContainsOp(left: unknown, right: unknown): boolean {
  if (typeof left === "string" && typeof right === "string") {
    return left.includes(right);
  }
  if (Array.isArray(left)) {
    return left.some((item) => deepEqual(item, right));
  }
  return false;
}

function evaluateAst(node: CondAst, vars: Record<string, unknown>): unknown {
  switch (node.kind) {
    case "literal":
      return node.value;
    case "array":
      return node.items.map((item) => evaluateAst(item, vars));
    case "varPath":
      return resolveSegments(node.segments, vars).value;
    case "exists":
      return resolveSegments(node.segments, vars).found;
    case "not":
      return !evaluateAst(node.expr, vars);
    case "logical": {
      const leftVal = Boolean(evaluateAst(node.left, vars));
      if (node.op === "and") {
        return leftVal ? Boolean(evaluateAst(node.right, vars)) : false;
      }
      return leftVal ? true : Boolean(evaluateAst(node.right, vars));
    }
    case "compare": {
      const left = evaluateAst(node.left, vars);
      const right = evaluateAst(node.right, vars);
      switch (node.op) {
        case "==":
          return deepEqual(left, right);
        case "!=":
          return !deepEqual(left, right);
        case ">":
          if (typeof left === "number" && typeof right === "number") return left > right;
          if (typeof left === "string" && typeof right === "string") return left > right;
          return false;
        case ">=":
          if (typeof left === "number" && typeof right === "number") return left >= right;
          if (typeof left === "string" && typeof right === "string") return left >= right;
          return false;
        case "<":
          if (typeof left === "number" && typeof right === "number") return left < right;
          if (typeof left === "string" && typeof right === "string") return left < right;
          return false;
        case "<=":
          if (typeof left === "number" && typeof right === "number") return left <= right;
          if (typeof left === "string" && typeof right === "string") return left <= right;
          return false;
        case "in":
          return evaluateInOp(left, right);
        case "not_in":
          return !evaluateInOp(left, right);
        case "contains":
          return evaluateContainsOp(left, right);
        case "not_contains":
          if (typeof left === "string" && typeof right === "string") {
            return !left.includes(right);
          }
          if (Array.isArray(left)) {
            return !left.some((item) => deepEqual(item, right));
          }
          return false;
      }
    }
  }
}

export function evaluateCondition(expr: string, vars: Record<string, unknown>): boolean {
  if (typeof expr !== "string" || !expr.trim()) {
    throw new Error("Condition expression cannot be empty");
  }
  const tokens = tokenizeCondition(expr);
  const ast = new ConditionParser(tokens).parse();
  return Boolean(evaluateAst(ast, vars));
}

// ============================================================================
// Pure TS JSONPath Evaluator
// ============================================================================

type JsonPathStep =
  | { kind: "prop"; key: string }
  | { kind: "index"; index: number }
  | { kind: "wildcard" }
  | { kind: "descentProp"; key: string }
  | { kind: "descentWildcard" };

function parseJsonPath(rawExpr: string): JsonPathStep[] {
  const expr = rawExpr.trim();
  if (!expr.startsWith("$")) {
    throw new Error(`JSONPath expression must start with "$": ${rawExpr}`);
  }
  const steps: JsonPathStep[] = [];
  let pos = 1;

  const parseQuotedBracket = (): string => {
    const quote = expr[pos];
    pos += 1;
    let key = "";
    let closed = false;
    while (pos < expr.length) {
      const c = expr[pos];
      if (c === "\\" && pos + 1 < expr.length) {
        key += expr[pos + 1];
        pos += 2;
        continue;
      }
      if (c === quote) {
        pos += 1;
        closed = true;
        break;
      }
      key += c;
      pos += 1;
    }
    if (!closed) {
      throw new Error(`Unterminated string key in JSONPath: ${rawExpr}`);
    }
    return key;
  };

  while (pos < expr.length) {
    if (expr[pos] === "." && expr[pos + 1] === ".") {
      pos += 2;
      if (pos >= expr.length) {
        throw new Error(`Incomplete recursive descent in JSONPath: ${rawExpr}`);
      }
      if (expr[pos] === "*") {
        pos += 1;
        steps.push({ kind: "descentWildcard" });
      } else if (expr[pos] === "[") {
        pos += 1;
        while (pos < expr.length && expr[pos] === " ") pos += 1;
        if (expr[pos] === "'" || expr[pos] === '"') {
          const key = parseQuotedBracket();
          while (pos < expr.length && expr[pos] === " ") pos += 1;
          if (expr[pos] !== "]") {
            throw new Error(`Expected "]" in JSONPath: ${rawExpr}`);
          }
          pos += 1;
          assertSafeKey(key, "JSONPath");
          steps.push({ kind: "descentProp", key });
        } else if (expr[pos] === "*") {
          pos += 1;
          while (pos < expr.length && expr[pos] === " ") pos += 1;
          if (expr[pos] !== "]") {
            throw new Error(`Expected "]" in JSONPath: ${rawExpr}`);
          }
          pos += 1;
          steps.push({ kind: "descentWildcard" });
        } else {
          throw new Error(`Unsupported bracket after ".." in JSONPath: ${rawExpr}`);
        }
      } else {
        const start = pos;
        while (pos < expr.length && expr[pos] !== "." && expr[pos] !== "[" && expr[pos] !== "]") {
          pos += 1;
        }
        const key = expr.slice(start, pos);
        if (!key) {
          throw new Error(`Empty property name after ".." in JSONPath: ${rawExpr}`);
        }
        assertSafeKey(key, "JSONPath");
        steps.push({ kind: "descentProp", key });
      }
    } else if (expr[pos] === ".") {
      pos += 1;
      if (pos >= expr.length) {
        throw new Error(`Trailing "." in JSONPath: ${rawExpr}`);
      }
      if (expr[pos] === "*") {
        pos += 1;
        steps.push({ kind: "wildcard" });
      } else {
        const start = pos;
        while (pos < expr.length && expr[pos] !== "." && expr[pos] !== "[" && expr[pos] !== "]") {
          pos += 1;
        }
        const key = expr.slice(start, pos);
        if (!key) {
          throw new Error(`Empty property name in JSONPath: ${rawExpr}`);
        }
        assertSafeKey(key, "JSONPath");
        steps.push({ kind: "prop", key });
      }
    } else if (expr[pos] === "[") {
      pos += 1;
      while (pos < expr.length && expr[pos] === " ") pos += 1;
      if (expr[pos] === "*") {
        pos += 1;
        while (pos < expr.length && expr[pos] === " ") pos += 1;
        if (expr[pos] !== "]") {
          throw new Error(`Expected "]" after wildcard in JSONPath: ${rawExpr}`);
        }
        pos += 1;
        steps.push({ kind: "wildcard" });
      } else if (expr[pos] === "'" || expr[pos] === '"') {
        const key = parseQuotedBracket();
        while (pos < expr.length && expr[pos] === " ") pos += 1;
        if (expr[pos] !== "]") {
          throw new Error(`Expected "]" after quoted key in JSONPath: ${rawExpr}`);
        }
        pos += 1;
        assertSafeKey(key, "JSONPath");
        steps.push({ kind: "prop", key });
      } else {
        const start = pos;
        if (expr[pos] === "-") pos += 1;
        if (pos >= expr.length || !/\d/.test(expr[pos] ?? "")) {
          throw new Error(`Invalid bracket selector in JSONPath: ${rawExpr}`);
        }
        while (pos < expr.length && /\d/.test(expr[pos] ?? "")) pos += 1;
        const index = Number.parseInt(expr.slice(start, pos), 10);
        while (pos < expr.length && expr[pos] === " ") pos += 1;
        if (expr[pos] !== "]") {
          throw new Error(`Expected "]" after array index in JSONPath: ${rawExpr}`);
        }
        pos += 1;
        steps.push({ kind: "index", index });
      }
    } else {
      throw new Error(`Unexpected character "${expr[pos]}" in JSONPath: ${rawExpr}`);
    }
  }

  return steps;
}

function collectDescentProp(node: unknown, key: string, out: unknown[]): void {
  if (isPlainObject(node)) {
    if (Object.prototype.hasOwnProperty.call(node, key)) {
      out.push(node[key]);
    }
    for (const childVal of Object.values(node)) {
      collectDescentProp(childVal, key, out);
    }
  } else if (Array.isArray(node)) {
    for (const item of node) {
      collectDescentProp(item, key, out);
    }
  }
}

function collectDescentWildcard(node: unknown, out: unknown[]): void {
  if (isPlainObject(node)) {
    for (const childVal of Object.values(node)) {
      out.push(childVal);
      collectDescentWildcard(childVal, out);
    }
  } else if (Array.isArray(node)) {
    for (const item of node) {
      out.push(item);
      collectDescentWildcard(item, out);
    }
  }
}

export function evaluateJsonPath(target: unknown, expression: string): unknown[] {
  const steps = parseJsonPath(expression);
  if (target === undefined) return [];

  let current: unknown[] = [target];
  for (const step of steps) {
    const next: unknown[] = [];
    for (const node of current) {
      if (step.kind === "prop") {
        if (isPlainObject(node) && Object.prototype.hasOwnProperty.call(node, step.key)) {
          next.push(node[step.key]);
        }
      } else if (step.kind === "index") {
        if (Array.isArray(node)) {
          const idx = step.index < 0 ? node.length + step.index : step.index;
          if (idx >= 0 && idx < node.length) {
            next.push(node[idx]);
          }
        }
      } else if (step.kind === "wildcard") {
        if (Array.isArray(node)) {
          for (const item of node) next.push(item);
        } else if (isPlainObject(node)) {
          for (const val of Object.values(node)) next.push(val);
        }
      } else if (step.kind === "descentProp") {
        collectDescentProp(node, step.key, next);
      } else if (step.kind === "descentWildcard") {
        collectDescentWildcard(node, next);
      }
    }
    current = next;
    if (current.length === 0) break;
  }

  return current;
}

// ============================================================================
// Pure TS JSON-Schema Subset Validator
// ============================================================================

function matchesJsonType(value: unknown, expectedType: string): boolean {
  switch (expectedType) {
    case "null":
      return value === null;
    case "boolean":
      return typeof value === "boolean";
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "array":
      return Array.isArray(value);
    case "object":
      return isPlainObject(value);
    default:
      return false;
  }
}

function describeRuntimeType(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

function formatPropertyPath(basePath: string, prop: string): string {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(prop)
    ? `${basePath}.${prop}`
    : `${basePath}[${JSON.stringify(prop)}]`;
}

function validateNodeAgainstSchema(
  data: unknown,
  schema: Record<string, unknown>,
  path: string,
  errors: string[],
): void {
  // OpenAPI 3.0 nullable: true permits null directly
  if (data === null && schema.nullable === true) {
    return;
  }

  // const
  if (Object.prototype.hasOwnProperty.call(schema, "const")) {
    if (!deepEqual(data, schema.const)) {
      errors.push(
        `${path}: expected const ${JSON.stringify(schema.const)}, got ${JSON.stringify(data)}`,
      );
    }
  }

  // enum
  if (Array.isArray(schema.enum)) {
    const matched = schema.enum.some((candidate) => deepEqual(data, candidate));
    if (!matched) {
      errors.push(
        `${path}: expected one of ${JSON.stringify(schema.enum)}, got ${JSON.stringify(data)}`,
      );
    }
  }

  // type (string or string[])
  if (typeof schema.type === "string") {
    if (!matchesJsonType(data, schema.type)) {
      errors.push(
        `${path}: expected type ${schema.type}, got ${describeRuntimeType(data)}`,
      );
    }
  } else if (Array.isArray(schema.type)) {
    const allowed = schema.type.filter((t): t is string => typeof t === "string");
    if (allowed.length > 0 && !allowed.some((t) => matchesJsonType(data, t))) {
      errors.push(
        `${path}: expected type ${allowed.join(" | ")}, got ${describeRuntimeType(data)}`,
      );
    }
  }

  // Numeric constraints
  if (typeof data === "number" && Number.isFinite(data)) {
    if (typeof schema.minimum === "number") {
      if (schema.exclusiveMinimum === true) {
        if (!(data > schema.minimum)) {
          errors.push(`${path}: expected number > ${schema.minimum}, got ${data}`);
        }
      } else if (data < schema.minimum) {
        errors.push(`${path}: expected number >= ${schema.minimum}, got ${data}`);
      }
    }
    if (typeof schema.exclusiveMinimum === "number" && !(data > schema.exclusiveMinimum)) {
      errors.push(`${path}: expected number > ${schema.exclusiveMinimum}, got ${data}`);
    }
    if (typeof schema.maximum === "number") {
      if (schema.exclusiveMaximum === true) {
        if (!(data < schema.maximum)) {
          errors.push(`${path}: expected number < ${schema.maximum}, got ${data}`);
        }
      } else if (data > schema.maximum) {
        errors.push(`${path}: expected number <= ${schema.maximum}, got ${data}`);
      }
    }
    if (typeof schema.exclusiveMaximum === "number" && !(data < schema.exclusiveMaximum)) {
      errors.push(`${path}: expected number < ${schema.exclusiveMaximum}, got ${data}`);
    }
  }

  // String constraints
  if (typeof data === "string") {
    if (typeof schema.minLength === "number" && data.length < schema.minLength) {
      errors.push(
        `${path}: expected string length >= ${schema.minLength}, got ${data.length}`,
      );
    }
    if (typeof schema.maxLength === "number" && data.length > schema.maxLength) {
      errors.push(
        `${path}: expected string length <= ${schema.maxLength}, got ${data.length}`,
      );
    }
    if (typeof schema.pattern === "string") {
      try {
        const regex = new RegExp(schema.pattern);
        if (!regex.test(data)) {
          errors.push(`${path}: string "${data}" does not match pattern /${schema.pattern}/`);
        }
      } catch {
        errors.push(`${path}: invalid schema pattern "${schema.pattern}"`);
      }
    }
  }

  // Array constraints
  if (Array.isArray(data)) {
    if (typeof schema.minItems === "number" && data.length < schema.minItems) {
      errors.push(`${path}: expected array length >= ${schema.minItems}, got ${data.length}`);
    }
    if (typeof schema.maxItems === "number" && data.length > schema.maxItems) {
      errors.push(`${path}: expected array length <= ${schema.maxItems}, got ${data.length}`);
    }
    if (isPlainObject(schema.items)) {
      const itemSchema = schema.items;
      for (let i = 0; i < data.length; i += 1) {
        validateNodeAgainstSchema(data[i], itemSchema, `${path}[${i}]`, errors);
      }
    }
  }

  // Object constraints
  if (isPlainObject(data)) {
    if (Array.isArray(schema.required)) {
      for (const reqKey of schema.required) {
        if (typeof reqKey !== "string") continue;
        if (!Object.prototype.hasOwnProperty.call(data, reqKey) || data[reqKey] === undefined) {
          errors.push(`${path}: missing required property "${reqKey}"`);
        }
      }
    }

    const definedProps = isPlainObject(schema.properties) ? schema.properties : null;
    if (definedProps) {
      for (const [propKey, propSchema] of Object.entries(definedProps)) {
        if (!Object.prototype.hasOwnProperty.call(data, propKey)) continue;
        if (isPlainObject(propSchema)) {
          validateNodeAgainstSchema(
            data[propKey],
            propSchema,
            formatPropertyPath(path, propKey),
            errors,
          );
        }
      }
    }

    if (schema.additionalProperties === false || isPlainObject(schema.additionalProperties)) {
      for (const key of Object.keys(data)) {
        if (definedProps && Object.prototype.hasOwnProperty.call(definedProps, key)) {
          continue;
        }
        const propPath = formatPropertyPath(path, key);
        if (schema.additionalProperties === false) {
          errors.push(`${propPath}: additional property "${key}" is not allowed`);
        } else if (isPlainObject(schema.additionalProperties)) {
          validateNodeAgainstSchema(data[key], schema.additionalProperties, propPath, errors);
        }
      }
    }
  }

  // Combinators: allOf, anyOf, oneOf
  if (Array.isArray(schema.allOf)) {
    for (const sub of schema.allOf) {
      if (isPlainObject(sub)) {
        validateNodeAgainstSchema(data, sub, path, errors);
      }
    }
  }

  if (Array.isArray(schema.anyOf)) {
    const subSchemas = schema.anyOf.filter(isPlainObject);
    if (subSchemas.length > 0) {
      const anyMatched = subSchemas.some((sub) => {
        const subErrors: string[] = [];
        validateNodeAgainstSchema(data, sub, path, subErrors);
        return subErrors.length === 0;
      });
      if (!anyMatched) {
        errors.push(`${path}: value failed to match anyOf schemas`);
      }
    }
  }

  if (Array.isArray(schema.oneOf)) {
    const subSchemas = schema.oneOf.filter(isPlainObject);
    if (subSchemas.length > 0) {
      let matchCount = 0;
      for (const sub of subSchemas) {
        const subErrors: string[] = [];
        validateNodeAgainstSchema(data, sub, path, subErrors);
        if (subErrors.length === 0) matchCount += 1;
      }
      if (matchCount === 0) {
        errors.push(`${path}: value failed to match any oneOf schema`);
      } else if (matchCount > 1) {
        errors.push(`${path}: value matched ${matchCount} oneOf schemas, expected exactly 1`);
      }
    }
  }
}

export function validateJsonSchemaSubset(
  data: unknown,
  schema: Record<string, unknown>,
): { valid: boolean; errors: string[] } {
  const errors: string[] = [];
  validateNodeAgainstSchema(data, schema, "$", errors);
  return { valid: errors.length === 0, errors };
}
