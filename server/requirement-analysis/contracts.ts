import { createHash } from "node:crypto";
import { fromMarkdown } from "mdast-util-from-markdown";
import { toString as markdownText } from "mdast-util-to-string";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { parseOpenApi, parseOpenApiDocument } from "../openapi.js";
import type { SourceFile } from "./sources.js";

const entry = z.object({ kind: z.enum(["operation", "schema", "field", "tool", "output_example", "review_signal"]), name: z.string(), pointer: z.string(), value: z.json() }).strict();
export const RequirementContractAssetSchema = z.object({ sourceFileId: z.string(), filename: z.string(), sha256: z.string(),
  format: z.enum(["openapi", "tool_registry", "json_schema", "prompt_example"]), entries: z.array(entry),
}).strict();
type Asset = z.infer<typeof RequirementContractAssetSchema>;
type Entry = Asset["entries"][number];

const object = (value: unknown): Record<string, unknown> | undefined => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const pointerPart = (key: string) => key.replaceAll("~", "~0").replaceAll("/", "~1");

function collectSchema(entries: Entry[], path: string, name: string, schema: unknown) {
  if (!object(schema) && typeof schema !== "boolean") return;
  entries.push({ kind: "schema", name, pointer: path, value: z.json().parse(schema) });
  const stack = [{ schema, path }];
  while (stack.length) {
    const current = stack.pop()!;
    const node = object(current.schema);
    if (!node) continue;
    for (const [field, definition] of Object.entries(object(node.properties) ?? {})) {
      const fieldPath = `${current.path}/properties/${pointerPart(field)}`;
      entries.push({ kind: "field", name: field, pointer: fieldPath,
        value: { requiredByParent: Array.isArray(node.required) && node.required.includes(field), schema: z.json().parse(definition) } });
      stack.push({ path: fieldPath, schema: definition });
    }
    for (const keyword of ["oneOf", "anyOf", "allOf", "prefixItems"]) {
      const alternatives = node[keyword];
      if (Array.isArray(alternatives)) alternatives.forEach((child, i) => stack.push({ path: `${current.path}/${keyword}/${i}`, schema: child }));
    }
    for (const keyword of ["items", "if", "then", "else"]) if (object(node[keyword])) stack.push({ path: `${current.path}/${keyword}`, schema: node[keyword] });
    for (const keyword of ["$defs", "definitions", "patternProperties", "dependentSchemas"]) {
      for (const [key, child] of Object.entries(object(node[keyword]) ?? {})) stack.push({ path: `${current.path}/${keyword}/${pointerPart(key)}`, schema: child });
    }
    const conditions = ["oneOf", "anyOf", "allOf", "if", "dependentRequired", "dependentSchemas", "$ref", "$dynamicRef"];
    const description = typeof node.description === "string" ? node.description : "";
    const discriminants = Object.values(object(node.properties) ?? {}).flatMap((property) => {
      const values = object(property)?.enum;
      return Array.isArray(values) ? values.filter((value): value is string => typeof value === "string") : [];
    }).filter((value) => description.includes(value));
    if (discriminants.length >= 2 && !conditions.some((keyword) => keyword in node)) entries.push({
      kind: "review_signal", name: `${name} 的文字条件`, pointer: `${current.path}/description`, value: { description, discriminants: [...new Set(discriminants)] },
    });
  }
}

const schemaType = /^(?:object|array|string|number|integer|boolean|null)$/;
function isSchemaDefinition(value: unknown): boolean {
  const node = object(value);
  if (!node) return false;
  if (typeof node.$schema === "string" || typeof node.$ref === "string" || "const" in node) return true;
  if (["enum", "oneOf", "anyOf", "allOf"].some((key) => Array.isArray(node[key]))) return true;
  const types = Array.isArray(node.type) ? node.type : [node.type];
  return types.length > 0 && types.every((type) => typeof type === "string" && schemaType.test(type));
}

