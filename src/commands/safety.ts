import type { SlashCommand } from "./registry.ts";

export const safetyCommand: SlashCommand = {
  name: "safety",
  usage: "[on|off|model <id>|threshold <0-1>]",
  description: "Inspect or configure the safety decision model",
  subcommands: [
    { name: "on", description: "Enable the safety decision model" },
    { name: "off", description: "Disable the safety decision model" },
    {
      name: "model",
      usage: "<id>",
      description: "Set the safety decision model ID",
      expectsArgs: true,
    },
    {
      name: "threshold",
      usage: "<0-1>",
      description: "Set confidence threshold for auto-allowing",
      expectsArgs: true,
    },
  ],
  run(args, ctx) {
    const safety = ctx.agent.safety;
    if (!args) {
      ctx.write(
        `Safety: ${safety.enabled ? "on" : "off"} | model: ${safety.model} | threshold: ${safety.confidenceThreshold}`,
      );
      return;
    }
    const [sub, value] = args.split(/\s+/, 2);
    if (sub === "on") {
      safety.enabled = true;
      ctx.write("Safety decision model enabled.");
    } else if (sub === "off") {
      safety.enabled = false;
      ctx.write("Safety decision model disabled.");
    } else if (sub === "model" && value) {
      safety.model = value;
      ctx.write(`Safety decision model set to ${value}`);
    } else if (sub === "threshold" && value) {
      const num = Number(value);
      if (!Number.isFinite(num) || num < 0 || num > 1) {
        ctx.write("Threshold must be a number between 0 and 1.");
        return;
      }
      safety.confidenceThreshold = num;
      ctx.write(`Safety confidence threshold set to ${num}`);
    } else {
      ctx.write("Usage: /safety [on|off|model <id>|threshold <0-1>]");
    }
  },
};
