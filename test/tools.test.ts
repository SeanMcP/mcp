import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  bashTool,
  editTool,
  globTool,
  grepTool,
  readTool,
  shouldCheckSafety,
  writeTool,
} from "../src/tools/builtins.ts";

describe("built-in tools", () => {
  it("supports write, read, edit, glob, grep, and bash", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "mcp-tools-test-"));
    const ctx = { cwd, skills: [] };
    try {
      const writeRes = await writeTool.execute(
        { path: "src/hello.txt", content: "line one\nhello world\nline three" },
        ctx,
      );
      assert.equal(writeRes.isError, undefined);

      const readRes = await readTool.execute(
        { path: "src/hello.txt", startLine: 2, endLine: 2 },
        ctx,
      );
      assert.match(readRes.output, /2: hello world/);

      const editRes = await editTool.execute(
        { path: "src/hello.txt", target: "hello world", replacement: "hi mcp" },
        ctx,
      );
      assert.equal(editRes.isError, undefined);

      const globRes = await globTool.execute({ pattern: "src/**/*.txt" }, ctx);
      assert.equal(globRes.output.trim(), "src/hello.txt");

      const grepRes = await grepTool.execute({ pattern: "hi mcp" }, ctx);
      assert.match(grepRes.output, /src\/hello\.txt:2: hi mcp/);

      const bashRes = await bashTool.execute({ command: "echo ok" }, ctx);
      assert.equal(bashRes.isError, false);
      assert.match(bashRes.output, /ok/);

      // Safety checks: bash always checked, write inside cwd not checked, write outside cwd checked
      assert.equal(shouldCheckSafety(bashTool, { command: "ls" }, ctx), true);
      assert.equal(
        shouldCheckSafety(writeTool, { path: "src/hello.txt" }, ctx),
        false,
      );
      assert.equal(
        shouldCheckSafety(writeTool, { path: "/etc/hosts" }, ctx),
        true,
      );
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("expands ~ to the home directory in file paths", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "mcp-tools-test-"));
    const ctx = { cwd, skills: [] };
    try {
      assert.equal(shouldCheckSafety(writeTool, { path: "~/.zshrc" }, ctx), true);
      assert.equal(shouldCheckSafety(editTool, { path: "~" }, ctx), true);

      const readRes = await readTool.execute({ path: "~/" + "missing-mcp-file" }, ctx);
      assert.match(readRes.output, new RegExp(join(homedir(), "missing-mcp-file")));
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("checks writes through symlinks that point outside the workspace", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "mcp-tools-test-"));
    const outside = await mkdtemp(join(tmpdir(), "mcp-outside-"));
    const ctx = { cwd, skills: [] };
    try {
      await symlink(join(outside, "target.txt"), join(cwd, "file-link"));
      await symlink(outside, join(cwd, "dir-link"));
      await mkdir(join(cwd, "real-dir"));

      assert.equal(shouldCheckSafety(writeTool, { path: "file-link" }, ctx), true);
      assert.equal(shouldCheckSafety(editTool, { path: "dir-link/new.txt" }, ctx), true);
      assert.equal(shouldCheckSafety(writeTool, { path: "real-dir/new/deep.txt" }, ctx), false);
    } finally {
      await rm(cwd, { recursive: true, force: true });
      await rm(outside, { recursive: true, force: true });
    }
  });

  it("checks reads and searches of secret files", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "mcp-tools-test-"));
    const ctx = { cwd, skills: [] };
    try {
      await symlink(join(homedir(), ".ssh", "id_ed25519"), join(cwd, "innocent.txt"));

      assert.equal(shouldCheckSafety(readTool, { path: "~/.ssh/id_rsa" }, ctx), true);
      assert.equal(shouldCheckSafety(readTool, { path: ".env" }, ctx), true);
      assert.equal(shouldCheckSafety(readTool, { path: "~/.agents/auth.json" }, ctx), true);
      assert.equal(shouldCheckSafety(readTool, { path: "innocent.txt" }, ctx), true);
      assert.equal(shouldCheckSafety(grepTool, { pattern: "x", dir: "~/.aws" }, ctx), true);
      assert.equal(shouldCheckSafety(readTool, { path: "src/env.ts" }, ctx), false);
      assert.equal(shouldCheckSafety(readTool, { path: "/etc/hosts" }, ctx), false);
      assert.equal(shouldCheckSafety(grepTool, { pattern: "x" }, ctx), false);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("stops a timed-out command and the processes it started", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "mcp-tools-test-"));
    try {
      const started = Date.now();
      const res = await bashTool.execute(
        { command: "(sleep 5); echo never", timeoutMs: 1000 },
        { cwd, skills: [] },
      );
      assert.ok(Date.now() - started < 3000, "should not wait for the child to finish");
      assert.equal(res.isError, true);
      assert.match(res.output, /timed out/);
      assert.doesNotMatch(res.output, /never/);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("skips gitignored and deleted files in glob and grep", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "mcp-tools-test-"));
    const ctx = { cwd, skills: [] };
    try {
      execFileSync("git", ["init", "-q"], { cwd });
      await writeFile(join(cwd, ".gitignore"), "generated/\n");
      await mkdir(join(cwd, "generated"));
      await writeFile(join(cwd, "generated", "out.ts"), "needle");
      await writeFile(join(cwd, "tracked.ts"), "needle");
      await writeFile(join(cwd, "deleted.ts"), "needle");
      execFileSync("git", ["add", "."], { cwd });
      await rm(join(cwd, "deleted.ts"));
      await writeFile(join(cwd, "untracked.ts"), "needle");

      const globRes = await globTool.execute({ pattern: "**/*.ts" }, ctx);
      assert.equal(globRes.output, "tracked.ts\nuntracked.ts");

      const grepRes = await grepTool.execute({ pattern: "needle" }, ctx);
      assert.equal(grepRes.output, "tracked.ts:1: needle\nuntracked.ts:1: needle");

      const ignoredRes = await grepTool.execute({ pattern: "needle", dir: "generated" }, ctx);
      assert.equal(ignoredRes.output, "generated/out.ts:1: needle");
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("keeps the start and end of very long command output", async () => {
    const res = await bashTool.execute(
      { command: "awk 'BEGIN { for (i = 1; i <= 1000000; i++) print i }'" },
      { cwd: tmpdir(), skills: [] },
    );
    assert.match(res.output, /^1\n2\n3\n/);
    assert.match(res.output, /\[truncated \d+ chars\]/);
    assert.match(res.output, /999999\n1000000\n\[exit code: 0\]$/);
  });
});
