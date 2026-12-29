import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ThinkingDisplay } from "../src/ui/thinking.ts";

describe("ThinkingDisplay", () => {
  it("renders single-line live preview in compact mode and collapses to summary", () => {
    const writes: string[] = [];
    let clock = 1000;
    const display = new ThinkingDisplay({
      write: (text) => writes.push(text),
      mode: "compact",
      isTTY: true,
      color: false,
      columns: 60,
      now: () => clock,
    });

    display.push("First line of thought\n");
    clock = 2400;
    display.push("Checking src/ui/terminal.ts now");
    assert.equal(display.isActive(), true);
    assert.ok(writes.some((w) => w.includes("⋯ thinking: Checking src/ui/terminal.ts now")));

    display.finish();
    assert.equal(display.isActive(), false);
    const last = writes[writes.length - 1];
    assert.equal(last, "⋯ thought for 1.4s (7 words)\n");
  });

  it("renders a rolling tail box in tail mode and clears it on finish", () => {
    const writes: string[] = [];
    let clock = 500;
    const display = new ThinkingDisplay({
      write: (text) => writes.push(text),
      mode: "tail",
      isTTY: true,
      color: false,
      columns: 80,
      tailLines: 3,
      now: () => clock,
    });

    display.push("Line one\nLine two\nLine three\nLine four");
    const rendered = writes.find((w) => w.includes("│ Line four"));
    assert.ok(rendered);
    assert.ok(!rendered.includes("Line one"));
    assert.ok(rendered.includes("│ Line two"));
    assert.ok(rendered.includes("│ Line three"));

    clock = 1500;
    display.finish();
    assert.ok(writes.some((w) => w.includes("\x1b[1A")));
    assert.equal(writes[writes.length - 1], "⋯ thought for 1.0s (8 words)\n");
  });

  it("stays quiet during streaming on non-TTY and prints only the summary", () => {
    const writes: string[] = [];
    let clock = 0;
    const display = new ThinkingDisplay({
      write: (text) => writes.push(text),
      mode: "compact",
      isTTY: false,
      color: false,
      now: () => clock,
    });

    display.push("Silent reasoning");
    assert.deepEqual(writes, []);
    clock = 500;
    display.finish();
    assert.deepEqual(writes, ["⋯ thought for 0.5s (2 words)\n"]);
  });
});
