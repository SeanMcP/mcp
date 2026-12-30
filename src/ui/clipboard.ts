import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { promisify } from "node:util";
import type { ImageAttachment } from "../providers/types.ts";

const execFileAsync = promisify(execFile);

const IMAGE_EXTENSIONS: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
};

const MAX_IMAGE_BYTES = 20 * 1024 * 1024; // 20 MB

/**
 * Detect whether a pasted text payload is actually a file path to an image
 * (e.g. dragging an image file into the terminal or copying an image file in Finder).
 */
export async function tryLoadImageFromPastedPath(
  rawText: string,
): Promise<ImageAttachment | null> {
  const trimmed = rawText.trim();
  if (!trimmed || trimmed.includes("\n")) return null;

  const candidate = unquoteShellPath(trimmed);
  const ext = extname(candidate).toLowerCase();
  const mimeType = IMAGE_EXTENSIONS[ext];
  if (!mimeType) return null;

  try {
    const info = await stat(candidate);
    if (!info.isFile() || info.size === 0 || info.size > MAX_IMAGE_BYTES) {
      return null;
    }
    const buf = await readFile(candidate);
    return {
      mimeType,
      base64: buf.toString("base64"),
      label: candidate.split("/").pop(),
    };
  } catch {
    return null;
  }
}

export function unquoteShellPath(text: string): string {
  if (
    (text.startsWith("'") && text.endsWith("'")) ||
    (text.startsWith('"') && text.endsWith('"'))
  ) {
    return text.slice(1, -1);
  }
  // Handle backslash-escaped spaces/special chars from macOS Terminal / iTerm2 drag-drop
  return text.replace(/\\(.)/g, "$1");
}

/**
 * Read an image directly from the OS clipboard.
 * - macOS: uses `osascript` to inspect `clipboard info` and write PNGf / JPEGf / TIFF to a temp file.
 * - Linux: tries `wl-paste` (Wayland) or `xclip` (X11).
 */
export async function readClipboardImage(): Promise<ImageAttachment | null> {
  if (process.platform === "darwin") {
    return readMacClipboardImage();
  }
  if (process.platform === "linux") {
    return readLinuxClipboardImage();
  }
  return null;
}

