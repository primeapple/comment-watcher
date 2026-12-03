import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { promisify } from "node:util";

const exec = promisify(execFile);
const root = new URL("../", import.meta.url);

test("package ships its declared extension without tests or development files", async () => {
  const manifest = JSON.parse(
    await readFile(new URL("package.json", root), "utf8"),
  );
  const { stdout } = await exec(
    "npm",
    ["pack", "--dry-run", "--json", "--ignore-scripts"],
    { cwd: root },
  );
  const [{ files }]: { files: { path: string }[] }[] = JSON.parse(stdout);
  const paths = files.map((file) => file.path);

  assert.deepEqual(manifest.pi.extensions, ["./src/index.ts"]);
  assert.deepEqual(paths.sort(), [
    "LICENSE",
    "README.md",
    "docs/spec.md",
    "package.json",
    "src/comments.ts",
    "src/files.ts",
    "src/index.ts",
    "src/prompt.ts",
  ]);
});
