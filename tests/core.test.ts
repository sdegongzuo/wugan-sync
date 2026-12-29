import { is } from "valibot";
import { expect, test } from "vitest";
import { normalizeSyncPath } from "../src/core/path";
import { Commit, DeviceHead, OutboxEntry, VaultMeta } from "../src/core/schema";
import {
  compareStamp,
  happensBefore,
  isConcurrent,
  mergeMax,
} from "../src/core/vector";

test("NFC and case folding", () =>
  expect(normalizeSyncPath("/A\\e\u0301.md/")).toEqual({
    path: "A/é.md",
    foldPath: "a/é.md",
  }));
test.each(["", "/", "..", "a\\..\\b", "a/\x00", "a\n", "C:/x", "\ud800"])(
  "reject unsafe path %j",
  (p) => expect(() => normalizeSyncPath(p)).toThrow()
);
test("partial order and empty vault", () => {
  expect(happensBefore({}, { a: 0 })).toBe(false);
  expect(happensBefore({}, { a: 1 })).toBe(true);
  expect(isConcurrent({ a: 1 }, { b: 2 })).toBe(true);
  expect(isConcurrent({ a: 1 }, { a: 1 })).toBe(false);
  expect(mergeMax({ a: 1, b: 3 }, { a: 2 })).toEqual({ a: 2, b: 3 });
  expect(
    compareStamp(
      { createdAtMs: 1, deviceId: "A" },
      { createdAtMs: 1, deviceId: "B" }
    )
  ).toBeLessThan(0);
});
test("wire boundaries", () => {
  const c = {
    formatVersion: 1,
    vaultId: "v",
    deviceId: "a",
    seq: 1,
    seen: {},
    createdAtMs: 0,
    ops: [],
  };
  expect(is(Commit, c)).toBe(true);
  expect(is(Commit, { ...c, ops: [{ kind: "delete", path: "../x" }] })).toBe(
    false
  );
  expect(is(Commit, { ...c, seen: { a: -1 } })).toBe(false);
  expect(
    is(DeviceHead, {
      formatVersion: 1,
      deviceId: "a",
      latestSeq: 0,
      minRetainedSeq: 1,
      updatedAtMs: 0,
    })
  ).toBe(true);
  expect(is(VaultMeta, { formatVersion: 1, vaultId: "v", crypto: null })).toBe(
    true
  );
  expect(
    is(OutboxEntry, { seq: 1, state: "Ack", createdAtMs: 0, blobs: [] })
  ).toBe(false);
});