async function readMacClipboardImage(): Promise<ImageAttachment | null> {
  let info = "";
  try {
    const res = await execFileAsync("osascript", ["-e", "clipboard info"], {
      timeout: 2000,
    });
    info = res.stdout ?? "";
  } catch {
    return null;
  }

  // Check if clipboard contains an image class
  let appleClass: string | null = null;
  let mimeType = "image/png";
  let ext = "png";
  if (info.includes("«class PNGf»")) {
    appleClass = "«class PNGf»";
    mimeType = "image/png";
    ext = "png";
  } else if (info.includes("«class JPEG»")) {
    appleClass = "«class JPEG»";
    mimeType = "image/jpeg";
    ext = "jpg";
  } else if (info.includes("«class TIFF»")) {
    appleClass = "«class TIFF»";
    mimeType = "image/png";
    ext = "tiff";
  } else if (info.includes("«class GIFf»")) {
    appleClass = "«class GIFf»";
    mimeType = "image/gif";
    ext = "gif";
  }

  if (!appleClass) {
    // Also check if Finder copied an image file onto the clipboard (`«class furl»`)
    if (info.includes("«class furl»")) {
      try {
        const res = await execFileAsync(
          "osascript",
          ["-e", "POSIX path of (the clipboard as «class furl»)"],
          { timeout: 2000 },
        );
        const filePath = (res.stdout ?? "").trim();
        if (filePath) {
          return await tryLoadImageFromPastedPath(filePath);
        }
      } catch {
        return null;
      }
    }
    return null;
  }

  const dir = await mkdtemp(join(tmpdir(), "mcp-clip-"));
  const rawPath = join(dir, `clip.${ext}`);
  const pngPath = join(dir, "clip.png");
  try {
    const script = [
      `set imgData to the clipboard as ${appleClass}`,
      `set f to open for access POSIX file "${rawPath}" with write permission`,
      `set eof f to 0`,
      `write imgData to f`,
      `close access f`,
    ].join("\n");
    await execFileAsync("osascript", ["-e", script], { timeout: 4000 });

    let finalPath = rawPath;
    if (ext === "tiff") {
      // Convert TIFF (common from macOS Preview/Screenshots) to PNG via built-in `sips`
      await execFileAsync("sips", ["-s", "format", "png", rawPath, "--out", pngPath], {
        timeout: 4000,
      });
      finalPath = pngPath;
    }

    const buf = await readFile(finalPath);
    if (buf.length === 0 || buf.length > MAX_IMAGE_BYTES) return null;
    return {
      mimeType,
      base64: buf.toString("base64"),
      label: "clipboard",
    };
  } catch {
    return null;
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

async function readLinuxClipboardImage(): Promise<ImageAttachment | null> {
  // Try Wayland wl-paste first
  try {
    const { stdout: types } = await execFileAsync(
      "wl-paste",
      ["--list-types"],
      { timeout: 1500 },
    );
    const typeList = types.split(/\r?\n/).map((s) => s.trim());
    const mime =
      typeList.find((t) => t === "image/png") ??
      typeList.find((t) => t === "image/jpeg") ??
      typeList.find((t) => t === "image/webp");
    if (mime) {
      const { stdout } = await execFileAsync("wl-paste", ["--type", mime], {
        encoding: "buffer",
        maxBuffer: MAX_IMAGE_BYTES,
        timeout: 3000,
      });
      if (stdout.length > 0) {
        return {
          mimeType: mime,
          base64: stdout.toString("base64"),
          label: "clipboard",
        };
      }
    }
  } catch {
    // Fall through to xclip
  }

  // Try X11 xclip
  try {
    const { stdout: targets } = await execFileAsync(
      "xclip",
      ["-selection", "clipboard", "-t", "TARGETS", "-o"],
      { timeout: 1500 },
    );
    const mime = ["image/png", "image/jpeg", "image/webp"].find((m) =>
      targets.includes(m),
    );
    if (mime) {
      const { stdout } = await execFileAsync(
        "xclip",
        ["-selection", "clipboard", "-t", mime, "-o"],
        {
          encoding: "buffer",
          maxBuffer: MAX_IMAGE_BYTES,
          timeout: 3000,
        },
      );
      if (stdout.length > 0) {
        return {
          mimeType: mime,
          base64: stdout.toString("base64"),
          label: "clipboard",
        };
      }
    }
  } catch {
    // No clipboard image
  }

  return null;
}

/**
 * Read plain text directly from the OS clipboard (used as a fallback for Ctrl+V
 * when no image is on the clipboard).
 */
export async function readClipboardText(): Promise<string | null> {
  if (process.platform === "darwin") {
    try {
      const { stdout } = await execFileAsync("pbpaste", [], {
        maxBuffer: MAX_IMAGE_BYTES,
        timeout: 2000,
      });
      return stdout.length > 0 ? stdout : null;
    } catch {
      return null;
    }
  }
  if (process.platform === "linux") {
    try {
      const { stdout } = await execFileAsync("wl-paste", ["--no-newline"], {
        maxBuffer: MAX_IMAGE_BYTES,
        timeout: 2000,
      });
      if (stdout.length > 0) return stdout;
    } catch {
      // Fall through to xclip
    }
    try {
      const { stdout } = await execFileAsync(
        "xclip",
        ["-selection", "clipboard", "-o"],
        { maxBuffer: MAX_IMAGE_BYTES, timeout: 2000 },
      );
      return stdout.length > 0 ? stdout : null;
    } catch {
      return null;
    }
  }
  return null;
}
