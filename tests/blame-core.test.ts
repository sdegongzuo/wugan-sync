import { readFile } from "node:fs/promises";
import { EditorState } from "@codemirror/state";
import { diff3Merge } from "node-diff3";
import { parse } from "valibot";
import { describe, expect, test, vi } from "vitest";

vi.mock("obsidian", () => ({ Modal: class {} }));

import {
  BLAME_FLAG_CROSS_EPOCH,
  BLAME_FLAG_EDIT,
  BLAME_FLAG_MERGED,
  BLAME_FLAG_UNKNOWN,
  BLAME_MAX_JSON_BYTES,
  buildCommitBlame,
  CommitBlameSchema,
  decodeFileBlame,
  encodeFileBlame,
  foldOrigins,
  type LineOrigin,
  makeEditOrigin,
  splitLines,
  utf8ByteLength,
} from "../src/core/blame";
import { diffBlame, patienceMatch } from "../src/core/patience-diff";
import { Commit } from "../src/core/schema";
import { compareStamp } from "../src/core/vector";
import { decode, utf8 } from "../src/crypto/bytes";
import {
  type MergeOrder,
  mergeText,
  mergeTextWithProvenance,
} from "../src/sync/conflict-resolver";
import { applyDocChangesToOrigins } from "../src/ui/blame-cm-extension";
import { canJumpToHistory } from "../src/ui/blame-renderer";

