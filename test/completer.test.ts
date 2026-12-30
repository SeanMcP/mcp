import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { PassThrough } from "node:stream";
import { describe, it } from "node:test";
import { createDefaultCommandRegistry } from "../src/commands/index.ts";
import {
  createAtCompleter,
  getSlashCompletions,
} from "../src/ui/completer.ts";
import {
  createInteractivePrompt,
  type InteractivePromptOptions,
  type PromptResult,
} from "../src/ui/input.ts";

/** Reads one submitted prompt, then stops the prompt like the old one-shot reader did. */
async function readOnce(options: InteractivePromptOptions): Promise<PromptResult> {
  const prompt = createInteractivePrompt(options);
  const result = await prompt.read();
  prompt.stop();
  return result;
}

describe("@ tab completion", () => {
  it("completes files, directories, hidden files, and ignores lines without @", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "mcp-completer-test-"));
    try {
      await mkdir(join(cwd, "src", "ui"), { recursive: true });
      await mkdir(join(cwd, "node_modules", "pkg"), { recursive: true });
      await mkdir(join(cwd, ".git"), { recursive: true });
      await writeFile(join(cwd, "SESSION_2026-12-29.md"), "# session\n");
      await writeFile(join(cwd, ".env.local"), "KEY=val\n");
      await writeFile(join(cwd, "src", "cli.ts"), "console.log('hi');\n");
      await writeFile(join(cwd, "src", "ui", "terminal.ts"), "");

      const completer = createAtCompleter(cwd);

      // No @ mention -> no completions
      assert.deepEqual(await completer("read SESSION"), [[], "read SESSION"]);

      // Single file match appends trailing space
      assert.deepEqual(await completer("read @SES"), [
        ["@SESSION_2026-12-29.md "],
        "@SES",
      ]);

      // Directory match keeps trailing slash (no space) for further drilling
      assert.deepEqual(await completer("@s"), [["@src/"], "@s"]);

      // Drilling inside directory
      assert.deepEqual(await completer("inspect @src/"), [
        ["@src/ui/", "@src/cli.ts"],
        "@src/",
      ]);

      // Hidden files excluded unless prefix starts with "."
      const rootAll = await completer("@");
      assert.deepEqual(rootAll, [["@src/", "@SESSION_2026-12-29.md"], "@"]);

      const hidden = await completer("@.");
      assert.deepEqual(hidden, [["@.env.local "], "@."]);

      // Traversal outside cwd returns empty
      assert.deepEqual(await completer("@../"), [[], "@../"]);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("integrates with node:readline/promises Tab completion", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "mcp-rl-completer-test-"));
    try {
      await mkdir(join(cwd, "src"), { recursive: true });
      await writeFile(join(cwd, "SESSION_2026-12-29.md"), "# session\n");
      await writeFile(join(cwd, "src", "cli.ts"), "");

      const input = new PassThrough();
      const output = new PassThrough();
      const rl = createInterface({
        input,
        output,
        terminal: true,
        completer: createAtCompleter(cwd),
      });

      const answerPromise = rl.question("> ");
      input.write("read @SES");
      await new Promise((r) => setTimeout(r, 20));
      input.write("\t");
      await new Promise((r) => setTimeout(r, 30));
      input.write("\n");

      const answer = await answerPromise;
      rl.close();
      assert.equal(answer, "read @SESSION_2026-12-29.md ");
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("completes profile names and model IDs for /profile and /model commands", async () => {
    const commands = createDefaultCommandRegistry();
    const models = [
      "anthropic/claude-sonnet-4",
      "google/gemini-2.5-flash",
      "google/gemini-2.5-flash-lite",
      "google/gemini-2.5-pro",
    ];
    const completer = createAtCompleter(process.cwd(), commands, {
      getModels: async () => models,
      getProfiles: () => ["default", "google", "hybrid"],
    });

    // /profile <tab> merges subcommands and configured profiles
    assert.deepEqual(await completer("/profile "), [
      ["setup ", "edit", "default", "google", "hybrid"],
      "",
    ]);
    assert.deepEqual(await completer("/profile h"), [["hybrid"], "h"]);
    assert.deepEqual(await completer("/p g"), [["google"], "g"]);
    assert.deepEqual(await completer("/profile setup g"), [["google"], "g"]);

    // /model <model-id>
    assert.deepEqual(await completer("/model google/gemini-2.5-p"), [
      ["google/gemini-2.5-pro"],
      "google/gemini-2.5-p",
    ]);
  });

  it("completes / commands, aliases, and subcommands via getSlashCompletions and createAtCompleter", async () => {
    const commands = createDefaultCommandRegistry();

    const all = getSlashCompletions(commands, "/");
    assert.ok(all.items.some((i) => i.label.startsWith("/help")));
    assert.ok(all.items.some((i) => i.label.startsWith("/memory")));
    assert.ok(all.items.some((i) => i.label.startsWith("/reload")));

    // Prefix & alias matching
    const reMatch = getSlashCompletions(commands, "/re");
    assert.deepEqual(
      reMatch.items.map((i) => i.insertText),
      ["/remember ", "/resume ", "/reload"],
    );

    const aliasMatch = getSlashCompletions(commands, "/q");
    assert.deepEqual(
      aliasMatch.items.map((i) => i.insertText),
      ["/quick ", "/exit"],
    );

    // Subcommand completion for /memory and /safety
    const memSubs = getSlashCompletions(commands, "/memory ");
    assert.deepEqual(
      memSubs.items.map((i) => i.insertText),
      ["list", "clear", "modify "],
    );

    const safetySub = getSlashCompletions(commands, "/safety mo");
    assert.deepEqual(
      safetySub.items.map((i) => i.insertText),
      ["model "],
    );

    // Unified completer delegates `/...` to slash completions
    const completer = createAtCompleter(process.cwd(), commands);
    assert.deepEqual(await completer("/mem l"), [["list"], "l"]);
    assert.deepEqual(await completer("/he"), [["/help"], "/he"]);
  });

  it("renders live / command preview, cycles with Up/Down, and completes with Tab", async () => {
    const commands = createDefaultCommandRegistry();
    const input = new PassThrough();
    const chunks: string[] = [];
    const output = new PassThrough() as PassThrough & {
      columns?: number;
      isTTY?: boolean;
    };
    output.columns = 100;
    output.isTTY = false;
    output.on("data", (d) => chunks.push(d.toString("utf8")));

    const promptPromise = readOnce({
      prompt: "› ",
      input,
      output,
      completer: createAtCompleter(process.cwd(), commands),
      suggest: (line) => getSlashCompletions(commands, line),
      color: false,
    });

    // Typing "/re" should immediately render /remember, /resume, and /reload previews
    input.write("/re");
    await new Promise((r) => setTimeout(r, 20));
    const previewOutput = chunks.join("");
    assert.match(previewOutput, /\/remember <text>/);
    assert.match(previewOutput, /\/resume <id\|latest\|recent>/);
    assert.match(previewOutput, /\/reload/);

    // Down arrow twice moves selection from /remember -> /resume -> /reload, Tab inserts /reload
    input.write("\x1b[B");
    await new Promise((r) => setTimeout(r, 15));
    input.write("\x1b[B");
    await new Promise((r) => setTimeout(r, 15));
    input.write("\t");
    await new Promise((r) => setTimeout(r, 15));
    input.write("\r");

    const res = await promptPromise;
    assert.equal(res.text, "/reload");
  });

  it("registers /<skill-name> commands with full Tab completion and runs SKILL.md", async () => {
    const root = await mkdtemp(join(tmpdir(), "mcp-skill-cmd-test-"));
    try {
      const skillFile = join(root, "SKILL.md");
      await writeFile(skillFile, "# Grug Review\nKeep it simple.\n", "utf8");
      await writeFile(join(root, "notes.txt"), "hi", "utf8");

      const commands = createDefaultCommandRegistry([
        {
          name: "ask-grug-sm",
          description: "Grug code review",
          filePath: skillFile,
          source: "global",
        },
        {
          name: "help",
          description: "Should not shadow built-in /help",
          filePath: skillFile,
          source: "project",
        },
      ]);

      // Live slash preview & Tab completion
      const slash = getSlashCompletions(commands, "/ask-g");
      assert.equal(slash.items.length, 1);
      assert.equal(slash.items[0].label, "/ask-grug-sm [prompt]");
      assert.equal(slash.items[0].insertText, "/ask-grug-sm ");

      const completer = createAtCompleter(root, commands);
      assert.deepEqual(await completer("/ask-g"), [["/ask-grug-sm "], "/ask-g"]);

      // @file completion still works after /<skill-name>
      assert.deepEqual(await completer("/ask-grug-sm @no"), [
        ["@notes.txt "],
        "@no",
      ]);

      // Built-in /help is not shadowed
      const helpCmd = commands.list().find((c) => c.name === "help");
      assert.notEqual(helpCmd?.kind, "skill");

      // Dispatching /ask-grug-sm reads SKILL.md and invokes runPrompt
      let capturedPrompt = "";
      await commands.dispatch("/ask-grug-sm review src/cli.ts", {
        agent: {} as never,
        sessionStore: {} as never,
        getSession: () => ({}) as never,
        setSession: () => {},
        write: () => {},
        runPrompt: (prompt) => {
          capturedPrompt = prompt;
        },
        exit: () => {},
      });
      assert.match(capturedPrompt, /<skill name="ask-grug-sm"/);
      assert.match(capturedPrompt, /Keep it simple\./);
      assert.match(capturedPrompt, /User request: review src\/cli\.ts/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
