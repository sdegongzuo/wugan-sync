import { expect, test } from "vitest";
import {
  caseCollision,
  concurrentAction,
  conflictPath,
  mergeText,
  renameSteps,
} from "../src/sync/conflict-resolver";

test("three-way lines and Chinese paragraph", () => {
  expect(mergeText("a1\nb\nc\n", "a\nb\nc\n", "a\nb\nc2\n")).toBe(
    "a1\nb\nc2\n"
  );
  expect(mergeText("甲改。乙。丙。", "甲。乙。丙。", "甲。乙。丙改。")).toBe(
    "甲改。乙。丙改。"
  );
  expect(mergeText("a", undefined, "b")).toBeUndefined();
  expect(mergeText("a", "a", "b")).toBe("b");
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
test("case collision converges and modify wins", () => {
  const a = { path: "a.md", deviceId: "a", createdAtMs: 0 };
  const b = { path: "A.md", deviceId: "b", createdAtMs: 0 };
  expect(caseCollision(a, b)).toEqual(caseCollision(b, a));
  expect(caseCollision(a, b).rename.to).toBe("A.case-conflict-b.md");
  expect(renameSteps(a.path, b.path)).toEqual([
    "a.md.__wugan_case_tmp__",
    "A.md",
  ]);
  expect(conflictPath(a.path, a)).toBe("a.conflict-a-19700101-000000.md");
  expect(concurrentAction("put", "delete")).toBe("keep");
  expect(concurrentAction("delete", "put")).toBe("restore");
  expect(concurrentAction("put", "rename")).toBe("copy-before-rename");
});