function isFormalJsonSchema(value: Record<string, unknown>, schemaHeading: boolean): boolean {
  if (typeof value.$schema === "string" || (schemaHeading && isSchemaDefinition(value))) return true;
  if (value.type === "array" && isSchemaDefinition(value.items)) return true;
  const props = object(value.properties);
  return !!props && (value.type === undefined || value.type === "object") && Object.values(props).some(isSchemaDefinition);
}

function schemaDirection(title: string) {
  // “返回参数” and “response parameters” describe outputs despite the generic parameter label.
  if (/输出|出参|响应|返回|output|response|returns?/i.test(title)) return "输出";
  if (/输入|入参|参数|请求|input|param|request|args|arguments/i.test(title)) return "输入";
  return undefined;
}

function extractHeadingToolName(headings: string[]): string | undefined {
  for (let i = headings.length - 1; i >= 0; i -= 1) {
    const explicit = headings[i].match(/(?:工具(?:名(?:称)?)?|tool(?:\s+name)?)\s*[:：]?\s+([a-z][\w.-]*)/i)?.[1];
    const token = explicit ?? headings[i].match(/\b([a-z][a-z0-9]*(?:_[a-z0-9]+)+)\b/i)?.[1];
    if (token && !/^(?:(?:input|output|request|response|json|tool)_)?(?:schema|parameters?|example|registry|name)$/i.test(token)) return token;
  }
  return undefined;
}

type MarkdownBlock = ReturnType<typeof fromMarkdown>["children"][number];

function* markdownContractBlocks(nodes: MarkdownBlock[], parents: string[] = []): Generator<{
  lang: string; body: string; pointer: string; headings: string[];
}> {
  const headings = [...parents];
  let label = "";
  for (const node of nodes) {
    if (node.type === "heading") {
      headings.length = node.depth - 1;
      headings.push(markdownText(node).trim());
    } else if (node.type === "paragraph") {
      const lastLine = markdownText(node).trim().split(/\r?\n/).at(-1) ?? "";
      label = /^(?:【.*】|.{1,60}[:：])$/.test(lastLine) || node.children[0]?.type === "strong" ? lastLine : "";
      continue;
    } else if (node.type === "code" && node.lang && /^(json|ya?ml)$/i.test(node.lang) && node.position) {
      yield {
        lang: node.lang.toLowerCase(),
        body: node.value,
        pointer: "L" + node.position.start.line,
        headings: [...headings, label].filter(Boolean),
      };
    } else if (node.type === "list" || node.type === "listItem" || node.type === "blockquote") {
      yield* markdownContractBlocks(node.children, headings);
    }
    label = "";
  }
}

function collectMarkdownContracts(text: string, filename: string, entries: Entry[]): Asset["format"] {
  const frontmatter = text.match(/^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/);
  let frontmatterTool: string | undefined;
  if (frontmatter) {
    try {
      const name = object(parseYaml(frontmatter[1]))?.name;
      if (typeof name === "string" && /^[\w.-]+$/.test(name)) frontmatterTool = name;
    } catch (error) {
      entries.push({ kind: "review_signal", name: filename + " 元数据解析失败", pointer: "L1", value: { error: String(error) } });
    }
    // Preserve source line positions while keeping YAML out of the Markdown heading tree.
    text = frontmatter[0].replace(/[^\n]/g, "") + text.slice(frontmatter[0].length);
  }
  const tools = new Set<string>();
  for (const { lang, body, pointer, headings } of markdownContractBlocks(fromMarkdown(text).children)) {
    const title = headings.at(-1) ?? filename;
    const path = [...headings].reverse();
    const direction = path.map(schemaDirection).find(Boolean);
    const schemaHeading = !!direction || path.some((heading) => /schema|契约/i.test(heading));
    const example = /示例|样例|例子|example|sample/i.test(title);
    let parsed: unknown;
    try {
      parsed = lang === "json" ? JSON.parse(body) : parseYaml(body);
    } catch (error) {
      if (schemaHeading) entries.push({ kind: "review_signal", name: title + " 契约代码块解析失败", pointer, value: { error: String(error), lang } });
      continue;
    }
    const schema = object(parsed);
    if (example || !schema || !isFormalJsonSchema(schema, schemaHeading)) {
      if (direction === "输出") entries.push({ kind: "output_example", name: title, pointer, value: z.json().parse(parsed) });
      continue;
    }
    const toolName = frontmatterTool ?? extractHeadingToolName(headings);
    if (toolName && !tools.has(toolName)) {
      tools.add(toolName);
      entries.push({ kind: "tool", name: toolName, pointer, value: { name: toolName, source: filename } });
    }
    const key = direction === "输入" ? "parameters" : direction === "输出" ? "response" : "schema";
    collectSchema(entries, pointer + "/" + key, toolName ? toolName + " " + (direction ?? "Schema") : title, schema);
  }
  if (tools.size) return "tool_registry";
  return entries.some((item) => item.kind === "schema") ? "json_schema" : "prompt_example";
}

