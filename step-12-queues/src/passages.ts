/**
 * Split a policy document into one passage per rule.
 *
 * A numbered rule like "1. ..." starts a new passage. Lines that belong to the
 * same rule stay together. Blank lines are ignored. This keeps each passage
 * about one rule, which makes the match, the citation and the answer line up.
 */
export function splitIntoPassages(content: string): Array<{
  lineStart: number;
  lineEnd: number;
  content: string;
}> {
  const lines = content.replace(/\r\n/g, "\n").split("\n");
  const passages: Array<{ lineStart: number; lineEnd: number; content: string; lines: string[] }> = [];
  let current: { lineStart: number; lineEnd: number; lines: string[] } | null = null;

  for (let index = 0; index < lines.length; index += 1) {
    const raw = lines[index] ?? "";
    const trimmed = raw.trim();
    const lineNumber = index + 1;
    if (!trimmed) continue;

    const isRuleStart = /^\d+[.)]\s+/.test(trimmed);
    if (isRuleStart || !current) {
      if (current && current.lines.length > 0) {
        passages.push({
          lineStart: current.lineStart,
          lineEnd: current.lineEnd,
          content: current.lines.join(" ").trim(),
          lines: current.lines,
        });
      }
      current = { lineStart: lineNumber, lineEnd: lineNumber, lines: [trimmed] };
    } else {
      current.lines.push(trimmed);
      current.lineEnd = lineNumber;
    }
  }

  if (current && current.lines.length > 0) {
    passages.push({
      lineStart: current.lineStart,
      lineEnd: current.lineEnd,
      content: current.lines.join(" ").trim(),
      lines: current.lines,
    });
  }

  // Fallback: if nothing looked like a rule, treat each non-empty line as a passage.
  if (passages.length === 0) {
    for (let index = 0; index < lines.length; index += 1) {
      const trimmed = (lines[index] ?? "").trim();
      if (!trimmed) continue;
      passages.push({
        lineStart: index + 1,
        lineEnd: index + 1,
        content: trimmed,
        lines: [trimmed],
      });
    }
  }

  return passages.map(({ lineStart, lineEnd, content }) => ({ lineStart, lineEnd, content }));
}
