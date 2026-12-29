import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  renderInlineMarkdown,
  renderMarkdown,
  StreamingMarkdownRenderer,
} from "../src/ui/markdown.ts";
import { stripAnsi } from "../src/ui/ansi.ts";

describe("streaming markdown renderer", () => {
  it("renders inline bold, italic, strikethrough, code, and links", () => {
    const rendered = renderInlineMarkdown(
      "Use **bold**, *italic*, ~~old~~, `const x = 1`, and [docs](https://example.com).",
      true,
    );

    assert.match(rendered, /\x1b\[1mbold\x1b\[22m/);
    assert.match(rendered, /\x1b\[3mitalic\x1b\[23m/);
    assert.match(rendered, /\x1b\[9mold\x1b\[29m/);
    assert.match(rendered, /\x1b\[36mconst x = 1\x1b\[39m/);
    assert.match(rendered, /\x1b\]8;;https:\/\/example\.com\x07\x1b\[4m\x1b\[34mdocs\x1b\[39m\x1b\[24m\x1b\]8;;\x07/);
    assert.equal(
      stripAnsi(rendered),
      "Use bold, italic, old, const x = 1, and docs (https://example.com).",
    );
  });

  it("does not parse emphasis inside inline code spans or snake_case identifiers", () => {
    const rendered = renderInlineMarkdown(
      "Keep `foo_bar` and my_var_name intact, plus `**not bold**`.",
      true,
    );
    assert.equal(
      stripAnsi(rendered),
      "Keep foo_bar and my_var_name intact, plus **not bold**.",
    );
    assert.doesNotMatch(rendered, /\x1b\[1m/);
    assert.doesNotMatch(rendered, /\x1b\[3m/);
  });

  it("handles chunked streaming across markdown constructs", () => {
    const chunks = [
      "# Title\n",
      "Here is **bo",
      "ld** text\n",
      "- first item\n",
      "- [x] done\n",
      "1. step one\n",
      "> quoted text\n",
      "---\n",
    ];

    let output = "";
    const renderer = new StreamingMarkdownRenderer({
      write: (text) => {
        output += text;
      },
      color: true,
      columns: 40,
    });

    for (const chunk of chunks) renderer.push(chunk);
    renderer.flush();

    const plain = stripAnsi(output);
    assert.match(plain, /^Title\n/);
    assert.match(plain, /Here is bold text\n• first item\n/);
    assert.match(plain, /\[✓\] done\n/);
    assert.match(plain, /1\. step one\n/);
    assert.match(plain, /│ quoted text\n/);
    assert.match(plain, /─{10,}\n/);
  });

  it("renders fenced code blocks with clean copyable lines", () => {
    const md = [
      "```ts",
      'const greeting = "hello"; // comment',
      "```",
      "",
    ].join("\n");

    const rendered = renderMarkdown(md, { color: true, columns: 40 });
    const plain = stripAnsi(rendered);

    assert.match(plain, /─── ts ─+/);
    assert.match(plain, /\nconst greeting = "hello"; \/\/ comment\n/);
    // Keywords and comments are highlighted
    assert.match(rendered, /\x1b\[35mconst\x1b\[39m/);
    assert.match(rendered, /\x1b\[32m"hello"\x1b\[39m/);
    assert.match(rendered, /\x1b\[90m\/\/ comment\x1b\[39m/);
  });

  it("renders aligned markdown tables with box borders", () => {
    const md = [
      "| Name | Count | Notes |",
      "| :--- | :---: | ---: |",
      "| `alpha` | 2 | **ok** |",
      "| beta | 100 | done |",
      "",
    ].join("\n");

    const plain = stripAnsi(renderMarkdown(md, { color: true }));
    const lines = plain.trimEnd().split("\n");

    assert.equal(lines.length, 6);
    assert.ok(lines[0].startsWith("┌"));
    assert.ok(lines[2].startsWith("├"));
    assert.ok(lines[5].startsWith("└"));
    assert.match(lines[1], /│ Name\s+│ Count │ Notes │/);
    assert.match(lines[3], /│ alpha │\s+2\s+│\s+ok │/);
  });

  it("passes raw markdown through unchanged when disabled", () => {
    const raw = "# Heading\n\n**bold** and `code`";
    let output = "";
    const renderer = new StreamingMarkdownRenderer({
      write: (text) => {
        output += text;
      },
      enabled: false,
    });
    renderer.push("# Heading\n");
    renderer.push("\n**bold** and `code`");
    renderer.flush();

    assert.equal(output, raw);
  });

  it("flushes unclosed code fences and resets ANSI on reset()", () => {
    let output = "";
    const renderer = new StreamingMarkdownRenderer({
      write: (text) => {
        output += text;
      },
      color: true,
    });
    renderer.push("```js\nconst a = 1;");
    renderer.flush();
    assert.match(stripAnsi(output), /─── js ─+\nconst a = 1;\n─+/);

    let resetOutput = "";
    const aborted = new StreamingMarkdownRenderer({
      write: (text) => {
        resetOutput += text;
      },
      color: true,
    });
    aborted.push("Hello\n");
    aborted.reset();
    assert.ok(resetOutput.endsWith("\x1b[0m"));
  });
});
