import { diff3Merge, diffComm } from "node-diff3";
import { compareStamp } from "../core/vector";
import { utf8 } from "../crypto/bytes";

type Stamp = { deviceId: string; createdAtMs: number };
type Named = Stamp & { path: string };
type Split = (s: string) => string[];
export type MergeOrder = { local?: Stamp; remote?: Stamp };
export type DiffSegment = { kind: "same" | "add" | "del"; text: string };
export type DiffLine = {
  kind: "same" | "add" | "del";
  text: string;
  segments?: DiffSegment[];
};

function normalizeEol(text: string) {
  return text.includes("\r") ? text.replace(/\r\n/g, "\n") : text;
}
function orderPair<T>(a: T, b: T, order?: MergeOrder): [T, T] {
  if (order?.local && order?.remote)
    return compareStamp(order.local, order.remote) <= 0 ? [a, b] : [b, a];
  return [a, b];
}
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
    locale: string | undefined,
    opts: { granularity: string }
  ) => { segment(s: string): Iterable<{ segment: string }> };
  if (typeof Segmenter !== "function") return;
  const locale =
    typeof navigator !== "undefined" && navigator.language
      ? navigator.language
      : undefined;
  const words = new Segmenter(locale, { granularity: "word" });
  return (s) => Array.from(words.segment(s), (p) => p.segment);
}
function tableRow(line: string) {
  const text = line.trim();
  if (!text.includes("|")) return;
  if (!text.startsWith("|") && !text.endsWith("|") && !/\s\|\s/.test(text))
    return;
  let cols = 1;
  for (let i = 0; i < text.length; i++)
    if (text[i] === "|" && text[i - 1] !== "\\") cols++;
  return cols;
}
type Fence = { ch: string; len: number };
function stepFence(line: string, fence?: Fence) {
  const marker = /^[ \t]*(`{3,}|~{3,})/.exec(line)?.[1];
  if (!marker) return { fence, marker: undefined };
  if (!fence) return { fence: { ch: marker[0], len: marker.length }, marker };
  if (
    marker[0] === fence.ch &&
    marker.length >= fence.len &&
    line.trim() === marker
  )
    return { fence: undefined, marker };
  return { fence, marker };
}
function fenceAt(lines: string[], end: number, initial?: Fence) {
  let fence = initial;
  for (let i = 0; i < end; i++) fence = stepFence(lines[i], fence).fence;
  return fence;
}
function structure(text: string, initial?: Fence) {
  const fences: string[] = [];
  const tables: number[] = [];
  let fence = initial;
  for (const line of text.split("\n")) {
    const stepped = stepFence(line, fence);
    if (stepped.marker) {
      fences.push(stepped.marker);
      fence = stepped.fence;
      continue;
    }
    if (fence) continue;
    const cols = tableRow(line);
    if (cols !== undefined) tables.push(cols);
  }
  return JSON.stringify([fences, tables]);
}
type YamlField =
  | { kind: "scalar"; raw: string }
  | { kind: "list"; style: "inline" | "block"; items: string[] };
function splitFrontmatter(text: string): { head?: string; body: string } {
  if (!text.startsWith("---\n") && text !== "---") return { body: text };
  const lines = text.split("\n");
  const end = lines.findIndex((s, i) => i > 0 && s.trim() === "---");
  if (end < 0) return { body: text };
  return {
    head: lines.slice(1, end).join("\n"),
    body: lines.slice(end + 1).join("\n"),
  };
}
function parseYaml(head: string) {
  const fields = new Map<string, YamlField>();
  const lines = head ? head.split("\n") : [];
  for (let i = 0; i < lines.length; ) {
    const line = lines[i];
    if (!line.trim()) {
      i++;
      continue;
    }
    if (line.trimStart().startsWith("#")) return;
    const m = /^([A-Za-z0-9_.\u4e00-\u9fff-]+):[ \t]*(.*)$/.exec(line);
    if (!m) return;
    const [, key, rest] = m;
    if (fields.has(key)) return;
    if (
      rest === "|" ||
      rest === ">" ||
      rest.startsWith("|") ||
      rest.startsWith(">")
    )
      return;
    if (rest.startsWith("[") && rest.endsWith("]")) {
      const inner = rest.slice(1, -1).trim();
      if (/[[\]{}]/.test(inner)) return;
      const items = inner
        ? inner
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean)
        : [];
      fields.set(key, { kind: "list", style: "inline", items });
      i++;
      continue;
    }
    if (rest === "") {
      const items: string[] = [];
      let j = i + 1;
      while (j < lines.length && /^[ \t]+-[ \t]+(.+)$/.test(lines[j])) {
        const item = /^[ \t]+-[ \t]+(.+)$/.exec(lines[j])?.[1]?.trim();
        if (!item) return;
        items.push(item);
        j++;
      }
      if (j < lines.length && /^[ \t]+\S/.test(lines[j])) return;
      if (items.length) {
        fields.set(key, { kind: "list", style: "block", items });
        i = j;
        continue;
      }
    }
    fields.set(key, { kind: "scalar", raw: rest });
    i++;
  }
  return fields;
}
function formatYaml(fields: Map<string, YamlField>) {
  const out: string[] = [];
  for (const [key, field] of fields) {
    if (field.kind === "scalar")
      out.push(field.raw ? `${key}: ${field.raw}` : `${key}:`);
    else if (field.style === "inline")
      out.push(`${key}: [${field.items.join(", ")}]`);
    else {
      out.push(`${key}:`);
      for (const item of field.items) out.push(`  - ${item}`);
    }
  }
  return out.join("\n");
}
function fieldEqual(a?: YamlField, b?: YamlField) {
  if (!a || !b) return a === b;
  if (a.kind !== b.kind) return false;
  if (a.kind === "scalar" && b.kind === "scalar") return a.raw === b.raw;
  if (a.kind === "list" && b.kind === "list")
    return (
      a.items.length === b.items.length &&
      a.items.every((v, i) => v === b.items[i])
    );
  return false;
}
function mergeLists(a: string[], o: string[], b: string[], order?: MergeOrder) {
  const delA = new Set(o.filter((x) => !a.includes(x)));
  const delB = new Set(o.filter((x) => !b.includes(x)));
  const addA = a.filter((x) => !o.includes(x));
  const addB = b.filter((x) => !o.includes(x));
  const [first, second] = orderPair(addA, addB, order);
  const kept = o.filter((x) => !delA.has(x) && !delB.has(x));
  const out: string[] = [];
  for (const item of [...kept, ...first, ...second])
    if (!out.includes(item)) out.push(item);
  return out;
}
function mergeFrontmatter(
  aHead: string | undefined,
  oHead: string | undefined,
  bHead: string | undefined,
  order?: MergeOrder
): { ok: true; head?: string } | { ok: false } {
  if (aHead === bHead || oHead === bHead) return { ok: true, head: aHead };
  if (aHead === oHead) return { ok: true, head: bHead };
  if (aHead === undefined || bHead === undefined) return { ok: false };
  const aMap = parseYaml(aHead);
  const bMap = parseYaml(bHead);
  const oMap =
    oHead === undefined ? new Map<string, YamlField>() : parseYaml(oHead);
  if (!aMap || !bMap || !oMap) return { ok: false };
  const [firstKeys, secondKeys] = orderPair(
    [...aMap.keys()],
    [...bMap.keys()],
    order
  );
  const keys = [...new Set([...oMap.keys(), ...firstKeys, ...secondKeys])];
  const merged = new Map<string, YamlField>();
  for (const key of keys) {
    const av = aMap.get(key);
    const ov = oMap.get(key);
    const bv = bMap.get(key);
    if (fieldEqual(av, bv) || fieldEqual(ov, bv)) {
      if (av) merged.set(key, av);
      continue;
    }
    if (fieldEqual(av, ov)) {
      if (bv) merged.set(key, bv);
      continue;
    }
    if (av?.kind === "list" && bv?.kind === "list") {
      const baseItems = ov?.kind === "list" ? ov.items : [];
      merged.set(key, {
        kind: "list",
        style:
          av.style === "block" || bv.style === "block" ? "block" : "inline",
        items: mergeLists(av.items, baseItems, bv.items, order),
      });
      continue;
    }
    return { ok: false };
  }
  return { ok: true, head: formatYaml(merged) };
}
function refine(parts: string[], split: Split) {
  const [a, o, b] = parts.map(split);
  if (Math.max(a.length, b.length, o.length) > 4096) return;
  const blocks = diff3Merge(a, o, b);
  if (blocks.every((block) => block.ok))
    return blocks.flatMap((block) => block.ok).join("");
}
function editSpan(base: string, next: string) {
  let start = 0;
  const maxPrefix = Math.min(base.length, next.length);
  while (start < maxPrefix && base[start] === next[start]) start++;
  let endBase = base.length;
  let endNext = next.length;
  while (
    endBase > start &&
    endNext > start &&
    base[endBase - 1] === next[endNext - 1]
  ) {
    endBase--;
    endNext--;
  }
  return { start, end: endBase, insert: next.slice(start, endNext) };
}
function disjointCharMerge([a, o, b]: string[]) {
  if (!o.length || Math.max(a.length, o.length, b.length) > 4096) return;
  const ea = editSpan(o, a);
  const eb = editSpan(o, b);
  // 1. Require at least 2 unchanged characters between edits to prevent word interleaving.
  if (ea.end + 2 <= eb.start)
    return (
      o.slice(0, ea.start) +
      ea.insert +
      o.slice(ea.end, eb.start) +
      eb.insert +
      o.slice(eb.end)
    );
  if (eb.end + 2 <= ea.start)
    return (
      o.slice(0, eb.start) +
      eb.insert +
      o.slice(eb.end, ea.start) +
      ea.insert +
      o.slice(ea.end)
    );
}
function trimCommonLines(a: string[], o: string[], b: string[]) {
  let pre = 0;
  while (
    pre < a.length &&
    pre < o.length &&
    pre < b.length &&
    a[pre] === o[pre] &&
    b[pre] === o[pre]
  )
    pre++;
  let suf = 0;
  while (
    suf < a.length - pre &&
    suf < o.length - pre &&
    suf < b.length - pre &&
    a[a.length - 1 - suf] === o[o.length - 1 - suf] &&
    b[b.length - 1 - suf] === o[o.length - 1 - suf]
  )
    suf++;
  return {
    prefix: o.slice(0, pre),
    suffix: suf ? o.slice(o.length - suf) : [],
    a: a.slice(pre, a.length - suf),
    o: o.slice(pre, o.length - suf),
    b: b.slice(pre, b.length - suf),
  };
}
function mergeBody(
  local: string,
  base: string,
  remote: string,
  order?: MergeOrder
): string | undefined {
  if (local === remote || base === remote) return local;
  if (local === base) return remote;
  const start = performance.now();
  const [a, o, b] = [local, base, remote].map((s) => s.split("\n"));
  if (Math.max(a.length, b.length, o.length) > 10000) return;
  if (base === "") {
    if (fenceAt(a, a.length) || fenceAt(b, b.length)) return;
    const [first, second] = orderPair(local, remote, order);
    return first.endsWith("\n") ? `${first}${second}` : `${first}\n${second}`;
  }
  const result: string[] = [];
  for (const block of diff3Merge(a, o, b)) {
    if (performance.now() - start > 150) return;
    if (block.ok) {
      result.push(...block.ok);
      continue;
    }
    const c = block.conflict;
    const trimmed = trimCommonLines(c.a, c.o, c.b);
    const fences = [
      fenceAt(a, c.aIndex),
      fenceAt(o, c.oIndex),
      fenceAt(b, c.bIndex),
    ];
    if (
      trimmed.o.length === 0 &&
      trimmed.a.length > 0 &&
      trimmed.b.length > 0 &&
      new Set(fences.map((f) => JSON.stringify(f ?? null))).size === 1
    ) {
      const baseFence = fenceAt(
        trimmed.prefix,
        trimmed.prefix.length,
        fences[1]
      );
      const aEnds = fenceAt(trimmed.a, trimmed.a.length, baseFence);
      const bEnds = fenceAt(trimmed.b, trimmed.b.length, baseFence);
      if (
        JSON.stringify(aEnds ?? null) === JSON.stringify(baseFence ?? null) &&
        JSON.stringify(bEnds ?? null) === JSON.stringify(baseFence ?? null)
      ) {
        const [first, second] = orderPair(trimmed.a, trimmed.b, order);
        result.push(
          ...trimmed.prefix,
          ...(trimmed.a.join("\n") === trimmed.b.join("\n")
            ? trimmed.a
            : [...first, ...second]),
          ...trimmed.suffix
        );
        continue;
      }
    }
    const parts = [c.a, c.o, c.b].map((p) => p.join("\n"));
    if (
      parts.some((p) => utf8(p).length > 65536) ||
      new Set(fences.map((f) => JSON.stringify(f ?? null))).size !== 1 ||
      new Set(parts.map((p, i) => structure(p, fences[i]))).size !== 1
    )
      return;
    let merged = refine(parts, sentences);
    if (merged === undefined) {
      const split = wordSplit();
      if (split) merged = refine(parts, split);
    }
    if (merged === undefined) merged = disjointCharMerge(parts);
    if (
      merged === undefined ||
      structure(merged, fences[1]) !== structure(parts[1], fences[1])
    )
      return;
    result.push(merged);
  }
  if (performance.now() - start > 150) return;
  return result.join("\n");
}
export function mergeText(
  local: string,
  base: string | undefined,
  remote: string,
  order?: MergeOrder
): string | undefined {
  const a = normalizeEol(local);
  const b = normalizeEol(remote);
  const o = base === undefined ? undefined : normalizeEol(base);
  if (a === b || o === b) return a;
  if (a === o) return b;
  if (o === undefined) {
    if (!a.trim()) return b;
    if (!b.trim()) return a;
    return;
  }
  if ([a, b, o].some((s) => s.includes("\0") || s.length > 1024 * 1024)) return;
  const sa = splitFrontmatter(a);
  const so = splitFrontmatter(o);
  const sb = splitFrontmatter(b);
  if (sa.head !== undefined || so.head !== undefined || sb.head !== undefined) {
    const head = mergeFrontmatter(sa.head, so.head, sb.head, order);
    if (!head.ok) return;
    const body = mergeBody(sa.body, so.body, sb.body, order);
    if (body === undefined) return;
    if (head.head === undefined) return body;
    return body ? `---\n${head.head}\n---\n${body}` : `---\n${head.head}\n---`;
  }
  return mergeBody(a, o, b, order);
}
export function diffSegments(oldText: string, newText: string): DiffSegment[] {
  const split = wordSplit() ?? ((s: string) => [...s]);
  const a = split(oldText);
  const b = split(newText);
  if (a.length + b.length > 2000)
    return [
      { kind: "del", text: oldText },
      { kind: "add", text: newText },
    ];
  const out: DiffSegment[] = [];
  for (const part of diffComm(a, b)) {
    if (part.common?.length)
      out.push({ kind: "same", text: part.common.join("") });
    else {
      if (part.buffer1?.length)
        out.push({ kind: "del", text: part.buffer1.join("") });
      if (part.buffer2?.length)
        out.push({ kind: "add", text: part.buffer2.join("") });
    }
  }
  return out;
}
export function diffLines(oldText: string, newText: string): DiffLine[] {
  const a = normalizeEol(oldText).split("\n");
  const b = normalizeEol(newText).split("\n");
  if (a.length + b.length > 4000)
    return [
      ...a.map((text) => ({ kind: "del" as const, text })),
      ...b.map((text) => ({ kind: "add" as const, text })),
    ];
  const out: DiffLine[] = [];
  for (const part of diffComm(a, b)) {
    if (part.common?.length) {
      for (const text of part.common) out.push({ kind: "same", text });
      continue;
    }
    const del = part.buffer1 ?? [];
    const add = part.buffer2 ?? [];
    const paired = del.length === add.length && del.length <= 20;
    for (let i = 0; i < del.length; i++) {
      const segs = paired ? diffSegments(del[i], add[i]) : undefined;
      out.push({
        kind: "del",
        text: del[i],
        segments: segs?.filter((s) => s.kind !== "add"),
      });
    }
    for (let i = 0; i < add.length; i++) {
      const segs = paired ? diffSegments(del[i], add[i]) : undefined;
      out.push({
        kind: "add",
        text: add[i],
        segments: segs?.filter((s) => s.kind !== "del"),
      });
    }
  }
  return out;
}
function suffix(path: string, tag: string) {
  const dot = path.lastIndexOf(".");
  const pos = dot > path.lastIndexOf("/") + 1 ? dot : path.length;
  return path.slice(0, pos) + tag + path.slice(pos);
}
export function shortConflictPath(path: string, atMs: number) {
  const d = new Date(atMs);
  const p = (n: number) => String(n).padStart(2, "0");
  return suffix(
    path,
    ` (冲突 ${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())})`
  );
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
