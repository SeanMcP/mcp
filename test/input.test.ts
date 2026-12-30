import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { describe, it } from "node:test";
import { DEFAULT_SETTINGS } from "../src/config/agents-dir.ts";
import { Agent } from "../src/core/agent.ts";
import { SafetyEvaluator } from "../src/core/safety.ts";
import { createDefaultCommandRegistry } from "../src/commands/index.ts";
import { SlashCommandRegistry } from "../src/commands/registry.ts";
import { OpenAICompatibleProvider } from "../src/providers/openrouter.ts";
import { SessionStore, deriveSessionTitle } from "../src/core/session.ts";
import type {
  CompletionRequest,
  CompletionResponse,
  Provider,
  StreamCallbacks,
} from "../src/providers/types.ts";
import { ToolRegistry } from "../src/tools/registry.ts";
import { tryLoadImageFromPastedPath, unquoteShellPath } from "../src/ui/clipboard.ts";
import {
  BRACKETED_PASTE_OFF,
  BRACKETED_PASTE_ON,
  BracketedPasteStreamParser,
  PromptBuffer,
  createInteractivePrompt,
  type InteractivePromptOptions,
  type PromptInput,
  type PromptOutput,
  type PromptResult,
} from "../src/ui/input.ts";
import { runInteractive } from "../src/ui/terminal.ts";
import { stripAnsi } from "../src/ui/ansi.ts";

/** Reads one submitted prompt, then stops the prompt like the old one-shot reader did. */
async function readOnce(options: InteractivePromptOptions): Promise<PromptResult> {
  const prompt = createInteractivePrompt(options);
  const result = await prompt.read();
  prompt.stop();
  return result;
}

function waitForOutput(
  chunks: string[],
  output: PassThrough,
  needle: string,
  timeoutMs = 2000,
): Promise<void> {
  if (chunks.join("").includes(needle)) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      output.off("data", onData);
      reject(new Error(`Timed out waiting for output containing ${JSON.stringify(needle)}`));
    }, timeoutMs);
    const onData = () => {
      if (chunks.join("").includes(needle)) {
        clearTimeout(timer);
        output.off("data", onData);
        resolve();
      }
    };
    output.on("data", onData);
  });
}

