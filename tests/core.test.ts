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
test.each([
  "",
  "/",
  "..",
  "a\\..\\b",
  "a/\x00",
  "a\n",
  "C:/x",
  "\ud800",
  "CON",
  "con.md",
  "a/NUL.txt",
  "PRN",
  "AUX",
  "COM1",
  "lpt9.tar.gz",
  "a./b.md",
  "a/b.",
  "a/b ",
  "a:b",
  "a*b",
  "a?b",
  'a"b',
  "a<b",
  "a>b",
  "a|b",
])("reject unsafe path %j", (p) =>
  expect(() => normalizeSyncPath(p)).toThrow()
);
test("allow names that only resemble reserved devices", () =>
  expect(normalizeSyncPath("console.md/COM10.md")).toEqual({
    path: "console.md/COM10.md",
    foldPath: "console.md/com10.md",
  }));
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
  expect(is(Commit, { ...c, future: true })).toBe(false);
  const head = {
    formatVersion: 1,
    deviceId: "a",
    latestSeq: 0,
    minRetainedSeq: 1,
    updatedAtMs: 0,
  };
  const meta = { formatVersion: 1, vaultId: "v", crypto: null };
  expect(is(DeviceHead, { ...head, future: true })).toBe(false);
  expect(is(VaultMeta, { ...meta, future: true })).toBe(false);
  expect(is(Commit, { ...c, ops: [{ kind: "delete", path: "../x" }] })).toBe(
    false
  );
  expect(is(Commit, { ...c, seen: { a: -1 } })).toBe(false);
  expect(is(DeviceHead, head)).toBe(true);
  expect(is(VaultMeta, meta)).toBe(true);
  expect(
    is(OutboxEntry, { seq: 1, state: "Ack", createdAtMs: 0, blobs: [] })
  ).toBe(false);
});
test("outbox preparing allows partial targets while committed states require complete", () => {
  const hash = "a".repeat(64);
  const seed = btoa(String.fromCharCode(...new Uint8Array(16)));
  const draft = {
    path: "a.md",
    plainSha256: hash,
    kind: "single" as const,
    fileSeedBase64: seed,
    targetBlobIds: [] as string[],
    uploadedIndices: [] as number[],
  };
  const base = { seq: 1, createdAtMs: 0, blobs: [draft] };
  expect(is(OutboxEntry, { ...base, state: "Preparing" })).toBe(true);
  expect(is(OutboxEntry, { ...base, state: "Preparing", future: true })).toBe(
    false
  );
  expect(
    is(OutboxEntry, {
      ...base,
      state: "BlobsUploaded",
      commitBytesSha256: hash,
    })
  ).toBe(false);
  expect(
    is(OutboxEntry, {
      ...base,
      state: "BlobsUploaded",
      commitBytesSha256: hash,
      blobs: [{ ...draft, targetBlobIds: [hash], uploadedIndices: [0] }],
    })
  ).toBe(true);
});
