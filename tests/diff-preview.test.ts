import { expect, test } from "vitest";
import { diffPreview } from "../src/ui/diff-preview";

test("shows a change after a long common prefix", () => {
  const prefix = Array.from({ length: 5000 }, (_, i) => `line ${i}`).join("\n");
  const result = diffPreview(`${prefix}\nold`, `${prefix}\nnew`);
  expect(result.coarse).toBe(false);
  expect(
    result.lines
      .filter((line) => line.kind === "add" || line.kind === "del")
      .map((line) => line.text)
  ).toEqual(["old", "new"]);
  expect(result.omitted).toBe(4997);
});

test("marks large changed regions as coarse and bounds rendering", () => {
  const result = diffPreview("old\n".repeat(2500), "new\n".repeat(2500));
  expect(result.coarse).toBe(true);
  expect(result.lines).toHaveLength(800);
  expect(result.lines.some((line) => line.kind === "add")).toBe(true);
  expect(result.omitted).toBeGreaterThan(0);
});

test("clips extremely long lines and bounds total preview size", () => {
  const long = "x".repeat(100000);
  const single = diffPreview(`${long}a`, `${long}b`);
  expect(single.truncated).toBe(true);
  expect(single.lines.every((line) => line.text.length < 500)).toBe(true);
  expect(
    single.lines.some(
      (line) =>
        (line.kind === "add" || line.kind === "del") && line.text.includes("#")
    )
  ).toBe(true);
  const oldLines = Array.from(
    { length: 800 },
    (_, i) => `old${i}${"y".repeat(400)}`
  );
  const newLines = Array.from(
    { length: 800 },
    (_, i) => `new${i}${"y".repeat(400)}`
  );
  const many = diffPreview(oldLines.join("\n"), newLines.join("\n"));
  expect(many.truncated).toBe(true);
  expect(
    many.lines.reduce((sum, line) => sum + line.text.length, 0)
  ).toBeLessThanOrEqual(160000 + 100);
});
test("identical text has no changes", () => {
  expect(diffPreview("same", "same").lines).toEqual([]);
});

test("marks omitted middle context and preserves short diffs", () => {
  const common = Array.from({ length: 900 }, (_, i) => `line ${i}`).join("\n");
  const result = diffPreview(`old\n${common}\nold`, `new\n${common}\nnew`);
  expect(result.lines.some((line) => line.kind === "gap")).toBe(true);
  expect(diffPreview("one\r\ntwo", "one\ntwo").lines).toEqual([]);
  expect(diffPreview("one\ntwo", "one\nthree").lines[0].kind).toBe("same");
});
