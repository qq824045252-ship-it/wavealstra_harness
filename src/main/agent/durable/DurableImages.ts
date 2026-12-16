import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
type DurableImageItem = { type: "image"; data: string; mimeType: string } | { type: "text"; text: string };

const extensions: Record<string, string> = { "image/png": ".png", "image/jpeg": ".jpg", "image/gif": ".gif", "image/webp": ".webp" };

/** Images remain model content even when disk persistence fails after a script's side effects. */
export async function persistDurableImages(items: readonly DurableImageItem[], directory: string): Promise<{ content: DurableImageItem[]; paths: string[] }> {
  const content: DurableImageItem[] = [], paths = new Set<string>();
  const labels = new Map<string, Promise<string>>();
  for (const item of items) {
    if (item.type === "image") {
      const key = `${item.mimeType}:${item.data}`;
      let label = labels.get(key);
      if (!label) {
        label = (async () => {
          const bytes = Buffer.from(item.data, "base64");
          try {
            const extension = extensions[item.mimeType];
            if (!extension) throw new Error(`Unsupported image type: ${item.mimeType}`);
            const file = join(resolve(directory), createHash("sha256").update(item.mimeType).update(bytes).digest("hex") + extension);
            await mkdir(directory, { recursive: true, mode: 0o700 });
            try { await writeFile(file, bytes, { flag: "wx", mode: 0o600 }); }
            catch (error) {
              if ((error as NodeJS.ErrnoException).code !== "EEXIST" || !(await readFile(file)).equals(bytes)) throw error;
            }
            paths.add(file);
            return `[Image saved to ${file} (${item.mimeType}, ${bytes.length} bytes)]`;
          } catch (error) {
            return `[Image (${item.mimeType}, ${bytes.length} bytes) could not be saved: ${error instanceof Error ? error.message : String(error)}]`;
          }
        })();
        labels.set(key, label);
      }
      content.push({ type: "text", text: await label });
    }
    content.push(item);
  }
  return { content, paths: [...paths] };
}
