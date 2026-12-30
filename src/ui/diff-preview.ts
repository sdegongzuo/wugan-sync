import { type DiffLine, diffLines } from "../sync/conflict-resolver";

type PreviewLine =
  DiffLine | { kind: "gap"; text: string; segments?: undefined };

export function diffPreview(older: string, newer: string) {
  const a = older.replace(/\r\n/g, "\n").split("\n");
  const b = newer.replace(/\r\n/g, "\n").split("\n");
  if (a.length === b.length && a.every((line, i) => line === b[i]))
    return { lines: [] as PreviewLine[], omitted: 0, coarse: false };
  if (a.length + b.length <= 800)
    return {
      lines: diffLines(older, newer) as PreviewLine[],
      omitted: 0,
      coarse: false,
    };
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let end = 0;
  while (
    end < a.length - start &&
    end < b.length - start &&
    a[a.length - 1 - end] === b[b.length - 1 - end]
  )
    end++;
  const left = a.slice(start, a.length - end);
  const right = b.slice(start, b.length - end);
  const coarse = left.length + right.length > 4000;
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
  let omitted = coarse ? left.length + right.length - middle.length : 0;
  const all: DiffLine[] = [
    ...a.slice(0, start).map((text) => ({ kind: "same" as const, text })),
    ...middle,
    ...a.slice(a.length - end).map((text) => ({ kind: "same" as const, text })),
  ];
  const lines: PreviewLine[] = [];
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
  if (lines.length > 800) {
    omitted += lines.slice(800).filter((x) => x.kind !== "gap").length;
    lines.length = 800;
  }
  return { lines, omitted, coarse };
}
