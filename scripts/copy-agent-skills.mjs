import { cpSync, mkdirSync } from "node:fs";
import { URL } from "node:url";

// tsc emits JavaScript only; Deep Agents reads these skill files at runtime.
for (const stage of ["requirement-analysis", "test-design", "failure-triage"]) {
  const target = new URL(`../dist/server/${stage}/skills/`, import.meta.url);
  mkdirSync(target, { recursive: true });
  cpSync(new URL(`../server/${stage}/skills/`, import.meta.url), target, { recursive: true });
}
