import {
  diff3Merge,
  diff3MergeRegions,
  diffComm,
  diffIndices,
} from "node-diff3";
import { compareStamp } from "../core/vector";
import { utf8 } from "../crypto/bytes";

type Stamp = { deviceId: string; createdAtMs: number };
type Named = Stamp & { path: string };
type Split = (s: string) => string[];
export type MergeOrder = { local?: Stamp; remote?: Stamp };
export type MergedLineSource =
  | { kind: "local"; line: number }
  | { kind: "remote"; line: number }
  | { kind: "base"; line: number }
  | { kind: "merged" };
export type MergeWithProvenanceResult = {
  text: string;
  sources: MergedLineSource[];
};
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
type YamlFieldMeta = {
  field: YamlField;
  startLine: number;
  endLine: number;
  itemLines?: number[];
};
type FrontmatterSplit = {
  head?: string;
  body: string;
  closeLine?: number;
  bodyStart: number;
};
function splitFrontmatter(text: string): FrontmatterSplit {
  if (!text.startsWith("---\n") && text !== "---")
    return { body: text, bodyStart: 0 };
  const lines = text.split("\n");
  const end = lines.findIndex((s, i) => i > 0 && s.trim() === "---");
  if (end < 0) return { body: text, bodyStart: 0 };
  return {
    head: lines.slice(1, end).join("\n"),
    body: lines.slice(end + 1).join("\n"),
    closeLine: end,
    bodyStart: end + 1,
  };
}
function parseYamlWithRanges(
  head: string
): Map<string, YamlFieldMeta> | undefined {
  const fields = new Map<string, YamlFieldMeta>();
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
      fields.set(key, {
        field: { kind: "list", style: "inline", items },
        startLine: i,
        endLine: i + 1,
      });
      i++;
      continue;
    }
    if (rest === "") {
      const items: string[] = [];
      const itemLines: number[] = [];
      let j = i + 1;
      while (j < lines.length && /^[ \t]+-[ \t]+(.+)$/.test(lines[j])) {
        const item = /^[ \t]+-[ \t]+(.+)$/.exec(lines[j])?.[1]?.trim();
        if (!item) return;
        items.push(item);
        itemLines.push(j);
        j++;
      }
      if (j < lines.length && /^[ \t]+\S/.test(lines[j])) return;
      if (items.length) {
        fields.set(key, {
          field: { kind: "list", style: "block", items },
          startLine: i,
          endLine: j,
          itemLines,
        });
        i = j;
        continue;
      }
    }
    fields.set(key, {
      field: { kind: "scalar", raw: rest },
      startLine: i,
      endLine: i + 1,
    });
    i++;
  }
  return fields;
}
function formatYamlFieldLines(key: string, field: YamlField): string[] {
  if (field.kind === "scalar")
    return [field.raw ? `${key}: ${field.raw}` : `${key}:`];
  if (field.style === "inline") return [`${key}: [${field.items.join(", ")}]`];
  return [`${key}:`, ...field.items.map((item) => `  - ${item}`)];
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
function mapFieldFromMeta(
  kind: "local" | "remote",
  meta: YamlFieldMeta,
  outLen: number
): MergedLineSource[] {
  if (meta.endLine - meta.startLine === outLen) {
    return Array.from({ length: outLen }, (_, idx) => ({
      kind,
      line: 1 + meta.startLine + idx,
    }));
  }
  return Array.from({ length: outLen }, () => ({ kind: "merged" }));
}
function mergeFrontmatterWithProvenance(
  aHead: string | undefined,
  oHead: string | undefined,
  bHead: string | undefined,
  order?: MergeOrder
):
  | {
      ok: true;
      head?: string;
      sources: MergedLineSource[];
      closeFrom: "local" | "remote";
    }
  | { ok: false } {
  const linesOf = (h: string | undefined) =>
    h === undefined ? [] : h.split("\n");
  if (aHead === bHead || oHead === bHead) {
    const srcKind = aHead !== undefined ? "local" : "remote";
    return {
      ok: true,
      head: aHead,
      sources: linesOf(aHead).map((_, i) => ({ kind: srcKind, line: 1 + i })),
      closeFrom: aHead !== undefined ? "local" : "remote",
    };
  }
  if (aHead === oHead) {
    const srcKind = bHead !== undefined ? "remote" : "local";
    return {
      ok: true,
      head: bHead,
      sources: linesOf(bHead).map((_, i) => ({ kind: srcKind, line: 1 + i })),
      closeFrom: bHead !== undefined ? "remote" : "local",
    };
  }
  if (aHead === undefined || bHead === undefined) return { ok: false };
  const aMap = parseYamlWithRanges(aHead);
  const bMap = parseYamlWithRanges(bHead);
  const oMap =
    oHead === undefined
      ? new Map<string, YamlFieldMeta>()
      : parseYamlWithRanges(oHead);
  if (!aMap || !bMap || !oMap) return { ok: false };
  const [firstKeys, secondKeys] = orderPair(
    [...aMap.keys()],
    [...bMap.keys()],
    order
  );
  const keys = [...new Set([...oMap.keys(), ...firstKeys, ...secondKeys])];
  const outLines: string[] = [];
  const outSources: MergedLineSource[] = [];
  for (const key of keys) {
    const am = aMap.get(key);
    const om = oMap.get(key);
    const bm = bMap.get(key);
    const av = am?.field;
    const ov = om?.field;
    const bv = bm?.field;
    if (fieldEqual(av, bv) || fieldEqual(ov, bv)) {
      if (av && am) {
        const lines = formatYamlFieldLines(key, av);
        outLines.push(...lines);
        outSources.push(...mapFieldFromMeta("local", am, lines.length));
      }
      continue;
    }
    if (fieldEqual(av, ov)) {
      if (bv && bm) {
        const lines = formatYamlFieldLines(key, bv);
        outLines.push(...lines);
        outSources.push(...mapFieldFromMeta("remote", bm, lines.length));
      }
      continue;
    }
    if (av?.kind === "list" && bv?.kind === "list" && am && bm) {
      const baseItems = ov?.kind === "list" ? ov.items : [];
      const style =
        av.style === "block" || bv.style === "block" ? "block" : "inline";
      const items = mergeLists(av.items, baseItems, bv.items, order);
      const lines = formatYamlFieldLines(key, { kind: "list", style, items });
      outLines.push(...lines);
      if (style === "inline") {
        outSources.push(...lines.map(() => ({ kind: "merged" as const })));
      } else {
        // 2. Map block list header and each item line back to its originating side when format is unchanged.
        if (av.style === "block")
          outSources.push({ kind: "local", line: 1 + am.startLine });
        else if (bv.style === "block")
          outSources.push({ kind: "remote", line: 1 + bm.startLine });
        else outSources.push({ kind: "merged" });
        const aItemPos = new Map<string, number>();
        if (av.style === "block" && am.itemLines) {
          for (let k = 0; k < av.items.length; k++) {
            if (!aItemPos.has(av.items[k]))
              aItemPos.set(av.items[k], 1 + am.itemLines[k]);
          }
        }
        const bItemPos = new Map<string, number>();
        if (bv.style === "block" && bm.itemLines) {
          for (let k = 0; k < bv.items.length; k++) {
            if (!bItemPos.has(bv.items[k]))
              bItemPos.set(bv.items[k], 1 + bm.itemLines[k]);
          }
        }
        const baseSet = new Set(baseItems);
        for (const item of items) {
          const inA = av.items.includes(item);
          const inB = bv.items.includes(item);
          const inO = baseSet.has(item);
          const la = aItemPos.get(item);
          const lb = bItemPos.get(item);
          if (inO) {
            if (la !== undefined) outSources.push({ kind: "local", line: la });
            else if (lb !== undefined)
              outSources.push({ kind: "remote", line: lb });
            else outSources.push({ kind: "merged" });
          } else if (inA && !inB && la !== undefined) {
            outSources.push({ kind: "local", line: la });
          } else if (inB && !inA && lb !== undefined) {
            outSources.push({ kind: "remote", line: lb });
          } else if (la !== undefined) {
            outSources.push({ kind: "local", line: la });
          } else if (lb !== undefined) {
            outSources.push({ kind: "remote", line: lb });
          } else {
            outSources.push({ kind: "merged" });
          }
        }
      }
      continue;
    }
    return { ok: false };
  }
  return {
    ok: true,
    head: outLines.join("\n"),
    sources: outSources,
    closeFrom: "local",
  };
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
function arraysEqual(a: readonly string[], b: readonly string[]) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}
function buildOToAMap(o: readonly string[], a: readonly string[]): number[] {
  const map = new Array<number>(o.length).fill(-1);
  let oi = 0;
  let ai = 0;
  for (const hunk of diffIndices(o, a)) {
    const [oStart, oLen] = hunk.buffer1;
    const [aStart, aLen] = hunk.buffer2;
    while (oi < oStart && ai < aStart) {
      map[oi++] = ai++;
    }
    oi = oStart + oLen;
    ai = aStart + aLen;
  }
  while (oi < o.length && ai < a.length) {
    map[oi++] = ai++;
  }
  return map;
}
function resolveStableOStartInA(
  regions: ReturnType<typeof diff3MergeRegions<string>>,
  idx: number,
  a: readonly string[],
  o: readonly string[],
  getOToA: () => number[]
): number {
  const region = regions[idx];
  if (!region.stable || region.buffer !== "o") return -1;
  if (region.bufferStart === 0) return 0;
  const oEnd = region.bufferStart + region.bufferLength;
  if (oEnd === o.length) return a.length - region.bufferLength;
  if (idx > 0) {
    const prev = regions[idx - 1];
    if (prev.stable && prev.buffer === "a") {
      return prev.bufferStart + prev.bufferLength;
    }
    if (!prev.stable) {
      return prev.aStart + prev.aLength;
    }
  }
  if (idx + 1 < regions.length) {
    const next = regions[idx + 1];
    if (next.stable && next.buffer === "a") {
      return next.bufferStart - region.bufferLength;
    }
    if (!next.stable) {
      return next.aStart - region.bufferLength;
    }
  }
  const map = getOToA();
  const mapped = map[region.bufferStart];
  return mapped !== undefined ? mapped : -1;
}
function mergeBodyWithProvenance(
  local: string,
  base: string,
  remote: string,
  order?: MergeOrder
): MergeWithProvenanceResult | undefined {
  if (local === remote || base === remote) {
    return {
      text: local,
      sources: local.split("\n").map((_, i) => ({ kind: "local", line: i })),
    };
  }
  if (local === base) {
    return {
      text: remote,
      sources: remote.split("\n").map((_, i) => ({ kind: "remote", line: i })),
    };
  }
  const start = performance.now();
  const [a, o, b] = [local, base, remote].map((s) => s.split("\n"));
  if (Math.max(a.length, b.length, o.length) > 10000) return;
  if (base === "") {
    if (fenceAt(a, a.length) || fenceAt(b, b.length)) return;
    const [first, second] = orderPair(
      { text: local, kind: "local" as const, lines: a },
      { text: remote, kind: "remote" as const, lines: b },
      order
    );
    const hasTrailingNl = first.text.endsWith("\n");
    const text = hasTrailingNl
      ? `${first.text}${second.text}`
      : `${first.text}\n${second.text}`;
    const firstLines = hasTrailingNl
      ? first.lines.slice(0, first.lines.length - 1)
      : first.lines;
    const sources: MergedLineSource[] = [
      ...firstLines.map((_, i) => ({ kind: first.kind, line: i })),
      ...second.lines.map((_, i) => ({ kind: second.kind, line: i })),
    ];
    return { text, sources };
  }
  const regions = diff3MergeRegions(a, o, b);
  let cachedOToA: number[] | undefined;
  const getOToA = () => {
    if (!cachedOToA) cachedOToA = buildOToAMap(o, a);
    return cachedOToA;
  };
  const result: string[] = [];
  const sources: MergedLineSource[] = [];
  for (let rIdx = 0; rIdx < regions.length; rIdx++) {
    if (performance.now() - start > 150) return;
    const region = regions[rIdx];
    if (region.stable) {
      const content = region.bufferContent;
      result.push(...content);
      if (region.buffer === "a") {
        for (let i = 0; i < content.length; i++)
          sources.push({ kind: "local", line: region.bufferStart + i });
      } else if (region.buffer === "b") {
        for (let i = 0; i < content.length; i++)
          sources.push({ kind: "remote", line: region.bufferStart + i });
      } else {
        const aStart = resolveStableOStartInA(regions, rIdx, a, o, getOToA);
        for (let i = 0; i < content.length; i++) {
          const ai = aStart + i;
          if (ai >= 0 && ai < a.length && a[ai] === content[i]) {
            sources.push({ kind: "local", line: ai });
          } else {
            sources.push({ kind: "base", line: region.bufferStart + i });
          }
        }
      }
      continue;
    }
    // 3. Mirror diff3Merge excludeFalseConflicts behavior while tracking exact winning branch provenance.
    if (arraysEqual(region.aContent, region.bContent)) {
      const [winner] = orderPair(
        { kind: "local" as const, start: region.aStart },
        { kind: "remote" as const, start: region.bStart },
        order
      );
      result.push(...region.aContent);
      for (let i = 0; i < region.aContent.length; i++) {
        sources.push({ kind: winner.kind, line: winner.start + i });
      }
      continue;
    }
    const c = {
      a: region.aContent,
      aIndex: region.aStart,
      o: region.oContent,
      oIndex: region.oStart,
      b: region.bContent,
      bIndex: region.bStart,
    };
    const trimmed = trimCommonLines(c.a, c.o, c.b);
    const preLen = trimmed.prefix.length;
    const sufLen = trimmed.suffix.length;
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
        result.push(...trimmed.prefix);
        for (let i = 0; i < preLen; i++)
          sources.push({ kind: "local", line: c.aIndex + i });
        if (trimmed.a.join("\n") === trimmed.b.join("\n")) {
          const [winner] = orderPair(
            { kind: "local" as const, start: c.aIndex + preLen },
            { kind: "remote" as const, start: c.bIndex + preLen },
            order
          );
          result.push(...trimmed.a);
          for (let i = 0; i < trimmed.a.length; i++)
            sources.push({ kind: winner.kind, line: winner.start + i });
        } else {
          const [first, second] = orderPair(
            {
              kind: "local" as const,
              lines: trimmed.a,
              start: c.aIndex + preLen,
            },
            {
              kind: "remote" as const,
              lines: trimmed.b,
              start: c.bIndex + preLen,
            },
            order
          );
          result.push(...first.lines, ...second.lines);
          for (let i = 0; i < first.lines.length; i++)
            sources.push({ kind: first.kind, line: first.start + i });
          for (let i = 0; i < second.lines.length; i++)
            sources.push({ kind: second.kind, line: second.start + i });
        }
        result.push(...trimmed.suffix);
        const sufAStart = c.aIndex + c.a.length - sufLen;
        for (let i = 0; i < sufLen; i++)
          sources.push({ kind: "local", line: sufAStart + i });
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
    const mergedLines = merged.split("\n");
    result.push(merged);
    for (let i = 0; i < mergedLines.length; i++)
      sources.push({ kind: "merged" });
  }
  if (performance.now() - start > 150) return;
  return { text: result.join("\n"), sources };
}
function offsetSources(
  sources: readonly MergedLineSource[],
  localOffset: number,
  baseOffset: number,
  remoteOffset: number
): MergedLineSource[] {
  return sources.map((s) => {
    if (s.kind === "local")
      return { kind: "local", line: s.line + localOffset };
    if (s.kind === "remote")
      return { kind: "remote", line: s.line + remoteOffset };
    if (s.kind === "base") return { kind: "base", line: s.line + baseOffset };
    return s;
  });
}
export function mergeTextWithProvenance(
  local: string,
  base: string | undefined,
  remote: string,
  order?: MergeOrder
): MergeWithProvenanceResult | undefined {
  const a = normalizeEol(local);
  const b = normalizeEol(remote);
  const o = base === undefined ? undefined : normalizeEol(base);
  if (a === b || o === b) {
    return {
      text: a,
      sources: a.split("\n").map((_, i) => ({ kind: "local", line: i })),
    };
  }
  if (a === o) {
    return {
      text: b,
      sources: b.split("\n").map((_, i) => ({ kind: "remote", line: i })),
    };
  }
  if (o === undefined) {
    if (!a.trim()) {
      return {
        text: b,
        sources: b.split("\n").map((_, i) => ({ kind: "remote", line: i })),
      };
    }
    if (!b.trim()) {
      return {
        text: a,
        sources: a.split("\n").map((_, i) => ({ kind: "local", line: i })),
      };
    }
    return;
  }
  if ([a, b, o].some((s) => s.includes("\0") || s.length > 1024 * 1024)) return;
  const sa = splitFrontmatter(a);
  const so = splitFrontmatter(o);
  const sb = splitFrontmatter(b);
  if (sa.head !== undefined || so.head !== undefined || sb.head !== undefined) {
    const head = mergeFrontmatterWithProvenance(
      sa.head,
      so.head,
      sb.head,
      order
    );
    if (!head.ok) return;
    const body = mergeBodyWithProvenance(sa.body, so.body, sb.body, order);
    if (body === undefined) return;
    const bodySources = offsetSources(
      body.sources,
      sa.bodyStart,
      so.bodyStart,
      sb.bodyStart
    );
    if (head.head === undefined) {
      return { text: body.text, sources: bodySources };
    }
    const openSource: MergedLineSource =
      sa.head !== undefined
        ? { kind: "local", line: 0 }
        : { kind: "remote", line: 0 };
    const closeSource: MergedLineSource =
      head.closeFrom === "local" && sa.closeLine !== undefined
        ? { kind: "local", line: sa.closeLine }
        : sb.closeLine !== undefined
          ? { kind: "remote", line: sb.closeLine }
          : { kind: "merged" };
    const text = body.text
      ? `---\n${head.head}\n---\n${body.text}`
      : `---\n${head.head}\n---`;
    const headLinesCount = head.head.split("\n").length;
    const headSources =
      head.sources.length === headLinesCount
        ? head.sources
        : Array.from({ length: headLinesCount }, () => ({
            kind: "merged" as const,
          }));
    const sources: MergedLineSource[] = body.text
      ? [openSource, ...headSources, closeSource, ...bodySources]
      : [openSource, ...headSources, closeSource];
    return { text, sources };
  }
  return mergeBodyWithProvenance(a, o, b, order);
}
export function mergeText(
  local: string,
  base: string | undefined,
  remote: string,
  order?: MergeOrder
): string | undefined {
  return mergeTextWithProvenance(local, base, remote, order)?.text;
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
