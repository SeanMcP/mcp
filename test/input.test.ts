import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { describe, it } from "node:test";
import { OpenAICompatibleProvider } from "../src/providers/openrouter.ts";
import { deriveSessionTitle } from "../src/core/session.ts";
import { tryLoadImageFromPastedPath, unquoteShellPath } from "../src/ui/clipboard.ts";
import {
  BRACKETED_PASTE_OFF,
  BRACKETED_PASTE_ON,
  BracketedPasteStreamParser,
  PromptBuffer,
  TurnInputQueue,
  readInteractivePrompt,
} from "../src/ui/input.ts";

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

      const promptPromise = readInteractivePrompt({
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
    const promptPromise = readInteractivePrompt({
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

    const promptPromise = readInteractivePrompt({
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

    input.write("\r");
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

    const promise = readInteractivePrompt({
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

    const promise = readInteractivePrompt({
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

  it("supports Option+Arrow word navigation sequences in readInteractivePrompt", async () => {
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
      const promise = readInteractivePrompt({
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

  it("queues messages typed during an active turn and supports pause/resume and Ctrl+C cancel", () => {
    const input = new PassThrough() as PassThrough & {
      isTTY?: boolean;
      setRawMode?: (mode: boolean) => void;
    };
    input.isTTY = true;
    input.setRawMode = () => {};

    const queued: string[] = [];
    let cancelled = 0;
    const queue = new TurnInputQueue({
      input,
      onEnqueue: (msg) => queued.push(msg),
      onCancel: () => {
        cancelled++;
      },
    });

    queue.start();
    input.write("first follow-up\r");
    input.write("second\x7fd follow-up\r");
    assert.deepEqual(queued, ["first follow-up", "second follow-up"]);

    // While paused (e.g. during approval prompt), input is consumed by the prompt, not the queue
    queue.pause();
    const promptChunks: string[] = [];
    const onPromptData = (c: Buffer) => promptChunks.push(c.toString("utf8"));
    input.on("data", onPromptData);
    input.write("y\r");
    input.off("data", onPromptData);
    assert.deepEqual(promptChunks, ["y\r"]);
    assert.deepEqual(queued, ["first follow-up", "second follow-up"]);

    queue.resume();
    input.write("third\r");
    assert.deepEqual(queued, ["first follow-up", "second follow-up", "third"]);

    // Ctrl+C cancels active turn
    input.write("\x03");
    assert.equal(cancelled, 1);

    assert.equal(queue.shift(), "first follow-up");
    assert.equal(queue.shift(), "second follow-up");
    assert.equal(queue.shift(), "third");
    assert.equal(queue.shift(), undefined);

    queue.stop();
  });
});
