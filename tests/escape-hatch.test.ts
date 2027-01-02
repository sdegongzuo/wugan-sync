import type { App } from "obsidian";
import { expect, test } from "vitest";
import { StateStore } from "../src/local/state-store";
import { VaultAdapter } from "../src/local/vault-adapter";

const hash = "a".repeat(64);
const row = {
  path: "note.md",
  mtimeMs: 1,
  blob: {
    kind: "single" as const,
    blobId: hash,
    plainSha256: hash,
    plainSize: 3,
    cipherSize: 37,
  },
  lastCommit: { deviceId: "d", seq: 1 },
};
async function unlockable() {
  const pair = await crypto.subtle.generateKey(
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"]
  );
  return { contentKey: pair, metaKey: pair };
}

test("reset sync index keeps keys, credentials, vault identity, isolation and deviceId, clears queues", async () => {
  const id = "escape-reset";
  const store = await StateStore.open(id);
  const keys = await unlockable();
  await store.setKeys(keys);
  await store.setCredentials({ accessKeyId: "id", secretAccessKey: "secret" });
  await store.commit({
    vaultId: "vault",
    deviceId: "old-device",
    files: [row],
    pending: [
      {
        opId: "p",
        op: { kind: "delete", path: "x" },
        retries: 0,
        createdAtMs: 1,
      },
    ],
    outbox: [{ seq: 1, state: "Preparing", blobs: [], createdAtMs: 0 }],
    seen: { "old-device": 5 },
    snapshot: { seen: { "old-device": 5 }, createdAtMs: 2 },
    headEtags: { h: "etag" },
    scopeSkipped: { x: { materializedSha256: null } },
  });
  await store.setIsolations({ "old (冲突隔离)": "old" });
  await store.cacheText("note.md", hash, "note");
  await store.resetSyncIndex();
  expect(store.files.size).toBe(0);
  expect(await store.pending()).toEqual([]);
  expect(await store.outbox()).toEqual([]);
  expect(await store.getSeen()).toBeUndefined();
  expect(await store.lastSnapshot()).toBeUndefined();
  expect(await store.getHeadEtags()).toBeUndefined();
  expect(await store.getScopeSkipped()).toEqual({
    x: { materializedSha256: null },
  });
  expect(await store.readText(hash)).toBeUndefined();
  expect(await store.getVaultId()).toBe("vault");
  expect(await store.getKeys()).toEqual(keys);
  expect(await store.getCredentials()).toEqual({
    accessKeyId: "id",
    secretAccessKey: "secret",
  });
  expect(await store.getIsolations()).toEqual({ "old (冲突隔离)": "old" });
  expect(await store.deviceId()).toBe("old-device");
  store.close();
  const reopened = await StateStore.open(id);
  expect(await reopened.getVaultId()).toBe("vault");
  expect(await reopened.getKeys()).toEqual(keys);
  expect(reopened.files.size).toBe(0);
  reopened.close();
});

test("unbind removes local vault identity, keys, credentials and all sync state", async () => {
  const id = "escape-unbind";
  const store = await StateStore.open(id);
  const keys = await unlockable();
  await store.setKeys(keys);
  await store.setCredentials({ accessKeyId: "id", secretAccessKey: "secret" });
  await store.commit({
    vaultId: "vault",
    deviceId: "old-device",
    files: [row],
    seen: { "old-device": 1 },
  });
  await store.setIsolations({ "old (冲突隔离)": "old" });
  await store.unbindRemote();
  await store.setCredentials(null);
  expect(store.files.size).toBe(0);
  expect(await store.getVaultId()).toBeUndefined();
  expect(await store.getKeys()).toBeUndefined();
  expect(await store.getCredentials()).toBeUndefined();
  expect(await store.getSeen()).toBeUndefined();
  expect(await store.getIsolations()).toEqual({});
  expect(await store.deviceId()).not.toBe("old-device");
  store.close();
});

test("explicit acknowledgement drops only broken isolation mappings and unblocks outbound", async () => {
  const store = await StateStore.open("escape-isolation");
  await store.setIsolations({
    "gone (冲突隔离)": "private",
    "broken (冲突隔离)": "pack/private",
  });
  const app = {
    vault: {
      configDir: ".obsidian",
      getAbstractFileByPath: () => null,
      getFiles: () => [],
      on: () => ({}),
    },
    workspace: { getActiveFile: () => null },
  } as unknown as App;
  const disk = new VaultAdapter(app, store);
  await disk.load();
  expect(() => disk.list()).toThrow();
  await disk.clearIsolationBlock();
  expect(() => disk.list()).not.toThrow();
  expect(await store.getIsolations()).toEqual({});
  store.close();
  const reopened = await StateStore.open("escape-isolation");
  const again = new VaultAdapter(app, reopened);
  await again.load();
  expect(() => again.list()).not.toThrow();
  reopened.close();
});

test("reset and unbind refuse to destroy sole conflict copies or pending recovery state", async () => {
  const store = await StateStore.open("escape-conflict-guard");
  const keys = await unlockable();
  await store.setKeys(keys);
  const soleCopy = {
    id: "c-sole",
    path: "note.md",
    kind: "rename-target" as const,
    mode: "converged" as const,
    current: {
      inlineBase64: btoa("only local unsynced copy"),
      deviceId: "d-local",
      createdAtMs: 1,
      plainSha256: hash,
      plainSize: 3,
    },
    other: {
      blob: row.blob,
      deviceId: "d-remote",
      createdAtMs: 2,
      plainSha256: hash,
      plainSize: 3,
    },
    detectedAtMs: 3,
  };
  await store.commit({ vaultId: "vault", files: [row], conflicts: [soleCopy] });
  await expect(store.assertResettable()).rejects.toThrow("未解决的冲突");
  await expect(store.resetSyncIndex()).rejects.toThrow("未解决的冲突");
  await expect(store.unbindRemote()).rejects.toThrow("未解决的冲突");
  expect(store.getConflicts()).toHaveLength(1);
  expect(store.files.has("note.md")).toBe(true);
  expect(await store.getKeys()).toEqual(keys);

  await store.commit({ removeConflicts: ["c-sole"] });
  await expect(store.assertResettable()).resolves.toBeUndefined();
  const blockers = [
    {
      resolution: {
        entryId: "c-sole",
        phase: "prepared" as const,
        path: "note.md",
        nextBytes: new Uint8Array([1]),
        diskSha256: null,
        mainSha256: hash,
        now: 1,
      },
    },
    { salvage: { affected: ["note.md"], oldSeqs: [1] } },
    { bulkRestore: ["note.md"] },
  ];
  for (const blocker of blockers) {
    await store.commit(blocker);
    await expect(store.resetSyncIndex()).rejects.toThrow("未完成");
    await expect(store.unbindRemote()).rejects.toThrow("未完成");
    expect(store.files.has("note.md")).toBe(true);
    await store.commit({
      resolution: null,
      salvage: null,
      bulkRestore: null,
    });
  }
  await store.resetSyncIndex();
  expect(store.files.size).toBe(0);
  store.close();
});
