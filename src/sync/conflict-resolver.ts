import { diff3Merge } from "node-diff3";
import { compareStamp } from "../core/vector";
import { utf8 } from "../crypto/bytes";

type Stamp = { deviceId: string; createdAtMs: number };
type Named = Stamp & { path: string };
type Split = (s: string) => string[];
function sentences(text: string) {
  const parts = text.split(/([。！？；.!?;，,\n])/);
  const out: string[] = [];
  for (let i = 0; i < parts.length; i += 2)
    out.push(parts[i] + (parts[i + 1] ?? ""));
  return out;
}
function wordSplit(): Split | undefined {
  if (typeof Intl === "undefined" || !("Segmenter" in Intl)) return;
  const Segmenter = Reflect.get(Intl, "Segmenter") as new (
    locale: string,
    opts: { granularity: string }
  ) => { segment(s: string): Iterable<{ segment: string }> };
  if (typeof Segmenter !== "function") return;
  const words = new Segmenter("zh", { granularity: "word" });
  return (s) => Array.from(words.segment(s), (p) => p.segment);
}
function structure(text: string) {
  const fences = text.match(/^[ \t]*(?:`{3,}|~{3,})/gm) ?? [];
  const tables = text
    .split("\n")
    .filter((line) => line.includes("|"))
    .map((s) => s.split("|").length);
  return JSON.stringify([fences, tables]);
}
function front(lines: string[]) {
  if (lines[0]?.trim() !== "---") return -1;
  const end = lines.findIndex((s, i) => i > 0 && s.trim() === "---");
  return end < 0 ? lines.length : end;
}
function refine(parts: string[], split: Split) {
  const [a, o, b] = parts.map(split);
  if (Math.max(a.length, b.length, o.length) > 4096) return;
  const blocks = diff3Merge(a, o, b);
  if (blocks.every((block) => block.ok))
    return blocks.flatMap((block) => block.ok).join("");
}
export function mergeText(
  local: string,
  base: string | undefined,
  remote: string
): string | undefined {
  if (local === remote || base === remote) return local;
  if (local === base) return remote;
  if (
    base === undefined ||
    [local, remote, base].some(
      (s) => s.includes("\0") || s.length > 1024 * 1024
    )
  )
    return;
  const start = performance.now();
  const [a, o, b] = [local, base, remote].map((s) => s.split("\n"));
  if (Math.max(a.length, b.length, o.length) > 10000) return;
  const result: string[] = [];
  for (const block of diff3Merge(a, o, b)) {
    if (performance.now() - start > 150) return;
    if (block.ok) {
      result.push(...block.ok);
      continue;
    }
    const c = block.conflict;
    if (c.oIndex <= front(o) || c.aIndex <= front(a) || c.bIndex <= front(b))
      return;
    const parts = [c.a, c.o, c.b].map((p) => p.join("\n"));
    if (
      parts.some((p) => utf8(p).length > 65536) ||
      new Set(parts.map(structure)).size !== 1
    )
      return;
    let merged = refine(parts, sentences);
    if (merged === undefined) {
      const split = wordSplit();
      if (split) merged = refine(parts, split);
    }
    if (merged === undefined || structure(merged) !== structure(parts[1]))
      return;
    result.push(merged);
  }
  if (performance.now() - start > 150) return;
  return result.join("\n");
}
function suffix(path: string, tag: string) {
  const dot = path.lastIndexOf(".");
  const pos = dot > path.lastIndexOf("/") + 1 ? dot : path.length;
  return path.slice(0, pos) + tag + path.slice(pos);
}
export function conflictPath(path: string, stamp: Stamp) {
  const when = new Date(stamp.createdAtMs)
    .toISOString()
    .slice(0, 19)
    .replace(/[-:]/g, "")
    .replace("T", "-");
  return suffix(path, `.conflict-${stamp.deviceId}-${when}`);
}
export function caseCollision(a: Named, b: Named) {
  const [winner, loser] = compareStamp(a, b) < 0 ? [a, b] : [b, a];
  return {
    winner,
    loser,
    rename: {
      kind: "rename" as const,
      from: loser.path,
      to: suffix(loser.path, `.case-conflict-${loser.deviceId}`),
    },
  };
}
export function renameSteps(from: string, to: string) {
  if (from === to) return [];
  if (from.toLowerCase() !== to.toLowerCase()) return [to];
  return [`${from}.__wugan_case_tmp__`, to];
}
export function concurrentAction(
  local: "put" | "delete" | "rename",
  incoming: "put" | "delete" | "rename"
) {
  if (incoming === "delete") return "keep";
  if (local === "delete") return "restore";
  if (incoming === "rename") return "copy-before-rename";
  if (local === "rename") return "copy-incoming";
  return "merge";
}
