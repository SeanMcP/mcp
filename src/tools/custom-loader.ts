import { pathToFileURL } from "node:url";
import type { Tool } from "./types.ts";

function isTool(value: unknown): value is Tool {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.name === "string" &&
    typeof candidate.description === "string" &&
    typeof candidate.parameters === "object" &&
    typeof candidate.execute === "function"
  );
}

export async function loadCustomTools(
  filePaths: string[],
  onWarning?: (msg: string) => void,
): Promise<Tool[]> {
  const loaded: Tool[] = [];

  for (const filePath of filePaths) {
    try {
      const mod = (await import(pathToFileURL(filePath).href)) as {
        default?: unknown;
        tool?: unknown;
        tools?: unknown;
      };
      const candidate = mod.default ?? mod.tools ?? mod.tool;
      const items = Array.isArray(candidate) ? candidate : [candidate];
      for (const item of items) {
        if (isTool(item)) {
          loaded.push({ ...item, source: "custom" });
        }
      }
    } catch (err) {
      onWarning?.(
        `Skipped custom tool "${filePath}": ${(err as Error).message}`,
      );
    }
  }

  return loaded;
}
