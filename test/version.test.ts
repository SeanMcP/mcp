import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { fileURLToPath } from "node:url";

const execFileAsync = promisify(execFile);
const projectRoot = fileURLToPath(new URL("../", import.meta.url));

test("mcp --version reports the package version", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "mcp-version-test-"));
  try {
    const fixtureRoot = join(tempDir, "project");
    await Promise.all([
      cp(join(projectRoot, "src"), join(fixtureRoot, "src"), {
        recursive: true,
      }),
      cp(join(projectRoot, "package.json"), join(fixtureRoot, "package.json")),
    ]);
    const packagePath = join(fixtureRoot, "package.json");
    const packageJson = JSON.parse(await readFile(packagePath, "utf8")) as {
      version: string;
    };
    packageJson.version = "9.8.7-test";
    await writeFile(packagePath, `${JSON.stringify(packageJson, null, 2)}\n`);

    const { stdout } = await execFileAsync(
      process.execPath,
      [join(fixtureRoot, "src", "cli.ts"), "--version"],
      { cwd: fixtureRoot },
    );
    assert.equal(stdout.trim(), "mcp 9.8.7-test");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});