// Reference copy of the pre-v2 mergeText algorithm for zero-drift fuzz verification.
function legacyMergeText(
  local: string,
  base: string | undefined,
  remote: string,
  order?: MergeOrder
): string | undefined {
  const norm = (s: string) => (s.includes("\r") ? s.replace(/\r\n/g, "\n") : s);
  const ord = <T>(a: T, b: T): [T, T] =>
    order?.local && order?.remote
      ? compareStamp(order.local, order.remote) <= 0
        ? [a, b]
        : [b, a]
      : [a, b];
  const sentences = (text: string) => {
    const parts = text.split(/([。！？；.!?;，,\n])/);
    const out: string[] = [];
    for (let i = 0; i < parts.length; i += 2)
      out.push(parts[i] + (parts[i + 1] ?? ""));
    return out;
  };
  const tableRow = (line: string) => {
    const text = line.trim();
    if (!text.includes("|")) return;
    if (!text.startsWith("|") && !text.endsWith("|") && !/\s\|\s/.test(text))
      return;
    let cols = 1;
    for (let i = 0; i < text.length; i++)
      if (text[i] === "|" && text[i - 1] !== "\\") cols++;
    return cols;
  };
  type Fence = { ch: string; len: number };
  const stepFence = (line: string, fence?: Fence) => {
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
  };
  const fenceAt = (lines: string[], end: number, initial?: Fence) => {
    let fence = initial;
    for (let i = 0; i < end; i++) fence = stepFence(lines[i], fence).fence;
    return fence;
  };
  const structure = (text: string, initial?: Fence) => {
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
  };
  const wordSplit = (): ((s: string) => string[]) | undefined => {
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
  };
  const refine = (parts: string[], split: (s: string) => string[]) => {
    const [a, o, b] = parts.map(split);
    if (Math.max(a.length, b.length, o.length) > 4096) return;
    const blocks = diff3Merge(a, o, b);
    if (blocks.every((block) => block.ok))
      return blocks.flatMap((block) => block.ok).join("");
  };
  const editSpan = (baseStr: string, nextStr: string) => {
    let start = 0;
    const maxPrefix = Math.min(baseStr.length, nextStr.length);
    while (start < maxPrefix && baseStr[start] === nextStr[start]) start++;
    let endBase = baseStr.length;
    let endNext = nextStr.length;
    while (
      endBase > start &&
      endNext > start &&
      baseStr[endBase - 1] === nextStr[endNext - 1]
    ) {
      endBase--;
      endNext--;
    }
    return { start, end: endBase, insert: nextStr.slice(start, endNext) };
  };
  const disjointCharMerge = ([a, o, b]: string[]) => {
    if (!o.length || Math.max(a.length, o.length, b.length) > 4096) return;
    const ea = editSpan(o, a);
    const eb = editSpan(o, b);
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
  };
  const trimCommonLines = (a: string[], o: string[], b: string[]) => {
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
  };
  type YamlField =
    | { kind: "scalar"; raw: string }
    | { kind: "list"; style: "inline" | "block"; items: string[] };
  const splitFm = (text: string): { head?: string; body: string } => {
    if (!text.startsWith("---\n") && text !== "---") return { body: text };
    const lines = text.split("\n");
    const end = lines.findIndex((s, i) => i > 0 && s.trim() === "---");
    if (end < 0) return { body: text };
    return {
      head: lines.slice(1, end).join("\n"),
      body: lines.slice(end + 1).join("\n"),
    };
  };
  const parseYaml = (head: string) => {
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
  };
  const formatYaml = (fields: Map<string, YamlField>) => {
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
  };
  const fieldEqual = (a?: YamlField, b?: YamlField) => {
    if (!a || !b) return a === b;
    if (a.kind !== b.kind) return false;
    if (a.kind === "scalar" && b.kind === "scalar") return a.raw === b.raw;
    if (a.kind === "list" && b.kind === "list")
      return (
        a.items.length === b.items.length &&
        a.items.every((v, i) => v === b.items[i])
      );
    return false;
  };
  const mergeLists = (a: string[], o: string[], b: string[]) => {
    const delA = new Set(o.filter((x) => !a.includes(x)));
    const delB = new Set(o.filter((x) => !b.includes(x)));
    const addA = a.filter((x) => !o.includes(x));
    const addB = b.filter((x) => !o.includes(x));
    const [first, second] = ord(addA, addB);
    const kept = o.filter((x) => !delA.has(x) && !delB.has(x));
    const out: string[] = [];
    for (const item of [...kept, ...first, ...second])
      if (!out.includes(item)) out.push(item);
    return out;
  };
  const mergeFm = (
    aHead: string | undefined,
    oHead: string | undefined,
    bHead: string | undefined
  ): { ok: true; head?: string } | { ok: false } => {
    if (aHead === bHead || oHead === bHead) return { ok: true, head: aHead };
    if (aHead === oHead) return { ok: true, head: bHead };
    if (aHead === undefined || bHead === undefined) return { ok: false };
    const aMap = parseYaml(aHead);
    const bMap = parseYaml(bHead);
    const oMap =
      oHead === undefined ? new Map<string, YamlField>() : parseYaml(oHead);
    if (!aMap || !bMap || !oMap) return { ok: false };
    const [firstKeys, secondKeys] = ord([...aMap.keys()], [...bMap.keys()]);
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
          items: mergeLists(av.items, baseItems, bv.items),
        });
        continue;
      }
      return { ok: false };
    }
    return { ok: true, head: formatYaml(merged) };
  };
  const mergeBody = (l: string, bs: string, r: string): string | undefined => {
    if (l === r || bs === r) return l;
    if (l === bs) return r;
    const [a, o, b] = [l, bs, r].map((s) => s.split("\n"));
    if (Math.max(a.length, b.length, o.length) > 10000) return;
    if (bs === "") {
      if (fenceAt(a, a.length) || fenceAt(b, b.length)) return;
      const [first, second] = ord(l, r);
      return first.endsWith("\n") ? `${first}${second}` : `${first}\n${second}`;
    }
    const result: string[] = [];
    for (const block of diff3Merge(a, o, b)) {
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
          const [first, second] = ord(trimmed.a, trimmed.b);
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
    return result.join("\n");
  };
  const a = norm(local);
  const b = norm(remote);
  const o = base === undefined ? undefined : norm(base);
  if (a === b || o === b) return a;
  if (a === o) return b;
  if (o === undefined) {
    if (!a.trim()) return b;
    if (!b.trim()) return a;
    return;
  }
  if ([a, b, o].some((s) => s.includes("\0") || s.length > 1024 * 1024)) return;
  const sa = splitFm(a);
  const so = splitFm(o);
  const sb = splitFm(b);
  if (sa.head !== undefined || so.head !== undefined || sb.head !== undefined) {
    const head = mergeFm(sa.head, so.head, sb.head);
    if (!head.ok) return;
    const body = mergeBody(sa.body, so.body, sb.body);
    if (body === undefined) return;
    if (head.head === undefined) return body;
    return body ? `---\n${head.head}\n---\n${body}` : `---\n${head.head}\n---`;
  }
  return mergeBody(a, o, b);
}

