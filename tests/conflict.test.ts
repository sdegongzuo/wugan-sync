import { expect, test } from "vitest";
import { type Bytes, decode, utf8 } from "../src/crypto/bytes";
import { StateStore } from "../src/local/state-store";
import { FakeRemoteStore } from "../src/remote/fake-store";
import {
  caseCollision,
  concurrentAction,
  diffLines,
  mergeText,
  renameSteps,
  shortConflictPath,
} from "../src/sync/conflict-resolver";
import {
  canConcatConflict,
  isStructuredTextPath,
  loadConflict,
  resolveConflict,
} from "../src/sync/conflicts";
import { type Disk, SyncEngine } from "../src/sync/engine";
import { createEnvelopeKeysOnly } from "./helpers/v2-fixture";

test("three-way lines and Chinese paragraph", () => {
  expect(mergeText("a1\nb\nc\n", "a\nb\nc\n", "a\nb\nc2\n")).toBe(
    "a1\nb\nc2\n"
  );
  expect(mergeText("甲改。乙。丙。", "甲。乙。丙。", "甲。乙。丙改。")).toBe(
    "甲改。乙。丙改。"
  );
  expect(mergeText("a", undefined, "b")).toBeUndefined();
  expect(mergeText("", undefined, "b")).toBe("b");
  expect(mergeText("a", undefined, "  \n")).toBe("a");
  expect(mergeText("a", "a", "b")).toBe("b");
});

test("frontmatter semantic merge handles independent keys and tag lists", () => {
  const base = "---\ntitle: 旧\ntags: [a, b]\n---\n正文\n";
  const local = "---\ntitle: 新\ntags: [a, b, c]\n---\n正文\n";
  const remote = "---\ntitle: 旧\ntags: [a, b, d]\nstatus: done\n---\n正文2\n";
  const order = {
    local: { deviceId: "a", createdAtMs: 1000 },
    remote: { deviceId: "b", createdAtMs: 2000 },
  };
  expect(mergeText(local, base, remote, order)).toBe(
    "---\ntitle: 新\ntags: [a, b, c, d]\nstatus: done\n---\n正文2\n"
  );
  expect(
    mergeText(remote, base, local, {
      local: order.remote,
      remote: order.local,
    })
  ).toBe("---\ntitle: 新\ntags: [a, b, c, d]\nstatus: done\n---\n正文2\n");
});

test("append-append at EOF, list, and empty note merges deterministically", () => {
  const order = {
    local: { deviceId: "a", createdAtMs: 1000 },
    remote: { deviceId: "b", createdAtMs: 2000 },
  };
  const reverse = { local: order.remote, remote: order.local };
  expect(mergeText("- 1\n- 2", "- 1", "- 1\n- 3", order)).toBe("- 1\n- 2\n- 3");
  expect(mergeText("- 1\n- 3", "- 1", "- 1\n- 2", reverse)).toBe(
    "- 1\n- 2\n- 3"
  );
  expect(mergeText("日记A\n", "", "日记B\n", order)).toBe("日记A\n日记B\n");
  expect(mergeText("日记B\n", "", "日记A\n", reverse)).toBe("日记A\n日记B\n");
});

test("disjoint char edits merge safely while same-spot edits conflict", () => {
  expect(
    mergeText(
      "明天下午三点开会，地点待定",
      "今天下午三点开会，地点待定",
      "今天下午三点开会，地点302室"
    )
  ).toBe("明天下午三点开会，地点302室");
  expect(
    mergeText("会议改到周四", "会议改到周三", "会议改到周五")
  ).toBeUndefined();
  expect(mergeText("111223啊啊", "111223", "111223呵呵")).toBeUndefined();
});

test("guard frontmatter tables fences and overlapping edits", () => {
  for (const [a, o, b] of [
    ["甲", "乙", "丙"],
    [
      "---\na: 左。中。尾。\n---",
      "---\na: 头。中。尾。\n---",
      "---\na: 头。中。右。\n---",
    ],
    ["|a|b|c|", "|a|b|", "|A|b|"],
    ["~~~a", "~~~", "x"],
  ])
    expect(mergeText(a, o, b)).toBeUndefined();
});

test("code fences with bitwise or are not mistaken for tables", () => {
  expect(
    mergeText(
      "```\na || b || e\nc || d\n```",
      "```\na || b\nc || d\n```",
      "```\na || b\nc || d || f\n```"
    )
  ).toBe("```\na || b || e\nc || d || f\n```");
});

test("diffLines highlights changed lines and inline segments", () => {
  const lines = diffLines(
    "第一行\n会议在周三\n第三行",
    "第一行\n会议在周四\n第三行"
  );
  expect(lines.map((l) => l.kind)).toEqual(["same", "del", "add", "same"]);
  expect(
    lines[1].segments?.some((s) => s.kind === "del" && s.text.includes("周三"))
  ).toBe(true);
  expect(
    lines[2].segments?.some((s) => s.kind === "add" && s.text.includes("周四"))
  ).toBe(true);
});

