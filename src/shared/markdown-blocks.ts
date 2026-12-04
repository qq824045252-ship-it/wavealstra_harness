/** Split only at blank lines outside fences so each settled top-level block stays valid Markdown. */
export function splitMarkdownStreamBlocks(text: string): string[] {
  const blocks: string[] = [];
  let current: string[] = [];
  let fence: string | null = null;
  for (const line of text.split("\n")) {
    const trimmed = line.trimStart();
    const marker = /^(```|~~~)/.exec(trimmed)?.[1];
    if (marker) {
      if (!fence) fence = marker;
      else if (marker === fence) fence = null;
    }
    if (!fence && line.trim() === "") {
      if (current.length > 0) { blocks.push(current.join("\n")); current = []; }
      continue;
    }
    current.push(line);
  }
  if (current.length > 0) blocks.push(current.join("\n"));
  return blocks.length > 0 ? blocks : [""];
}