describe("blame core invariants & provenance merge", () => {
  test("1000-case randomized fuzz matches legacyMergeText byte-for-byte with valid sources length", () => {
    let seed = 0x12345678;
    const rand = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 0x100000000;
    };
    const pick = <T>(arr: readonly T[]): T =>
      arr[Math.floor(rand() * arr.length)];
    const vocab = [
      "",
      "---",
      "# 标题",
      "- [ ] 待办",
      "```",
      "const x = 1;",
      "| a | b |",
      "第一句话。第二句话。",
      "今天天气很好，适合整理笔记！",
      "普通行 alpha",
      "重复行",
    ];
    for (let i = 0; i < 1000; i++) {
      const hasFm = rand() < 0.35;
      const baseBodyLines = Array.from({ length: Math.floor(rand() * 8) }, () =>
        pick(vocab)
      );
      const mutateBody = (src: string[]) => {
        const out = [...src];
        const ops = Math.floor(rand() * 4);
        for (let k = 0; k < ops; k++) {
          const mode = Math.floor(rand() * 4);
          const pos = Math.floor(rand() * (out.length + 1));
          if (mode === 0) out.splice(pos, 0, pick(vocab));
          else if (mode === 1 && out.length > 0)
            out.splice(Math.min(pos, out.length - 1), 1);
          else if (mode === 2 && out.length > 0) {
            const idx = Math.min(pos, out.length - 1);
            out[idx] = out[idx].includes("。")
              ? out[idx].replace("第一句话。", "改写第一句。")
              : `${out[idx]} ${rand() < 0.5 ? "本地" : "远端"}`;
          } else {
            out.push(pick(vocab));
          }
        }
        return out.join("\n");
      };
      const baseFm = hasFm
        ? rand() < 0.5
          ? "---\ntitle: 基础\ntags: [a, b]\n---\n"
          : "---\ntitle: 基础\ntags:\n  - a\n  - b\n---\n"
        : "";
      const localFm = hasFm
        ? rand() < 0.5
          ? "---\ntitle: 基础\ntags: [a, b, c]\n---\n"
          : "---\ntitle: 基础\ntags:\n  - a\n  - b\n  - c\n---\n"
        : "";
      const remoteFm = hasFm
        ? rand() < 0.5
          ? "---\ntitle: 基础\ntags: [a, b, d]\n---\n"
          : "---\ntitle: 基础\ntags:\n  - a\n  - b\n  - d\n---\n"
        : "";
      const base = `${baseFm}${baseBodyLines.join("\n")}`;
      const local = `${localFm}${mutateBody(baseBodyLines)}`;
      const remote = `${remoteFm}${mutateBody(baseBodyLines)}`;
      const order: MergeOrder = {
        local: { deviceId: "devA", createdAtMs: rand() < 0.5 ? 100 : 200 },
        remote: { deviceId: "devB", createdAtMs: rand() < 0.5 ? 100 : 200 },
      };
      const expected = legacyMergeText(local, base, remote, order);
      const actual = mergeTextWithProvenance(local, base, remote, order);
      expect(actual?.text).toBe(expected);
      expect(mergeText(local, base, remote, order)).toBe(expected);
      if (actual) {
        expect(actual.sources.length).toBe(splitLines(actual.text).length);
      }
    }
  });

  test("provenance counter-examples: duplicate remote lines & refine sentence merge", () => {
    const base = "首行\n尾行";
    const local = "首行\n\n---\n尾行\n本地补充";
    const remote = "首行\n\n---\n远端新增\n尾行";
    const res = mergeTextWithProvenance(local, base, remote, {
      local: { deviceId: "devA", createdAtMs: 100 },
      remote: { deviceId: "devB", createdAtMs: 200 },
    });
    expect(res).toBeDefined();
    expect(res!.sources.length).toBe(splitLines(res!.text).length);

    // Sentence-level refine must mark synthesized line as kind === "merged"
    const sBase = "今天天气很好。明天去爬山。";
    const sLocal = "今天天气超级好。明天去爬山。";
    const sRemote = "今天天气很好。明天去海边。";
    const sRes = mergeTextWithProvenance(sLocal, sBase, sRemote);
    expect(sRes?.text).toBe("今天天气超级好。明天去海边。");
    expect(sRes?.sources).toEqual([{ kind: "merged" }]);

    // Pure concurrent append with duplicate content attributes winning branch accurately
    const aBase = "a\nb";
    const aLocal = "a\n- item\nb";
    const aRemote = "a\n- item\nb\n- item";
    const aRes = mergeTextWithProvenance(aLocal, aBase, aRemote, {
      local: { deviceId: "devA", createdAtMs: 100 },
      remote: { deviceId: "devB", createdAtMs: 200 },
    });
    expect(aRes).toBeDefined();
    const lastIdx = aRes!.sources.length - 1;
    expect(aRes!.sources[lastIdx]).toEqual({ kind: "remote", line: 3 });

    // Frontmatter block list preserves item provenance accurately
    const fmBase = "---\ntitle: T\ntags:\n  - base\n---\n正文";
    const fmLocal = "---\ntitle: T\ntags:\n  - base\n  - localTag\n---\n正文";
    const fmRemote = "---\ntitle: T\ntags:\n  - base\n  - remoteTag\n---\n正文";
    const fmRes = mergeTextWithProvenance(fmLocal, fmBase, fmRemote, {
      local: { deviceId: "devA", createdAtMs: 100 },
      remote: { deviceId: "devB", createdAtMs: 200 },
    });
    expect(fmRes).toBeDefined();
    const fmLines = splitLines(fmRes!.text);
    const localTagIdx = fmLines.indexOf("  - localTag");
    const remoteTagIdx = fmLines.indexOf("  - remoteTag");
    expect(fmRes!.sources[localTagIdx].kind).toBe("local");
    expect(fmRes!.sources[remoteTagIdx].kind).toBe("remote");
  });

  test("Patience diff anti-drift with repeated markdown lines and CRLF/LF invariance", () => {
    const baseText = [
      "# Heading",
      "",
      "```",
      "alpha",
      "```",
      "---",
      "- [ ] task one",
      "",
      "---",
      "- [ ] task two",
    ].join("\n");
    const baseOrigins: LineOrigin[] = splitLines(baseText).map((_, idx) =>
      makeEditOrigin("devA", idx + 1, 1000 + idx * 1000)
    );
    const inserted = [
      "# Heading",
      "",
      "```",
      "inserted code",
      "```",
      "---",
      "",
      "```",
      "alpha",
      "```",
      "---",
      "- [ ] task one",
      "",
      "---",
      "- [ ] task two",
    ].join("\n");
    const curOrigin = makeEditOrigin("devB", 5, 99000);
    const nextOrigins = diffBlame(baseText, baseOrigins, inserted, curOrigin);
    expect(nextOrigins.length).toBe(splitLines(inserted).length);
    // Unique anchors keep alpha, task one, task two mapped strictly to devA
    expect(nextOrigins[splitLines(inserted).indexOf("alpha")]).toEqual(
      baseOrigins[3]
    );
    expect(nextOrigins[splitLines(inserted).indexOf("- [ ] task one")]).toEqual(
      baseOrigins[6]
    );
    expect(nextOrigins[splitLines(inserted).indexOf("- [ ] task two")]).toEqual(
      baseOrigins[9]
    );
    expect(nextOrigins[splitLines(inserted).indexOf("inserted code")]).toEqual(
      curOrigin
    );

    // Pure CRLF conversion yields zero attribution changes
    const crlf = baseText.replace(/\n/g, "\r\n");
    const crlfOrigins = diffBlame(baseText, baseOrigins, crlf, curOrigin);
    expect(crlfOrigins).toEqual(baseOrigins);

    // patienceMatch pairs strictly increase
    const pairs = patienceMatch(
      ["x", "a", "x", "b"],
      ["x", "c", "a", "x", "b"]
    );
    for (let i = 1; i < pairs.length; i++) {
      expect(pairs[i][0]).toBeGreaterThan(pairs[i - 1][0]);
      expect(pairs[i][1]).toBeGreaterThan(pairs[i - 1][1]);
    }
  });

  test("foldOrigins collapses >1024 origins into flag=4 and buildCommitBlame trims to 64 KiB budget", () => {
    const origins: LineOrigin[] = Array.from({ length: 1200 }, (_, i) =>
      makeEditOrigin(`dev${i % 5}`, i + 1, 100000 + i * 10)
    );
    const folded = foldOrigins(origins, 1024);
    expect(folded.length).toBe(1200);
    const unknownCount = folded.filter(
      (o) => o.flag === BLAME_FLAG_UNKNOWN
    ).length;
    expect(unknownCount).toBe(1200 - 1023);
    // Most recent 1023 edits stay exact
    expect(folded[1199]).toEqual(origins[1199]);
    expect(folded[177]).toEqual(origins[177]);
    expect(folded[0].flag).toBe(BLAME_FLAG_UNKNOWN);

    // 200 highly fragmented files trigger 64 KiB budget trimming
    const manyEntries = Array.from({ length: 200 }, (_, fi) => ({
      path: `note-${fi}.md`,
      origins: Array.from({ length: 120 }, (_, li) =>
        makeEditOrigin(`dev${(fi + li) % 8}`, (fi + 1) * 1000 + li, 50000 + li)
      ),
    }));
    const packed = buildCommitBlame(manyEntries);
    expect(packed).toBeDefined();
    expect(utf8ByteLength(JSON.stringify(packed))).toBeLessThanOrEqual(
      BLAME_MAX_JSON_BYTES
    );
    expect(Object.keys(packed!.files).length).toBeLessThan(200);
    expect(Object.keys(packed!.files).length).toBeGreaterThan(0);
    // Validates strictly against CommitBlameSchema
    expect(parse(CommitBlameSchema, packed)).toEqual(packed);
  });

  test("schema validation rejects invalid Commit.blame invariants", () => {
    const baseOp = {
      kind: "put" as const,
      path: "a.md",
      mtimeMs: 1,
      blob: {
        kind: "single" as const,
        blobId: "0".repeat(64),
        plainSha256: "0".repeat(64),
        plainSize: 1,
        cipherSize: 35,
      },
    };
    // Path not in put ops
    expect(() =>
      parse(Commit, {
        formatVersion: 1,
        vaultId: "v1",
        deviceId: "d1",
        seq: 1,
        seen: {},
        createdAtMs: 1,
        ops: [baseOp],
        blame: {
          v: 1,
          devs: ["d1"],
          origins: [[0, 1, 1]],
          files: { "missing.md": { lineCount: 1, runs: [1, 0] } },
        },
      })
    ).toThrow();
    // Non-flag-4 with seq === 0
    expect(() =>
      parse(CommitBlameSchema, {
        v: 1,
        devs: ["d1"],
        origins: [[0, 0, 1, BLAME_FLAG_EDIT]],
        files: { "a.md": { lineCount: 1, runs: [1, 0] } },
      })
    ).toThrow();
    // Odd runs length
    expect(() =>
      parse(CommitBlameSchema, {
        v: 1,
        devs: ["d1"],
        origins: [[0, 1, 1]],
        files: { "a.md": { lineCount: 1, runs: [1] } },
      })
    ).toThrow();
    // Sum mismatch
    expect(() =>
      parse(CommitBlameSchema, {
        v: 1,
        devs: ["d1"],
        origins: [[0, 1, 1]],
        files: { "a.md": { lineCount: 2, runs: [1, 0] } },
      })
    ).toThrow();
    // Flag 3 missing epochIdx
    expect(() =>
      parse(CommitBlameSchema, {
        v: 1,
        devs: ["d1"],
        origins: [[0, 1, 1, BLAME_FLAG_CROSS_EPOCH]],
        files: { "a.md": { lineCount: 1, runs: [1, 0] } },
      })
    ).toThrow();
    // Flag 3 with valid epochIdx passes & UI jump disabled
    const cross = parse(CommitBlameSchema, {
      v: 1,
      devs: ["d1"],
      epochs: ["1"],
      origins: [[0, 1, 1, BLAME_FLAG_CROSS_EPOCH, -1, 0]],
      files: { "a.md": { lineCount: 1, runs: [1, 0] } },
    });
    const decoded = decodeFileBlame(
      encodeFileBlame(
        [
          {
            deviceId: "d1",
            seq: 1,
            tsSec: 1,
            flag: BLAME_FLAG_CROSS_EPOCH,
            epoch: "1",
          },
        ],
        { allowZeroSeq: false }
      )
    );
    expect(cross.epochs).toEqual(["1"]);
    expect(decoded?.[0].epoch).toBe("1");
    expect(canJumpToHistory(decoded![0])).toBe(false);
    expect(
      canJumpToHistory({
        deviceId: "d1",
        seq: 2,
        tsSec: 10,
        flag: BLAME_FLAG_MERGED,
        mergedBy: "d1",
      })
    ).toBe(true);
  });

  test("CM6 applyDocChangesToOrigins shifts line attributions read-only across edits", () => {
    const state = EditorState.create({
      doc: "line1\nline2\nline3\nline4\nline5",
    });
    const o1 = makeEditOrigin("devA", 1, 1000);
    const o2 = makeEditOrigin("devB", 2, 2000);
    const o3 = makeEditOrigin("devA", 3, 3000);
    const o4 = makeEditOrigin("devB", 4, 4000);
    const o5 = makeEditOrigin("devA", 5, 5000);
    const unsaved = makeEditOrigin("devSelf", 0, 6000);

    // Insert a brand new line after line1
    const tr1 = state.update({ changes: { from: 5, insert: "\nnew" } });
    const next1 = applyDocChangesToOrigins(
      [o1, o2, o3, o4, o5],
      tr1.changes,
      state.doc,
      tr1.state.doc,
      unsaved
    );
    expect(next1.length).toBe(tr1.state.doc.lines);
    expect(next1[2]).toEqual(o2);
    expect(next1[3]).toEqual(o3);
    expect(next1[4]).toEqual(o4);
    expect(next1[5]).toEqual(o5);
    expect(next1[1]).toEqual(unsaved);

    // Delete line2 and line3; boundary line is marked unsaved, untouched line5 shifts cleanly keeping o5
    const state2 = tr1.state;
    const tr2 = state2.update({ changes: { from: 10, to: 22, insert: "" } });
    const next2 = applyDocChangesToOrigins(
      next1,
      tr2.changes,
      state2.doc,
      tr2.state.doc,
      unsaved
    );
    expect(next2.length).toBe(tr2.state.doc.lines);
    expect(next2[next2.length - 1]).toEqual(o5);

    // Multi-hunk same-line edit
    const state3 = EditorState.create({ doc: "abcdef\nghi" });
    const tr3 = state3.update({
      changes: [
        { from: 0, to: 1, insert: "A" },
        { from: 3, to: 4, insert: "D" },
      ],
    });
    const next3 = applyDocChangesToOrigins(
      [o1, o2],
      tr3.changes,
      state3.doc,
      tr3.state.doc,
      unsaved
    );
    expect(next3).toEqual([unsaved, o2]);
  });

  test("static red-line guard: no el.style.*, no Node imports, no lookbehind, no blame getAll() on open", async () => {
    const srcFiles = [
      "src/core/blame.ts",
      "src/core/patience-diff.ts",
      "src/sync/blame.ts",
      "src/ui/blame-cm-extension.ts",
      "src/ui/blame-renderer.ts",
    ];
    for (const rel of srcFiles) {
      const content = decode(new Uint8Array(await readFile(rel)));
      expect(content).not.toMatch(
        /\bfrom\s+["'](node:|fs|path|crypto|buffer)["']/
      );
      expect(content).not.toContain("(?<=");
      expect(content).not.toContain("(?<!");
      expect(content).not.toMatch(/\.style\./);
    }
    const stateStore = decode(
      new Uint8Array(await readFile("src/local/state-store.ts"))
    );
    const openMatch = /static async open\([\s\S]*?return store;/.exec(
      stateStore
    );
    expect(openMatch).not.toBeNull();
    expect(openMatch![0]).not.toMatch(
      /objectStore\(\s*["']blame["']\s*\)\.getAll/
    );
  });
});