test("case collision converges, short conflict path is readable, and modify wins", () => {
  const a = { path: "a.md", deviceId: "a", createdAtMs: 0 };
  const b = { path: "A.md", deviceId: "b", createdAtMs: 0 };
  expect(caseCollision(a, b)).toEqual(caseCollision(b, a));
  expect(caseCollision(a, b).rename.to).toBe("A.case-conflict-b.md");
  expect(renameSteps(a.path, b.path)).toEqual([
    "a.md.__wugan_case_tmp__",
    "A.md",
  ]);
  expect(
    shortConflictPath("同步测试.md", new Date(2026, 11, 29, 14, 14).getTime())
  ).toBe("同步测试 (冲突 1229-1414).md");
  expect(concurrentAction("put", "delete")).toBe("keep");
  expect(concurrentAction("delete", "put")).toBe("restore");
  expect(concurrentAction("put", "rename")).toBe("copy-before-rename");
});

function auditMemDisk(
  files: Map<string, { data: Bytes; mtimeMs: number }>
): Disk & {
  read: NonNullable<Disk["read"]>;
  size: NonNullable<Disk["size"]>;
  list: () => { path: string; size: number; mtimeMs: number }[];
} {
  return {
    list() {
      return [...files.entries()].map(([path, file]) => ({
        path,
        size: file.data.length,
        mtimeMs: file.mtimeMs,
      }));
    },
    async size(path) {
      return files.get(path)?.data.length ?? null;
    },
    async read(path) {
      const f = files.get(path);
      return f ? { data: f.data.slice(), mtimeMs: f.mtimeMs } : null;
    },
    async apply(op, data) {
      if (op.kind === "put") {
        if (!data) throw new Error("missing data");
        files.set(op.path, { data: data.slice(), mtimeMs: op.mtimeMs });
      } else if (op.kind === "delete") {
        files.delete(op.path);
      } else {
        const f = files.get(op.from);
        if (!f) throw new Error("missing rename source");
        files.delete(op.from);
        files.set(op.to, f);
      }
    },
  };
}

test("structured text conflicts forbid concat in predicate and backend while markdown allows it", async () => {
  for (const path of [
    "a.json",
    "board.canvas",
    "cfg.yaml",
    "cfg.yml",
    "a.toml",
    "a.xml",
    "icon.svg",
    "view.base",
  ]) {
    expect(isStructuredTextPath(path)).toBe(true);
  }
  for (const path of ["note.md", "readme.txt"]) {
    expect(isStructuredTextPath(path)).toBe(false);
  }

  const remote = new FakeRemoteStore();
  const keys = await createEnvelopeKeysOnly();
  const meta = { vaultId: crypto.randomUUID() };
  const session = { keys, vaultId: meta.vaultId };
  const filesA = new Map<string, { data: Bytes; mtimeMs: number }>();
  const filesB = new Map<string, { data: Bytes; mtimeMs: number }>();
  const stateA = await StateStore.open(`audit-conf-a-${crypto.randomUUID()}`);
  const stateB = await StateStore.open(`audit-conf-b-${crypto.randomUUID()}`);
  try {
    const a = await SyncEngine.open(
      remote,
      stateA,
      session,
      auditMemDisk(filesA)
    );
    const b = await SyncEngine.open(
      remote,
      stateB,
      session,
      auditMemDisk(filesB)
    );

    // Seed shared base for structured files and markdown
    for (const [path, base] of [
      ["cfg.json", '{"v":0}'],
      ["board.canvas", '{"nodes":[]}'],
      ["meta.yaml", "k: 0"],
      ["note.md", "base"],
    ] as const) {
      filesA.set(path, { data: utf8(base), mtimeMs: 1 });
      await a.push(path, utf8(base), 1);
    }
    await b.pull();

    // Concurrent edits from A and B
    for (const [path, va, vb] of [
      ["cfg.json", '{"v":1}', '{"v":2}'],
      ["board.canvas", '{"nodes":[{"id":"1"}]}', '{"nodes":[{"id":"2"}]}'],
      ["meta.yaml", "k: 1", "k: 2"],
      ["note.md", "alpha", "beta"],
    ] as const) {
      filesA.set(path, { data: utf8(va), mtimeMs: 10 });
      await a.push(path, utf8(va), 10);
      filesB.set(path, { data: utf8(vb), mtimeMs: 20 });
      await b.push(path, utf8(vb), 20);
    }
    await a.pull();

    const byPath = new Map(
      stateA.getConflicts().map((entry) => [entry.path, entry])
    );
    for (const path of ["cfg.json", "board.canvas", "meta.yaml"]) {
      const entry = byPath.get(path);
      if (!entry) throw new Error(`missing conflict for ${path}`);
      const loaded = await loadConflict(a, entry);
      expect(loaded.isText).toBe(true);
      expect(loaded.canConcat).toBe(false);
      expect(canConcatConflict(loaded)).toBe(false);
      await expect(
        resolveConflict(a, entry.id, { kind: "concat" })
      ).rejects.toThrow("结构化文件不支持上下拼接");
    }

    const mdEntry = byPath.get("note.md");
    if (!mdEntry) throw new Error("missing conflict for note.md");
    const mdLoaded = await loadConflict(a, mdEntry);
    expect(mdLoaded.canConcat).toBe(true);
    await resolveConflict(a, mdEntry.id, { kind: "concat" });
    const mergedFile = filesA.get("note.md");
    if (!mergedFile) throw new Error("missing merged note.md");
    const mergedText = decode(mergedFile.data);
    expect(mergedText).toContain("alpha");
    expect(mergedText).toContain("beta");
  } finally {
    stateA.close();
    stateB.close();
  }
});
