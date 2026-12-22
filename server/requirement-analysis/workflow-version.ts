import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { extname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

// Fingerprint the deployed code and prompts, including uncommitted local builds.
// The selected extraction package and its dynamic response schema also have individual hashes.
const root = fileURLToPath(new URL("./", import.meta.url));
const extension = extname(fileURLToPath(import.meta.url));
const codeFiles = readdirSync(root).filter((file) => file.endsWith(extension) && !file.endsWith(".d.ts"));
const files = [
  ...codeFiles.map((file) => join(root, file)),
  ...readdirSync(join(root, "skills"), { recursive: true, encoding: "utf8" })
    .filter((file) => /\.(md|yaml|json)$/i.test(file)).map((file) => join(root, "skills", file)),
  ...["registry", "rules"].map((file) => join(root, "../prompt-engineering", file + extension)),
].sort();
const hash = createHash("sha256");
for (const file of files) {
  hash.update(relative(root, file).replaceAll("\\", "/")).update("\0")
    .update(createHash("sha256").update(readFileSync(file)).digest());
}
export const requirementWorkflowSha256 = hash.digest("hex");