export function collectRequirementContracts(sources: readonly SourceFile[]): Asset[] {
  return sources.flatMap((source): Asset[] => {
    const text = source.buffer.toString("utf8");
    const filename = source.name;
    const metadata = { sourceFileId: source.id, filename, sha256: createHash("sha256").update(source.buffer).digest("hex") };
    const entries: Entry[] = [];
    if (/\.(json|ya?ml)$/i.test(filename) && (/(?:^|[\n{,])\s*["']?openapi["']?\s*:/m.test(text) || /(?:^|[.-])openapi\.(?:json|ya?ml)$/i.test(filename))) {
      const document = parseOpenApiDocument(text);
      for (const operation of parseOpenApi(text).operations) {
        const method = operation.method.toLowerCase();
        const pathItem = object(object(document.paths)?.[operation.path]);
        const pointer = `#/paths/${pointerPart(operation.path)}/${method}`;
        entries.push({ kind: "operation", name: operation.operationId, pointer,
          value: { method: operation.method, path: operation.path, pathParameters: z.json().parse(pathItem?.parameters ?? []), operation: z.json().parse(pathItem?.[method]) } });
      }
      for (const [name, schema] of Object.entries(object(object(document.components)?.schemas) ?? {})) collectSchema(entries, `#/components/schemas/${pointerPart(name)}`, name, schema);
      return [{ ...metadata, format: "openapi", entries }];
    }
    if (/\.json$/i.test(filename)) {
      let value: Record<string, unknown> | undefined;
      try { value = object(JSON.parse(text)); }
      catch (error) {
        if (/(?:^|[-_.])(?:tool[-_]registry|.*\.schema)\.json$/i.test(filename)) throw new Error(`${filename} 不是有效 JSON 契约`, { cause: error });
        return [];
      }
      if (value && Array.isArray(value.tools)) {
        for (const [index, candidate] of value.tools.entries()) {
          const tool = object(candidate);
          if (!tool || typeof tool.name !== "string" || !object(tool.parameters)) throw new Error(`${filename} 的 tools[${index}] 缺少有效 name 或 parameters`);
          const pointer = `#/tools/${index}`;
          entries.push({ kind: "tool", name: tool.name, pointer, value: z.json().parse(tool) });
          collectSchema(entries, `${pointer}/parameters`, `${tool.name} 输入`, tool.parameters);
          for (const key of ["response_schema", "output_schema", "returns", "response"]) collectSchema(entries, `${pointer}/${key}`, `${tool.name} 输出`, tool[key]);
        }
        return [{ ...metadata, format: "tool_registry", entries }];
      }
      if (value && (typeof value.$schema === "string" || /\.schema\.json$/i.test(filename))) {
        collectSchema(entries, "#", filename, value);
        return [{ ...metadata, format: "json_schema", entries }];
      }
    }
    if (/\.md$/i.test(filename)) {
      const format = collectMarkdownContracts(text, filename, entries);
      return entries.length ? [{ ...metadata, format, entries }] : [];
    }
    return [];
  });
}
