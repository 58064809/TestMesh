import { createHash } from "node:crypto";

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.entries(value as Record<string, unknown>)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(",")}}`;
  return JSON.stringify(value) ?? "null";
}

export function contentSha256(value: unknown) {
  return createHash("sha256").update(canonical(value)).digest("hex");
}

export class StaleAssetRevisionError extends Error {
  constructor(message = "候选内容已在你打开页面后发生变化，请刷新并重新审核") { super(message); this.name = "StaleAssetRevisionError"; }
}

