import { expect, test } from "vitest";
import {
  caseCollision,
  concurrentAction,
  diffLines,
  mergeText,
  renameSteps,
  shortConflictPath,
} from "../src/sync/conflict-resolver";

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
