/** Text helpers for reading child messages and shaping output. */

/** Flattens pi message content (string | content blocks) to plain text. */
export function extractTextFromContent(content: unknown): string {
  if (!content) return "";
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .filter((c): c is { type: string; text: string } =>
        !!c && typeof c === "object" && (c as { type?: string }).type === "text",
      )
      .map((c) => c.text)
      .join("\n");
  }
  return "";
}

/** Last assistant text in a message list, or "" when there is none. */
export function getFinalOutput(messages: unknown[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i] as { role?: string; content?: unknown } | undefined;
    if (msg?.role !== "assistant") continue;
    const text = extractTextFromContent(msg.content);
    if (text.trim()) return text;
  }
  return "";
}

/** Prose lines of a message, code fences stripped — used for the live status line. */
export function summarizeProse(text: string, maxLines = 3): string {
  const lines: string[] = [];
  let inCodeBlock = false;
  for (const line of text.split("\n")) {
    if (line.trimStart().startsWith("```")) {
      inCodeBlock = !inCodeBlock;
      continue;
    }
    if (!inCodeBlock && line.trim()) lines.push(line.trim());
    if (lines.length >= maxLines) break;
  }
  return lines.join(" ");
}

export function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

export function firstLines(text: string, count: number): string {
  return text.split("\n").slice(0, count).join("\n");
}
