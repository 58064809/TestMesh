import { spawnSync } from "node:child_process";
import console from "node:console";
import process from "node:process";
import { fileURLToPath, URL } from "node:url";

const args = process.argv.slice(2);
const postgres = args.includes("--requirement-postgres");
if (args.some((arg) => arg !== "--requirement-postgres")) {
  console.error("Usage: npm run verify:delivery -- [--requirement-postgres]");
  process.exit(2);
}
if (postgres && !process.env.PG_LOCAL_PASSWORD) {
  console.error("Requirement PostgreSQL verification requires PG_LOCAL_PASSWORD.");
  process.exit(2);
}
const npm = process.env.npm_execpath;
if (!npm) {
  console.error("Run this gate with npm run verify:delivery.");
  process.exit(2);
}

const cwd = fileURLToPath(new URL("../", import.meta.url));
const env = { ...process.env, ...(postgres ? { TEST_RA_COMPUTATION_PG: "1" } : {}) };
const checks = ["lint", "test", "build"];
if (postgres) checks.push("test:ra:postgres");

for (const check of checks) {
  console.log(`[delivery] npm run ${check}`);
  const result = spawnSync(process.execPath, [npm, "run", check], { cwd, env, stdio: "inherit" });
  if (result.status !== 0) {
    console.error(`[delivery] ${check} failed`, result.error?.message ?? result.signal ?? result.status);
    process.exit(result.status || 1);
  }
}