describe("bracketed paste & image attachments", () => {
  it("parses bracketed paste sequences split across chunks", () => {
    const parser = new BracketedPasteStreamParser();
    const events = [
      ...parser.feed("hi \x1b[20"),
      ...parser.feed("0~line 1\n'quotes'\nline 3\x1b[2"),
      ...parser.feed("01~!\r"),
    ];

    assert.deepEqual(events, [
      { type: "key", data: "hi " },
      { type: "paste", data: "line 1\n'quotes'\nline 3" },
      { type: "key", data: "!\r" },
    ]);
  });

  it("emits empty paste event for zero-length bracketed paste", () => {
    const parser = new BracketedPasteStreamParser();
    const events = parser.feed("\x1b[200~\x1b[201~");
    assert.deepEqual(events, [{ type: "paste", data: "" }]);
  });

  it("buffers multiline pastes and images as atomic markers while preserving full payload", () => {
    const buf = new PromptBuffer();
    buf.insertText("explain ");
    const pasted = "const a = \"hi\";\nconst b = 'bye';\n";
    const marker = buf.insertPaste(pasted);
    assert.equal(
      marker,
      `[Pasted text #1: 3 lines, ${pasted.length} chars]`,
    );
    buf.insertText(" ");
    const imgMarker = buf.insertImage({
      mimeType: "image/png",
      base64: Buffer.from("fake-png-bytes").toString("base64"),
      label: "clipboard",
    });
    assert.match(imgMarker, /\[Image #1: png, ~1KB \(clipboard\)\]/);

    const payload = buf.buildPayload();
    assert.equal(payload.text, "explain const a = \"hi\";\nconst b = 'bye';\n ");
    assert.equal(payload.images.length, 1);
    assert.equal(payload.images[0].mimeType, "image/png");

    // Backspace deletes trailing space, then deletes the entire image token in one keystroke
    assert.equal(buf.backspace(), true);
    assert.equal(buf.backspace(), true);
    assert.equal(buf.buildPayload().images.length, 0);
    assert.equal(
      buf.buildPayload().text,
      "explain const a = \"hi\";\nconst b = 'bye';\n",
    );
  });

  it("reads multiline paste, quoted strings, and image paths without premature submit", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mcp-paste-test-"));
    try {
      const imgPath = join(dir, "my screen.png");
      const pngBytes = Buffer.from("89504e470d0a1a0a", "hex");
      await writeFile(imgPath, pngBytes);

      const input = new PassThrough() as PassThrough & {
        isTTY?: boolean;
        setRawMode?: (mode: boolean) => void;
      };
      input.isTTY = true;
      input.setRawMode = () => {};

      const chunks: string[] = [];
      const output = new PassThrough() as PassThrough & {
        columns?: number;
        isTTY?: boolean;
      };
      output.columns = 80;
      output.isTTY = true;
      output.on("data", (d) => chunks.push(d.toString("utf8")));

      const promptPromise = readOnce({
        prompt: "› ",
        input,
        output,
        color: false,
      });

      const pastedCode = `function test() {\n  return "hello 'world'";\n}`;
      input.write("check ");
      input.write(`\x1b[200~${pastedCode}\x1b[201~`);
      await new Promise((r) => setTimeout(r, 15));

      // Drag-dropped image path with backslash-escaped space
      const escapedPath = imgPath.replace(/ /g, "\\ ");
      input.write(" ");
      input.write(`\x1b[200~${escapedPath}\x1b[201~`);
      await new Promise((r) => setTimeout(r, 25));

      // Now submit with Enter
      input.write("\r");

      const result = await promptPromise;
      assert.equal(result.text, `check ${pastedCode} `);
      assert.equal(result.images.length, 1);
      assert.equal(result.images[0].mimeType, "image/png");
      assert.equal(result.images[0].base64, pngBytes.toString("base64"));

      const rendered = chunks.join("");
      assert.ok(rendered.includes(BRACKETED_PASTE_ON));
      assert.ok(rendered.includes(BRACKETED_PASTE_OFF));
      assert.ok(rendered.includes("[Pasted text #1: 3 lines"));
      assert.ok(rendered.includes("[Image #1: png"));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("attaches clipboard image on Ctrl+V and on empty bracketed paste", async () => {
    const fakeImg = {
      mimeType: "image/png",
      base64: Buffer.from("png-data").toString("base64"),
      label: "clipboard",
    };

    const input = new PassThrough();
    const output = new PassThrough();
    const promptPromise = readOnce({
      prompt: "> ",
      input,
      output,
      clipboardImageReader: async () => fakeImg,
      color: false,
    });

    input.write("what is this? ");
    // Empty bracketed paste (what macOS terminals emit on Cmd+V with image clipboard)
    input.write("\x1b[200~\x1b[201~");
    await new Promise((r) => setTimeout(r, 20));
    // Explicit Ctrl+V
    input.write("\x16");
    await new Promise((r) => setTimeout(r, 20));
    input.write("\r");

    const res = await promptPromise;
    assert.equal(res.text, "what is this? ");
    assert.equal(res.images.length, 2);
  });

  it("expands and contracts cleanly when text wraps or preview lines wrap and shrink", async () => {
    const input = new PassThrough();
    const chunks: string[] = [];
    const output = new PassThrough() as PassThrough & {
      columns?: number;
      isTTY?: boolean;
    };
    output.columns = 50;
    output.isTTY = true;
    output.on("data", (d) => chunks.push(d.toString("utf8")));

    const promptPromise = readOnce({
      prompt: "› ",
      input,
      output,
      border: true,
      suggest: (line) =>
        line === "/"
          ? {
              substring: "/",
              items: Array.from({ length: 12 }, (_, i) => ({
                label: `/cmd${i}`,
                insertText: `/cmd${i}`,
                description: "Command description",
              })),
            }
          : { substring: "", items: [] },
      color: false,
    });

    await new Promise((r) => setTimeout(r, 15));

    // Expand with `/` (bordered prompt + 9 preview lines including footer)
    chunks.length = 0;
    input.write("/");
    await new Promise((r) => setTimeout(r, 15));
    const expanded = chunks.join("");
    // Footer must fit within cols=50 (truncated with … instead of wrapping an extra row)
    assert.ok(expanded.includes("12 matching commands"));
    assert.ok(!expanded.includes("Tab to complete)"));
    // Cursor returned up 10 rows (1 for bottom border + 9 for preview) back to input row
    assert.ok(expanded.includes("\x1b[10A"));

    // Contract back by deleting `/`
    chunks.length = 0;
    input.write("\x7f");
    await new Promise((r) => setTimeout(r, 15));
    const contracted = chunks.join("");
    assert.match(contracted, /^\x1b\[\?2026h\x1b\[\?25l\x1b\[1A\r\x1b\[J/);
    assert.ok(contracted.endsWith("\x1b[?25h\x1b[?2026l"));
    assert.ok(!contracted.includes("/cmd"));

    // Expand via wrapped text (60 chars on 50-col terminal -> 2 input rows)
    chunks.length = 0;
    input.write("a".repeat(60));
    await new Promise((r) => setTimeout(r, 15));
    // Contract back via Ctrl+U -> cursor must step up 2 rows to top border and clear down
    chunks.length = 0;
    input.write("\x15");
    await new Promise((r) => setTimeout(r, 15));
    const afterClear = chunks.join("");
    assert.match(afterClear, /^\x1b\[\?2026h\x1b\[\?25l\x1b\[2A\r\x1b\[J/);
    assert.ok(afterClear.endsWith("\x1b[?25h\x1b[?2026l"));

    // The prompt ignores an empty Enter, so submit some text to finish
    input.write("done\r");
    await promptPromise;
  });

  it("unquotes shell paths and loads valid image files", async () => {
    assert.equal(unquoteShellPath("'/tmp/a b.png'"), "/tmp/a b.png");
    assert.equal(unquoteShellPath("/tmp/a\\ b.png"), "/tmp/a b.png");

    const dir = await mkdtemp(join(tmpdir(), "mcp-imgpath-test-"));
    try {
      const txtPath = join(dir, "notes.txt");
      await writeFile(txtPath, "hello");
      assert.equal(await tryLoadImageFromPastedPath(txtPath), null);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("encodes user image attachments as OpenAI-compatible multimodal content parts", async () => {
    let capturedBody: Record<string, unknown> | null = null;
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (_url, init) => {
      capturedBody = JSON.parse(String(init?.body ?? "{}")) as Record<
        string,
        unknown
      >;
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: "Looks like a screenshot." } }],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as typeof fetch;

    try {
      const provider = new OpenAICompatibleProvider({ apiKey: "test-key" });
      await provider.complete({
        model: "test-vision-model",
        messages: [
          {
            role: "user",
            content: "Describe this",
            images: [{ mimeType: "image/png", base64: "AQID" }],
          },
        ],
      });

      assert.ok(capturedBody);
      const sentMsgs = (
        capturedBody as { messages: Array<{ role: string; content: unknown }> }
      ).messages;
      assert.equal(sentMsgs.length, 1);
      assert.deepEqual(sentMsgs[0].content, [
        { type: "text", text: "Describe this" },
        {
          type: "image_url",
          image_url: { url: "data:image/png;base64,AQID" },
        },
      ]);

      // Session title works even for image-only prompts
      assert.equal(
        deriveSessionTitle([
          {
            role: "user",
            content: "",
            images: [{ mimeType: "image/png", base64: "AQID" }],
          },
        ]),
        "[1 image(s)]",
      );
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("renders a visual stroke above and below the prompt when border is enabled", async () => {
    const input = new PassThrough();
    const chunks: string[] = [];
    const output = new PassThrough() as PassThrough & { columns?: number };
    output.columns = 40;
    output.on("data", (c) => chunks.push(c.toString("utf8")));

    const promise = readOnce({
      prompt: "› ",
      input,
      output,
      color: false,
      border: true,
    });

    input.write("hello world\r");
    const res = await promise;
    assert.equal(res.text, "hello world");

    const rendered = chunks.join("");
    const stroke = "─".repeat(39);
    assert.ok(
      rendered.includes(`${stroke}\n› hello world\n${stroke}\n`),
      `Expected top and bottom strokes around prompt, got: ${JSON.stringify(rendered)}`,
    );
  });

  it("renders footer info beneath the bordered input and clears it cleanly on submit", async () => {
    const input = new PassThrough();
    const chunks: string[] = [];
    const output = new PassThrough() as PassThrough & { columns?: number };
    output.columns = 60;
    output.on("data", (c) => chunks.push(c.toString("utf8")));

    const promise = readOnce({
      prompt: "› ",
      input,
      output,
      color: false,
      border: true,
      footer: "openrouter:google/gemini-4-hydrogen (low)",
    });

    await new Promise((r) => setTimeout(r, 15));
    const initialRender = chunks.join("");
    const stroke = "─".repeat(59);
    assert.ok(
      initialRender.includes(`${stroke}\n› \n${stroke}\nopenrouter:google/gemini-4-hydrogen (low)`),
      `Expected footer beneath input border, got: ${JSON.stringify(initialRender)}`,
    );
    // Cursor should move up 2 rows (bottom border + footer) back to the input line
    assert.ok(initialRender.includes("\x1b[2A"));

    chunks.length = 0;
    input.write("hi\r");
    const res = await promise;
    assert.equal(res.text, "hi");
    const finalRender = chunks.join("");
    assert.ok(finalRender.includes(`${stroke}\n› hi\n${stroke}\n`));
  });

  it("updates a dynamic header without changing the draft or cursor", async () => {
    const input = new PassThrough() as PassThrough & PromptInput;
    input.isTTY = true;
    input.setRawMode = () => {};
    const chunks: string[] = [];
    const output = new PassThrough() as PassThrough & PromptOutput;
    output.columns = 40;
    output.isTTY = true;
    output.on("data", (chunk) => chunks.push(chunk.toString("utf8")));
    let header: string | undefined = "⠋ Loading...";

    const prompt = createInteractivePrompt({
      prompt: "› ",
      input,
      output,
      color: false,
      border: true,
      header: () => header,
      footer: "session status",
    });
    prompt.start();
    input.write("draft");
    await waitForOutput(chunks, output, "› draft");
    input.write("\x1b[D\x1b[D");
    await new Promise((resolve) => setTimeout(resolve, 10));
    chunks.length = 0;

    header = "";
    prompt.refresh();
    const blankHeaderFrame = chunks.at(-1)!;
    const blankRendered = stripAnsi(blankHeaderFrame);
    assert.ok(!blankRendered.includes("Loading..."), JSON.stringify(blankRendered));
    assert.ok(blankRendered.includes("› draft"), JSON.stringify(blankRendered));
    assert.ok(blankRendered.includes("session status"), JSON.stringify(blankRendered));
    assert.ok(
      blankHeaderFrame.startsWith("\x1b[?2026h\x1b[?25l\x1b[2A\r\x1b[J\n─"),
      JSON.stringify(blankHeaderFrame),
    );
    assert.ok(
      blankHeaderFrame.includes("\x1b[2A\r\x1b[5C"),
      JSON.stringify(blankHeaderFrame),
    );

    chunks.length = 0;
    header = undefined;
    prompt.refresh();
    const noHeaderFrame = chunks.at(-1)!;
    const noHeaderRendered = stripAnsi(noHeaderFrame);
    assert.ok(noHeaderRendered.includes("› draft"), JSON.stringify(noHeaderRendered));
    assert.ok(
      noHeaderFrame.startsWith("\x1b[?2026h\x1b[?25l\x1b[2A\r\x1b[J─"),
      JSON.stringify(noHeaderFrame),
    );
    assert.ok(
      noHeaderFrame.includes("\x1b[2A\r\x1b[5C"),
      JSON.stringify(noHeaderFrame),
    );

    const resultPromise = prompt.read();
    input.write("\r");
    assert.equal((await resultPromise).text, "draft");
    prompt.stop();
  });

  it("moves cursor by words with PromptBuffer.moveWordLeft and moveWordRight", () => {
    const buf = new PromptBuffer();
    buf.insertText("hello   world foo");
    assert.equal(buf.moveWordLeft(), true);
    assert.equal(buf.getTextBeforeCursor(), "hello   world ");
    assert.equal(buf.moveWordLeft(), true);
    assert.equal(buf.getTextBeforeCursor(), "hello   ");
    assert.equal(buf.moveWordLeft(), true);
    assert.equal(buf.getTextBeforeCursor(), "");
    assert.equal(buf.moveWordLeft(), false);

    assert.equal(buf.moveWordRight(), true);
    assert.equal(buf.getTextBeforeCursor(), "hello   ");
    assert.equal(buf.moveWordRight(), true);
    assert.equal(buf.getTextBeforeCursor(), "hello   world ");
    assert.equal(buf.moveWordRight(), true);
    assert.equal(buf.getTextBeforeCursor(), "hello   world foo");
    assert.equal(buf.moveWordRight(), false);
  });

  it("supports Option+Arrow word navigation sequences in the prompt", async () => {
    const sequences: Array<[string, string]> = [
      ["\x1bb", "\x1bf"],
      ["\x1b[1;3D", "\x1b[1;3C"],
      ["\x1b[1;5D", "\x1b[1;5C"],
      ["\x1b[1;9D", "\x1b[1;9C"],
      ["\x1b\x1b[D", "\x1b\x1b[C"],
    ];

    for (const [leftSeq, rightSeq] of sequences) {
      const input = new PassThrough();
      const output = new PassThrough();
      const promise = readOnce({
        prompt: "> ",
        input,
        output,
        color: false,
      });

      input.write("one two three");
      input.write(leftSeq);
      input.write(leftSeq);
      input.write("A ");
      input.write(rightSeq);
      input.write("B ");
      input.write("\r");

      const res = await promise;
      assert.equal(res.text, "one A two B three");
    }
  });

  it("keeps a pinned bottom prompt alive across streamed output, status updates, and queued turns", async () => {
    const input = new PassThrough() as PassThrough & PromptInput;
    input.isTTY = true;
    const rawModes: boolean[] = [];
    input.setRawMode = (mode) => {
      input.isRaw = mode;
      rawModes.push(mode);
    };

    const chunks: string[] = [];
    const output = new PassThrough() as PassThrough & PromptOutput;
    output.columns = 80;
    output.isTTY = true;
    output.on("data", (c) => chunks.push(c.toString("utf8")));

    const queued: string[] = [];
    let onQueueHit: (() => void) | null = null;
    const prompt = createInteractivePrompt({
      prompt: "› ",
      input,
      output,
      color: false,
      border: true,
      footer: () => `footer (${prompt.queueLength} queued)`,
      onQueue: (res) => {
        queued.push(res.text);
        onQueueHit?.();
      },
    });

    prompt.start();
    const firstRead = prompt.read();
    input.write("first message\r");
    const first = await firstRead;
    assert.equal(first.text, "first message");
    assert.equal(first.queued, undefined);

    // Enter active turn: user starts typing a draft while output & status arrive
    prompt.setTurnActive(true);
    chunks.length = 0;
    input.write("draft");
    await waitForOutput(chunks, output, "› draft");

    chunks.length = 0;
    prompt.writeStatus("⠋ Thinking...");
    prompt.clearStatus();
    prompt.write("streamed ");
    prompt.write("line\n");
    prompt.writeAbove("tool summary");

    const rendered = chunks.join("");
    assert.ok(rendered.includes("streamed line\n"));
    assert.ok(rendered.includes("tool summary\n"));
    assert.ok(rendered.includes("› draft"));
    assert.ok(
      rendered.indexOf("tool summary") < rendered.lastIndexOf("› draft"),
      "Expected pinned draft to be redrawn beneath new output",
    );

    // Pressing Enter during an active turn queues the message and clears the draft
    const queuedPromise = new Promise<void>((resolve) => {
      onQueueHit = resolve;
    });
    input.write(" queued\r");
    await queuedPromise;
    assert.deepEqual(queued, ["draft queued"]);
    assert.equal(prompt.queueLength, 1);

    // User immediately starts typing a third draft while queued message is still pending
    chunks.length = 0;
    input.write("third");
    await waitForOutput(chunks, output, "› third");

    // Next read() drains the queued message without touching the live third draft
    const second = await prompt.read();
    assert.equal(second.text, "draft queued");
    assert.equal(second.queued, true);
    assert.equal(prompt.queueLength, 0);

    // Turn finishes; pressing Enter submits the preserved third draft
    prompt.setTurnActive(false);
    const thirdRead = prompt.read();
    input.write(" message\r");
    const third = await thirdRead;
    assert.equal(third.text, "third message");

    prompt.stop();
    assert.equal(input.listenerCount("data"), 0);
    assert.equal(rawModes.at(-1), false);
    assert.ok(chunks.join("").includes(BRACKETED_PASTE_OFF));
  });

  it("preserves multiline pastes and image attachments in queued messages", async () => {
    const input = new PassThrough() as PassThrough & PromptInput;
    input.isTTY = true;
    input.setRawMode = () => {};
    const output = new PassThrough() as PassThrough & PromptOutput;
    output.columns = 80;
    output.isTTY = true;

    let resolveQueued!: () => void;
    const queuedPromise = new Promise<void>((resolve) => {
      resolveQueued = resolve;
    });

    const prompt = createInteractivePrompt({
      prompt: "› ",
      input,
      output,
      color: false,
      clipboardImageReader: async () => ({
        mimeType: "image/png",
        base64: "AQID",
        label: "shot.png",
      }),
      onQueue: () => resolveQueued(),
    });

    prompt.start();
    prompt.setTurnActive(true);
    input.write("check this \x1b[200~line1\nline2\x1b[201~ \x16\r");
    await queuedPromise;

    assert.equal(prompt.queueLength, 1);
    const res = await prompt.read();
    assert.equal(res.text, "check this line1\nline2 ");
    assert.equal(res.images.length, 1);
    assert.equal(res.images[0].base64, "AQID");
    assert.equal(res.queued, true);
    prompt.stop();
  });

  it("suspends and resumes stdin cleanly without losing the user's draft", async () => {
    const input = new PassThrough() as PassThrough & PromptInput;
    input.isTTY = true;
    const rawModes: boolean[] = [];
    input.setRawMode = (mode) => {
      input.isRaw = mode;
      rawModes.push(mode);
    };
    const chunks: string[] = [];
    const output = new PassThrough() as PassThrough & PromptOutput;
    output.columns = 80;
    output.isTTY = true;
    output.on("data", (c) => chunks.push(c.toString("utf8")));

    const prompt = createInteractivePrompt({
      prompt: "› ",
      input,
      output,
      color: false,
    });

    prompt.start();
    chunks.length = 0;
    input.write("unsent draft");
    await waitForOutput(chunks, output, "› unsent draft");

    prompt.suspend();
    assert.equal(input.listenerCount("data"), 0);
    assert.equal(rawModes.at(-1), false);

    // Competing modal listener consumes approval input while suspended
    const modalChunks: string[] = [];
    const onModal = (c: Buffer) => modalChunks.push(c.toString("utf8"));
    input.on("data", onModal);
    input.resume();
    input.write("y\r");
    input.off("data", onModal);
    assert.deepEqual(modalChunks, ["y\r"]);

    prompt.resume();
    assert.equal(input.listenerCount("data"), 1);
    assert.equal(rawModes.at(-1), true);

    const readPromise = prompt.read();
    input.write("!\r");
    const res = await readPromise;
    assert.equal(res.text, "unsent draft!");
    prompt.stop();
  });

  it("clears non-empty draft on Ctrl+C before cancelling an active turn or exiting", async () => {
    const input = new PassThrough() as PassThrough & PromptInput;
    input.isTTY = true;
    input.setRawMode = () => {};
    const chunks: string[] = [];
    const output = new PassThrough() as PassThrough & PromptOutput;
    output.columns = 80;
    output.isTTY = true;
    output.on("data", (c) => chunks.push(c.toString("utf8")));

    let cancelCount = 0;
    let resolveCancel!: () => void;
    const cancelPromise = new Promise<void>((resolve) => {
      resolveCancel = resolve;
    });
    const prompt = createInteractivePrompt({
      prompt: "› ",
      input,
      output,
      color: false,
      onCancel: () => {
        cancelCount++;
        resolveCancel();
      },
    });

    prompt.start();
    prompt.setTurnActive(true);

    // First Ctrl+C clears non-empty draft without cancelling turn
    chunks.length = 0;
    input.write("partial\x03");
    await waitForOutput(chunks, output, "› partial");
    // Second Ctrl+C on now-empty buffer cancels active turn
    input.write("\x03");
    await cancelPromise;
    assert.equal(cancelCount, 1);

    // When idle and empty, Ctrl+C resolves read() with cancelled: true
    prompt.setTurnActive(false);
    const readPromise = prompt.read();
    input.write("\x03");
    const res = await readPromise;
    assert.equal(res.cancelled, true);
    prompt.stop();
  });

  it("answers /quick in runInteractive without adding it to the session history", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mcp-interactive-test-"));
    try {
      const provider: Provider = {
        name: "stub",
        async complete(req: CompletionRequest, cb?: StreamCallbacks): Promise<CompletionResponse> {
          const lastUser = [...req.messages].reverse().find((m) => m.role === "user");
          cb?.onTextDelta?.(`echo: ${lastUser?.content}\n`);
          return { content: `reply:${lastUser?.content}`, toolCalls: [] };
        },
      };
      const agent = new Agent({
        provider,
        model: "stub-model",
        tools: new ToolRegistry(),
        context: {
          agentsDir: dir,
          cwd: dir,
          settings: { ...DEFAULT_SETTINGS },
          instructions: [],
          skills: [],
          mcpServers: {},
          customToolPaths: [],
        },
        safety: new SafetyEvaluator({ provider, model: "stub-model", confidenceThreshold: 0.85, enabled: false }),
      });
      const sessionStore = new SessionStore({ mcpDir: dir });
      const session = sessionStore.create({ cwd: dir, provider: "stub", model: "stub-model" });

      const input = new PassThrough() as PassThrough & PromptInput;
      input.isTTY = true;
      input.setRawMode = () => {};
      const chunks: string[] = [];
      const output = new PassThrough() as PassThrough & PromptOutput;
      output.columns = 160;
      output.isTTY = true;
      output.on("data", (c) => chunks.push(c.toString("utf8")));

      const replPromise = runInteractive(agent, {
        commands: createDefaultCommandRegistry(),
        sessionStore,
        session,
        resumed: false,
        mcpServerCount: 0,
        raw: true,
        input,
        output,
        skipBanner: true,
      });

      await waitForOutput(chunks, output, "› ");
      input.write("main question\r");
      await waitForOutput(chunks, output, "echo: main question");
      input.write("/quick side question\r");
      await waitForOutput(chunks, output, "echo: side question");
      input.write("/exit\r");
      await replPromise;

      assert.deepEqual(
        agent.getConversationMessages().map((m) => m.content),
        ["main question", "reply:main question"],
      );
      const saved = await sessionStore.listRecent(5);
      assert.equal(saved.length, 2, "the quick answer is saved as its own session");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("shows the prompt while tools load and waits before starting a turn", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mcp-interactive-test-"));
    let finishLoading!: () => void;
    const loading = new Promise<void>((resolve) => {
      finishLoading = resolve;
    });
    let modelCalled = false;
    try {
      const provider: Provider = {
        name: "stub",
        async complete(req, callbacks) {
          modelCalled = true;
          assert.ok(req.tools?.some((tool) => tool.name === "late-tool"));
          callbacks?.onTextDelta?.("done\n");
          return { content: "done", toolCalls: [] };
        },
      };
      const tools = new ToolRegistry();
      const agent = new Agent({
        provider,
        model: "stub-model",
        tools,
        context: {
          agentsDir: dir,
          cwd: dir,
          settings: { ...DEFAULT_SETTINGS },
          instructions: [],
          skills: [],
          mcpServers: {},
          customToolPaths: [],
        },
        safety: new SafetyEvaluator({ provider, model: "stub-model", confidenceThreshold: 0.85, enabled: false }),
        waitForTools: () => loading.then(() => {
          tools.register({
            name: "late-tool",
            description: "Loaded in the background",
            parameters: { type: "object", properties: {} },
            execute: async () => ({ output: "ok", isError: false }),
          });
        }),
      });
      const sessionStore = new SessionStore({ mcpDir: dir });
      const session = sessionStore.create({ cwd: dir, provider: "stub", model: "stub-model" });
      const input = new PassThrough() as PassThrough & PromptInput;
      input.isTTY = true;
      input.setRawMode = () => {};
      const chunks: string[] = [];
      const output = new PassThrough() as PassThrough & PromptOutput;
      output.columns = 160;
      output.isTTY = true;
      output.on("data", (chunk) => chunks.push(chunk.toString("utf8")));

      const repl = runInteractive(agent, {
        commands: createDefaultCommandRegistry(),
        sessionStore,
        session,
        resumed: false,
        mcpServerCount: 1,
        raw: true,
        input,
        output,
        skipBanner: true,
      });
      await waitForOutput(chunks, output, "› ");
      assert.equal(modelCalled, false, "the prompt should render before loading finishes");
      input.write("hello\r");
      await new Promise((resolve) => setTimeout(resolve, 20));
      assert.equal(modelCalled, false);
      finishLoading();
      await waitForOutput(chunks, output, "done");
      input.write("/exit\r");
      await repl;
      assert.equal(modelCalled, true);
    } finally {
      finishLoading();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("animates Loading... above the prompt while MCP servers connect and keeps a blank line when ready", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mcp-interactive-test-"));
    try {
      const provider: Provider = {
        name: "stub",
        complete: async () => ({ content: "", toolCalls: [] }),
      };
      const agent = new Agent({
        provider,
        model: "stub-model",
        tools: new ToolRegistry(),
        context: {
          agentsDir: dir,
          cwd: dir,
          settings: { ...DEFAULT_SETTINGS },
          instructions: [],
          skills: [],
          mcpServers: {},
          customToolPaths: [],
        },
        safety: new SafetyEvaluator({
          provider,
          model: "stub-model",
          confidenceThreshold: 0.85,
          enabled: false,
        }),
      });
      const sessionStore = new SessionStore({ mcpDir: dir });
      const session = sessionStore.create({
        cwd: dir,
        provider: "stub",
        model: "stub-model",
      });
      const input = new PassThrough() as PassThrough & PromptInput;
      input.isTTY = true;
      input.setRawMode = () => {};
      const chunks: string[] = [];
      const output = new PassThrough() as PassThrough & PromptOutput;
      output.columns = 80;
      output.isTTY = true;
      output.on("data", (chunk) => chunks.push(chunk.toString("utf8")));
      let onStatusChange: (() => void) | undefined;
      let connecting = true;

      const repl = runInteractive(agent, {
        commands: createDefaultCommandRegistry(),
        sessionStore,
        session,
        resumed: false,
        mcpServerCount: 1,
        raw: true,
        input,
        output,
        skipBanner: true,
        getMcpStatuses: () => [
          {
            name: "late",
            transport: "stdio",
            connected: !connecting,
            connecting,
            toolCount: 0,
            tools: [],
          },
        ],
        onMcpStatusChange: (callback) => {
          onStatusChange = callback;
        },
      });

      await waitForOutput(chunks, output, "⠋ Loading...");
      const firstLoadingFrame = stripAnsi(chunks.at(-1)!);
      assert.ok(
        firstLoadingFrame.includes("⠋ Loading...\n"),
        JSON.stringify(firstLoadingFrame),
      );
      assert.ok(!firstLoadingFrame.includes("MCP servers"), JSON.stringify(firstLoadingFrame));
      assert.ok(!firstLoadingFrame.includes("MCP connecting"), JSON.stringify(firstLoadingFrame));
      const loadingRowCount = firstLoadingFrame.split("\n").length;

      // Spinner animates to the next Braille frame while still connecting.
      await waitForOutput(chunks, output, "⠙ Loading...");

      input.write("draft");
      await waitForOutput(chunks, output, "› draft");
      chunks.length = 0;
      connecting = false;
      onStatusChange?.();

      const readyFrame = chunks.at(-1)!;
      const rendered = stripAnsi(readyFrame);
      assert.ok(!rendered.includes("Loading..."), JSON.stringify(rendered));
      assert.ok(!rendered.includes("MCP servers"), JSON.stringify(rendered));
      assert.ok(
        readyFrame.startsWith("\x1b[?2026h\x1b[?25l\x1b[2A\r\x1b[J\n─"),
        JSON.stringify(readyFrame),
      );
      assert.ok(rendered.includes("› draft"), JSON.stringify(rendered));
      assert.equal(
        rendered.split("\n").length,
        loadingRowCount,
        "the header row must remain as a blank line after loading finishes",
      );

      // Verify the spinner timer stopped after loading finished.
      chunks.length = 0;
      await new Promise((resolve) => setTimeout(resolve, 120));
      assert.equal(chunks.length, 0, "loading spinner should stop once connected");

      input.write("\r");
      await waitForOutput(chunks, output, "› ");
      input.write("/exit\r");
      await repl;
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("runs queued messages in order after an active turn finishes in runInteractive", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mcp-interactive-test-"));
    try {
      const seenPrompts: string[] = [];
      let releaseFirstTurn!: () => void;
      const firstTurnStarted = new Promise<void>((resolve) => {
        releaseFirstTurn = resolve;
      });
      let finishFirstTurn!: () => void;
      const firstTurnGate = new Promise<void>((resolve) => {
        finishFirstTurn = resolve;
      });
      let releaseSecondTurn!: () => void;
      const secondTurnDone = new Promise<void>((resolve) => {
        releaseSecondTurn = resolve;
      });
      let releaseThirdTurn!: () => void;
      const thirdTurnDone = new Promise<void>((resolve) => {
        releaseThirdTurn = resolve;
      });

      const provider: Provider = {
        name: "stub",
        async complete(
          req: CompletionRequest,
          cb?: StreamCallbacks,
        ): Promise<CompletionResponse> {
          const lastUser = [...req.messages].reverse().find((m) => m.role === "user");
          const promptText = lastUser?.content ?? "";
          seenPrompts.push(promptText);
          if (seenPrompts.length === 1) {
            cb?.onTextDelta?.("working on first...\n");
            releaseFirstTurn();
            await firstTurnGate;
            cb?.onTextDelta?.("done first\n");
          } else {
            cb?.onTextDelta?.(`echo: ${promptText}\n`);
            if (seenPrompts.length === 2) releaseSecondTurn();
            if (seenPrompts.length === 3) releaseThirdTurn();
          }
          return {
            content: `reply:${promptText}`,
            toolCalls: [],
          };
        },
      };

      const agent = new Agent({
        provider,
        model: "stub-model",
        tools: new ToolRegistry(),
        context: {
          agentsDir: dir,
          cwd: dir,
          settings: { ...DEFAULT_SETTINGS },
          instructions: [],
          skills: [],
          mcpServers: {},
          customToolPaths: [],
        },
        safety: new SafetyEvaluator({
          provider,
          model: "stub-model",
          confidenceThreshold: 0.85,
          enabled: false,
        }),
      });

      const sessionStore = new SessionStore({ mcpDir: dir });
      const session = sessionStore.create({
        cwd: dir,
        provider: "stub",
        model: "stub-model",
      });

      const input = new PassThrough() as PassThrough & PromptInput;
      input.isTTY = true;
      input.setRawMode = () => {};
      const chunks: string[] = [];
      const output = new PassThrough() as PassThrough & PromptOutput;
      output.columns = 160;
      output.isTTY = true;
      output.on("data", (c) => chunks.push(c.toString("utf8")));

      const replPromise = runInteractive(agent, {
        commands: new SlashCommandRegistry(),
        sessionStore,
        session,
        resumed: false,
        mcpServerCount: 0,
        raw: true,
        input,
        output,
        skipBanner: true,
      });

      // Wait for initial prompt to render, then submit first message
      await waitForOutput(chunks, output, "› ");
      input.write("first turn\r");
      await firstTurnStarted;

      // Queue second message mid-turn and start typing a third draft
      input.write("queued second\r");
      await waitForOutput(chunks, output, "[queued #1: queued second]");
      assert.deepEqual(seenPrompts, ["first turn"]);

      input.write("third");
      await waitForOutput(chunks, output, "› third");

      // Release first turn; queued second should execute automatically while "third" stays in draft
      finishFirstTurn();
      await secondTurnDone;
      await waitForOutput(chunks, output, "echo: queued second");
      assert.deepEqual(seenPrompts, ["first turn", "queued second"]);

      // Finish typing and submit the preserved third draft, then exit with Ctrl+D
      input.write(" turn\r");
      await thirdTurnDone;
      await waitForOutput(chunks, output, "echo: third turn");
      assert.deepEqual(seenPrompts, ["first turn", "queued second", "third turn"]);

      // Wait for REPL to return to idle (footer drops "enter to queue") before sending Ctrl+D
      const idleChunks: string[] = [];
      const onIdleChunk = (c: Buffer) => idleChunks.push(c.toString("utf8"));
      output.on("data", onIdleChunk);
      await waitForOutput(idleChunks, output, "stub-model (default)\x1b[");
      output.off("data", onIdleChunk);
      input.write("\x04");
      const reloadId = await replPromise;
      assert.equal(reloadId, null);
      assert.equal(input.listenerCount("data"), 0);

      const rendered = chunks.join("");
      assert.ok(rendered.includes("[queued #1: queued second]"));
      assert.ok(rendered.includes("echo: queued second"));
      assert.ok(rendered.includes("echo: third turn"));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("flushes active partial lines before erasing on suspend and pauses stdin", async () => {
    const input = new PassThrough() as PassThrough & PromptInput;
    input.isTTY = true;
    input.setRawMode = () => {};
    const chunks: string[] = [];
    const output = new PassThrough() as PassThrough & PromptOutput;
    output.columns = 80;
    output.isTTY = true;
    output.on("data", (c) => chunks.push(c.toString("utf8")));

    const prompt = createInteractivePrompt({
      prompt: "› ",
      input,
      output,
      color: false,
      border: true,
    });

    prompt.start();
    chunks.length = 0;
    input.write("my draft");
    await waitForOutput(chunks, output, "› my draft");
    prompt.write("streaming");
    chunks.length = 0;

    prompt.suspend();
    assert.equal(input.isPaused(), true);
    const suspendOut = chunks.join("");
    const eraseIdx = suspendOut.indexOf("\x1b[J");
    const flushIdx = suspendOut.indexOf("streaming\n");
    assert.ok(eraseIdx !== -1 && flushIdx !== -1, `Expected erase and flushed line, got: ${JSON.stringify(suspendOut)}`);
    assert.ok(
      eraseIdx < flushIdx,
      `Expected prompt erase before flushing partial line, got: ${JSON.stringify(suspendOut)}`,
    );

    prompt.resume();
    assert.equal(input.isPaused(), false);
    const readPromise = prompt.read();
    input.write("!\r");
    assert.equal((await readPromise).text, "my draft!");
    prompt.stop();
  });

  it("recovers input processing after an async callback rejects", async () => {
    const input = new PassThrough() as PassThrough & PromptInput;
    input.isTTY = true;
    input.setRawMode = () => {};
    const output = new PassThrough() as PassThrough & PromptOutput;
    output.columns = 80;
    output.isTTY = true;

    let shouldThrow = true;
    const prompt = createInteractivePrompt({
      prompt: "› ",
      input,
      output,
      color: false,
      suggest: async () => {
        if (shouldThrow) {
          shouldThrow = false;
          throw new Error("boom");
        }
        return { items: [], substring: "" };
      },
    });

    prompt.start();
    const readPromise = prompt.read();
    input.write("/help");
    input.write("\r");
    const res = await readPromise;
    assert.equal(res.text, "/help");
    prompt.stop();
  });

  it("updates footer queueLength before rendering on queued Enter and clears stale liveStatus on write", async () => {
    const input = new PassThrough() as PassThrough & PromptInput;
    input.isTTY = true;
    input.setRawMode = () => {};
    const chunks: string[] = [];
    const output = new PassThrough() as PassThrough & PromptOutput;
    output.columns = 80;
    output.isTTY = true;
    output.on("data", (c) => chunks.push(c.toString("utf8")));

    let queuedResolve!: () => void;
    const queuedDone = new Promise<void>((resolve) => {
      queuedResolve = resolve;
    });

    const prompt = createInteractivePrompt({
      prompt: "› ",
      input,
      output,
      color: false,
      border: true,
      footer: () => `queued=${prompt.queueLength}`,
      onQueue: () => queuedResolve(),
    });

    prompt.start();
    prompt.setTurnActive(true);
    prompt.writeStatus("⠋ Thinking...");
    prompt.write("hello ");
    chunks.length = 0;
    prompt.write("world\n");
    assert.ok(
      !chunks.join("").includes("⠋ Thinking..."),
      `Stale liveStatus resurfaced after newline: ${JSON.stringify(chunks.join(""))}`,
    );

    chunks.length = 0;
    input.write("next msg\r");
    await queuedDone;
    assert.ok(
      chunks.join("").includes("queued=1"),
      `Expected footer to show queued=1 without relying on onQueue writeAbove, got: ${JSON.stringify(chunks.join(""))}`,
    );
    prompt.stop();
  });

  it("replaces spinner status frames in place instead of committing a new line per frame", () => {
    const input = new PassThrough() as PassThrough & PromptInput;
    input.isTTY = true;
    input.setRawMode = () => {};
    const chunks: string[] = [];
    const output = new PassThrough() as PassThrough & PromptOutput;
    output.columns = 40;
    output.isTTY = true;
    output.on("data", (c) => chunks.push(c.toString("utf8")));

    const prompt = createInteractivePrompt({
      prompt: "› ",
      input,
      output,
      color: false,
    });

    prompt.start();
    chunks.length = 0;
    prompt.writeStatus("⠋ Thinking...");
    prompt.writeStatus("⠙ Thinking...");
    prompt.writeStatus("⠹ Thinking...");

    const rendered = chunks.join("");
    assert.equal(
      rendered.split("Thinking...\n").length - 1,
      0,
      `Spinner frames were committed with a newline: ${JSON.stringify(rendered)}`,
    );
    for (const frame of ["⠋", "⠙"]) {
      const idx = rendered.lastIndexOf(`${frame} Thinking...`);
      assert.ok(idx !== -1, `Missing spinner frame ${frame}`);
      const after = rendered.slice(idx);
      assert.ok(
        after.includes("\x1b[J"),
        `Previous spinner frame ${frame} was not erased before the next draw: ${JSON.stringify(rendered)}`,
      );
    }
    assert.ok(
      rendered.includes("⠹ Thinking..."),
      `Expected the latest spinner frame to stay visible: ${JSON.stringify(rendered)}`,
    );

    prompt.clearStatus();
    prompt.stop();
  });

  it("handles split-chunk bracketed paste starting with standalone ESC without premature submit", async () => {
    const input = new PassThrough() as PassThrough & PromptInput;
    input.isTTY = true;
    input.setRawMode = () => {};
    const output = new PassThrough() as PassThrough & PromptOutput;
    output.columns = 80;
    output.isTTY = true;

    const prompt = createInteractivePrompt({
      prompt: "› ",
      input,
      output,
      color: false,
    });

    prompt.start();
    const readPromise = prompt.read();
    // Terminal sends ESC in its own chunk before the rest of \x1b[200~
    input.write("\x1b");
    input.write("[200~line1\nline2\x1b[201~");
    input.write(" tail\r");

    const res = await readPromise;
    assert.equal(res.text, "line1\nline2 tail");
    prompt.stop();
  });

  it("supports short single-line pastes inline (start, middle, end), updates suggestions, and handles raw chunks", async () => {
    const input = new PassThrough() as PassThrough & PromptInput;
    input.isTTY = true;
    input.setRawMode = () => {};
    const chunks: string[] = [];
    const output = new PassThrough() as PassThrough & PromptOutput;
    output.columns = 80;
    output.isTTY = true;
    output.on("data", (c) => chunks.push(c.toString("utf8")));

    let suggestCalls: string[] = [];
    const prompt = createInteractivePrompt({
      prompt: "› ",
      input,
      output,
      color: false,
      suggest: (before) => {
        suggestCalls.push(before);
        if (before.startsWith("/hel")) {
          return {
            items: [{ label: "/help", insertText: "/help ", description: "Show help" }],
            substring: before,
          };
        }
        return { items: [], substring: "" };
      },
    });

    prompt.start();

    // Short bracketed paste of a slash prefix should trigger live suggestions
    const firstRead = prompt.read();
    input.write("\x1b[200~/hel\x1b[201~");
    await waitForOutput(chunks, output, "Show help");
    assert.ok(suggestCalls.includes("/hel"));
    // Tab should complete the suggestion from the short paste
    input.write("\t\r");
    assert.equal((await firstRead).text, "/help ");

    // Short bracketed pastes at start, middle, and end + raw non-bracketed chunk
    const secondRead = prompt.read();
    input.write("world");
    input.write("\x01"); // Home (start)
    input.write("\x1b[200~hello \x1b[201~");
    input.write("\x05"); // End
    input.write("\x1b[200~!\x1b[201~");
    input.write("\x1b[D"); // Left 1 (before "!")
    input.write(" there"); // Raw non-bracketed multi-char chunk
    input.write("\r");
    assert.equal((await secondRead).text, "hello world there!");
    prompt.stop();
  });

  it("falls back to pasting clipboard text on Ctrl+V when no image is on the clipboard", async () => {
    const input = new PassThrough() as PassThrough & PromptInput;
    input.isTTY = true;
    input.setRawMode = () => {};
    const output = new PassThrough() as PassThrough & PromptOutput;
    output.columns = 80;
    output.isTTY = true;

    const prompt = createInteractivePrompt({
      prompt: "› ",
      input,
      output,
      color: false,
      clipboardImageReader: async () => null,
      clipboardTextReader: async () => "pasted text",
    });

    prompt.start();
    const readPromise = prompt.read();
    input.write("say \x16\r");
    assert.equal((await readPromise).text, "say pasted text");
    prompt.stop();
  });

  it("dismisses live autocomplete preview on standalone ESC after paste prefix timeout", async () => {
    const input = new PassThrough() as PassThrough & PromptInput;
    input.isTTY = true;
    input.setRawMode = () => {};
    const chunks: string[] = [];
    const output = new PassThrough() as PassThrough & PromptOutput;
    output.columns = 80;
    output.isTTY = true;
    output.on("data", (c) => chunks.push(c.toString("utf8")));

    const prompt = createInteractivePrompt({
      prompt: "› ",
      input,
      output,
      color: false,
      suggest: (before) =>
        before.startsWith("/hel")
          ? {
              items: [{ label: "/help", insertText: "/help ", description: "Show help" }],
              substring: before,
            }
          : { items: [], substring: "" },
    });

    prompt.start();
    const readPromise = prompt.read();
    input.write("/hel");
    await waitForOutput(chunks, output, "Show help");

    // Standalone ESC should flush after the 25ms prefix timeout and dismiss suggestions
    chunks.length = 0;
    input.write("\x1b");
    await waitForOutput(chunks, output, "› /hel");
    assert.ok(!chunks.join("").includes("Show help"));

    // Tab should not complete the dismissed suggestion
    input.write("\t\r");
    assert.equal((await readPromise).text, "/hel");
    prompt.stop();
  });
});
