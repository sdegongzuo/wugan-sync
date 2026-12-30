import { type DiffLine, diffLines } from "../sync/conflict-resolver";

type PreviewLine =
  DiffLine | { kind: "gap"; text: string; segments?: undefined };

const maxLineChars = 400;
const maxChangedChars = 200000;
const maxTotalChars = 160000;
function hashLine(text: string) {
  let hash = 2166136261;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return `${text.length}:${(hash >>> 0).toString(16)}`;
}
function clipLine(text: string) {
  if (text.length <= maxLineChars) return { text, clipped: false };
  return {
    text: `${text.slice(0, maxLineChars)}…[已截断 ${
      text.length - maxLineChars
    } 字符 #${hashLine(text)}]`,
    clipped: true,
  };
}

export function diffPreview(older: string, newer: string) {
  let truncated = false;
  const clip = (text: string) =>
    text
      .replace(/\r\n/g, "\n")
      .split("\n")
      .map((line) => {
        const result = clipLine(line);
        if (result.clipped) truncated = true;
        return result.text;
      });
  const rawA = older.replace(/\r\n/g, "\n").split("\n");
  const rawB = newer.replace(/\r\n/g, "\n").split("\n");
  if (rawA.length === rawB.length && rawA.every((line, i) => line === rawB[i]))
    return {
      lines: [] as PreviewLine[],
      omitted: 0,
      coarse: false,
      truncated: false,
    };
  const a = clip(older);
  const b = clip(newer);
  let lines: PreviewLine[];
  let omitted = 0;
  let coarse = false;
  if (a.length + b.length <= 800) {
    lines = diffLines(a.join("\n"), b.join("\n")) as PreviewLine[];
  } else {
    let start = 0;
    while (start < a.length && start < b.length && a[start] === b[start])
      start++;
    let end = 0;
    while (
      end < a.length - start &&
      end < b.length - start &&
      a[a.length - 1 - end] === b[b.length - 1 - end]
    )
      end++;
    const left = a.slice(start, a.length - end);
    const right = b.slice(start, b.length - end);
    const leftChars = left.reduce((sum, line) => sum + line.length, 0);
    const rightChars = right.reduce((sum, line) => sum + line.length, 0);
    coarse =
      left.length + right.length > 4000 ||
      leftChars + rightChars > maxChangedChars;
    const leftLimit = Math.min(left.length, Math.max(400, 800 - right.length));
    const middle: DiffLine[] = coarse
      ? [
          ...left
            .slice(0, leftLimit)
            .map((text) => ({ kind: "del" as const, text })),
          ...right
            .slice(0, 800 - leftLimit)
            .map((text) => ({ kind: "add" as const, text })),
        ]
      : !left.length
        ? right.map((text) => ({ kind: "add", text }))
        : !right.length
          ? left.map((text) => ({ kind: "del", text }))
          : diffLines(left.join("\n"), right.join("\n"));
    omitted = coarse ? left.length + right.length - middle.length : 0;
    const all: DiffLine[] = [
      ...a.slice(0, start).map((text) => ({ kind: "same" as const, text })),
      ...middle,
      ...a
        .slice(a.length - end)
        .map((text) => ({ kind: "same" as const, text })),
    ];
    lines = [];
    let gap = 0;
    for (let i = 0; i < all.length; i++) {
      const line = all[i];
      const near =
        line.kind !== "same" ||
        all.slice(Math.max(0, i - 3), i + 4).some((x) => x.kind !== "same");
      if (!near) {
        gap++;
        omitted++;
        continue;
      }
      if (gap) {
        lines.push({ kind: "gap", text: `… 省略 ${gap} 行 …` });
        gap = 0;
      }
      lines.push(line);
    }
    if (gap) lines.push({ kind: "gap", text: `… 省略 ${gap} 行 …` });
  }
  if (lines.length > 800) {
    omitted += lines.slice(800).filter((x) => x.kind !== "gap").length;
    lines.length = 800;
  }
  let used = 0;
  const bounded: PreviewLine[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (used + line.text.length > maxTotalChars) {
      omitted += lines.slice(i).filter((x) => x.kind !== "gap").length;
      bounded.push({ kind: "gap", text: "… 其余内容过长已截断 …" });
      truncated = true;
      break;
    }
    used += line.text.length;
    bounded.push(line);
  }
  return { lines: bounded, omitted, coarse, truncated };
}
