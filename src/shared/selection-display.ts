/** 芯片文本补足的截断上限（元素文本可能很长，如点中 body） */
const CHIP_TEXT_MAX = 24;

/**
 * 抓取元素芯片的展示标签。
 *
 * 无 id、无 class 的元素基础标签会退化成纯 tag 名（三个不同 span 都是 "span"），
 * 同页抓多个时芯片无法区分，因此用元素文本补足；有 id/class 时标签已可辨认，不再加文本。
 */
export function selectionChipLabel(base: string, text?: string): string {
  if (!text || base.includes("#") || base.includes(".") || base.includes("「")) return base;
  const snippet = text.replace(/\s+/g, " ").trim();
  if (!snippet) return base;
  return `${base}「${snippet.length > CHIP_TEXT_MAX ? `${snippet.slice(0, CHIP_TEXT_MAX)}…` : snippet}」`;
}

/** Recover display-only element labels/comments from the stored Artifact Context. */
export function selectionLabelsFromPrompt(raw: string): string[] {
  const labels: string[] = [];
  for (const block of raw.split("\n[Artifact Context]").slice(1)) {
    const header = block.split("\ndocument excerpt:")[0];
    let current: { prefix: string; index: number } | undefined;
    for (const line of header.split("\n")) {
      const selection = /^(selection(?: \d+)?): (.+)$/.exec(line);
      if (selection) {
        current = undefined;
        if (selection[2] === "none" || selection[2].startsWith("unavailable (")) continue;
        labels.push(selection[2].replace(/ \[.*\]$/, ""));
        current = { prefix: selection[1], index: labels.length - 1 };
      } else if (current && line.startsWith(`${current.prefix} text: `)) {
        labels[current.index] = selectionChipLabel(labels[current.index], line.slice(`${current.prefix} text: `.length));
      } else if (current && line.startsWith(`${current.prefix} user comment (用户备注): `)) {
        try {
          const comment: unknown = JSON.parse(line.slice(`${current.prefix} user comment (用户备注): `.length));
          if (typeof comment === "string" && comment.trim()) labels[current.index] += `：${comment}`;
        } catch { /* Older/malformed context still shows its element label. */ }
      }
    }
  }
  return labels;
}
