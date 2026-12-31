import { parse } from "valibot";
import { expect, test, vi } from "vitest";
import { VaultMeta } from "../src/core/schema";
import { decode, utf8 } from "../src/crypto/bytes";
import { unlock } from "../src/crypto/keys";
import { FakeRemoteStore } from "../src/remote/fake-store";
import { RemoteError } from "../src/remote/store";
import {
  changeVaultPassword,
  connect,
  readEffectiveVaultMeta,
  vaultMetaLogPath,
} from "../src/sync/vault";

function ossRemote() {
  return Object.assign(new FakeRemoteStore(), {
    supportsPutIfMatch: false,
    supportsAppendObject: true,
  });
}

async function logRows(remote: FakeRemoteStore) {
  const obj = await remote.get(vaultMetaLogPath);
  if (!obj) return [];
  return new TextDecoder()
    .decode(new Uint8Array(obj.body))
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

test("OSS first password change appends meta log without overwriting vault.json", async () => {
  const remote = ossRemote();
  const session = await connect(remote, "old-pass");
  const original = await remote.get("wugan/vault.json");
  const originalMeta = parse(
    VaultMeta,
    JSON.parse(decode(new Uint8Array(original?.body ?? new ArrayBuffer(0))))
  );
  const putSpy = vi.spyOn(remote, "put");
  const result = await changeVaultPassword(
    remote,
    session,
    "old-pass",
    "new-pass",
    undefined,
    "device-a"
  );
  expect(putSpy).not.toHaveBeenCalled();
  expect(result.crypto?.wrappedMasterKey).not.toBe(
    originalMeta.crypto?.wrappedMasterKey
  );
  const baseAfter = await remote.get("wugan/vault.json");
  expect(decode(new Uint8Array(baseAfter?.body ?? new ArrayBuffer(0)))).toBe(
    decode(new Uint8Array(original?.body ?? new ArrayBuffer(0)))
  );
  const rows = await logRows(remote);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({
    v: 1,
    keyVersion: 2,
    updatedByDeviceId: "device-a",
    meta: { vaultId: session.vaultId },
  });
  const effective = await readEffectiveVaultMeta(remote);
  expect(effective.keyVersion).toBe(2);
  expect(effective.position).toBe((await remote.head(vaultMetaLogPath))?.size);
  await expect(unlock(effective.meta, "old-pass")).rejects.toThrow();
  await expect(unlock(effective.meta, "new-pass")).resolves.toBeDefined();

  // a new device reads the latest keyVersion from the log
  const newSession = await connect(remote, "new-pass");
  expect(newSession.vaultId).toBe(session.vaultId);
  await expect(connect(remote, "old-pass")).rejects.toThrow();
});

test("OSS concurrent password changes compete on append position and second reports conflict", async () => {
  const remote = ossRemote();
  const sessionA = await connect(remote, "old-pass");
  const sessionB = await connect(remote, "old-pass");
  let arrived = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let both!: () => void;
  const ready = new Promise<void>((resolve) => {
    both = resolve;
  });
  remote.appendInterceptor = async (_args, commit) => {
    arrived++;
    if (arrived === 2) both();
    await gate;
    return commit();
  };
  const a = changeVaultPassword(remote, sessionA, "old-pass", "new-a");
  const b = changeVaultPassword(remote, sessionB, "old-pass", "new-b");
  await ready;
  release();
  const settled = await Promise.allSettled([a, b]);
  expect(settled.filter((item) => item.status === "fulfilled")).toHaveLength(1);
  const rejected = settled.find((item) => item.status === "rejected");
  expect(rejected?.status).toBe("rejected");
  if (rejected?.status === "rejected")
    expect(String(rejected.reason)).toContain("其他设备刚修改了口令");
  const rows = await logRows(remote);
  expect(rows).toHaveLength(1);
  expect(rows[0]?.keyVersion).toBe(2);
});

test("OSS password change timeout confirms applied row by opId and does not replay", async () => {
  const remote = ossRemote();
  const session = await connect(remote, "old-pass");
  let attempts = 0;
  remote.appendInterceptor = (_args, commit) => {
    attempts++;
    commit();
    throw new RemoteError(408, "Timeout");
  };
  const result = await changeVaultPassword(
    remote,
    session,
    "old-pass",
    "new-pass"
  );
  expect(attempts).toBe(1);
  await expect(unlock(result, "new-pass")).resolves.toBeDefined();
  expect(await logRows(remote)).toHaveLength(1);
});

test("OSS password change timeout without apply reports uncertain state and late request cannot clobber later retry", async () => {
  const remote = ossRemote();
  const session = await connect(remote, "old-pass");
  let attempts = 0;
  let lateCommit: (() => unknown) | undefined;
  remote.appendInterceptor = (_args, commit) => {
    attempts++;
    if (attempts === 1) {
      lateCommit = commit;
      throw new RemoteError(408);
    }
    return commit();
  };
  await expect(
    changeVaultPassword(remote, session, "old-pass", "pass-A")
  ).rejects.toThrow("原请求最终结果未知");
  expect(attempts).toBe(1);
  expect(await logRows(remote)).toHaveLength(0);

  const retry = await changeVaultPassword(
    remote,
    session,
    "old-pass",
    "pass-B"
  );
  await expect(unlock(retry, "pass-B")).resolves.toBeDefined();
  expect(await logRows(remote)).toHaveLength(1);

  await expect(
    Promise.resolve().then(() => lateCommit?.())
  ).rejects.toMatchObject({ status: 409, code: "PositionNotEqualToLength" });
  const effective = await readEffectiveVaultMeta(remote);
  expect(effective.keyVersion).toBe(2);
  await expect(unlock(effective.meta, "pass-B")).resolves.toBeDefined();
  await expect(unlock(effective.meta, "pass-A")).rejects.toThrow();
  expect(await logRows(remote)).toHaveLength(1);
});

test("OSS password change late success after timeout occupies position and blocks wrong-password overwrite", async () => {
  const remote = ossRemote();
  const session = await connect(remote, "old-pass");
  let lateCommit: (() => unknown) | undefined;
  remote.appendInterceptor = (_args, commit) => {
    if (!lateCommit) {
      lateCommit = commit;
      throw new RemoteError(408, "Timeout");
    }
    return commit();
  };
  await expect(
    changeVaultPassword(remote, session, "old-pass", "pass-A")
  ).rejects.toThrow("原请求最终结果未知");

  lateCommit?.();
  expect(await logRows(remote)).toHaveLength(1);
  await expect(
    changeVaultPassword(remote, session, "old-pass", "pass-B")
  ).rejects.toThrow();
  const effective = await readEffectiveVaultMeta(remote);
  await expect(unlock(effective.meta, "pass-A")).resolves.toBeDefined();
  await expect(unlock(effective.meta, "pass-B")).rejects.toThrow();
});

test("OSS password change only treats position conflict 409 as concurrent password change", async () => {
  const remote = ossRemote();
  const session = await connect(remote, "old-pass");
  let attempts = 0;
  remote.appendInterceptor = () => {
    attempts++;
    if (attempts === 1) throw new RemoteError(409, "ObjectNotAppendable");
    if (attempts === 2) throw new RemoteError(412);
    throw new RemoteError(409, "SomeOtherConflict");
  };
  await expect(
    changeVaultPassword(remote, session, "old-pass", "next-1")
  ).rejects.toThrow("改密日志对象不可追加");
  await expect(
    changeVaultPassword(remote, session, "old-pass", "next-2")
  ).rejects.toMatchObject({ status: 412 });
  await expect(
    changeVaultPassword(remote, session, "old-pass", "next-3")
  ).rejects.toMatchObject({ status: 409, code: "SomeOtherConflict" });
  expect(attempts).toBe(3);
  expect(await logRows(remote)).toHaveLength(0);
});

test("OSS append-only password history retains old wrappedMasterKey (change is not revocation)", async () => {
  const remote = ossRemote();
  const session = await connect(remote, "old-pass");
  const baseObj = await remote.get("wugan/vault.json");
  const baseMeta = parse(
    VaultMeta,
    JSON.parse(decode(new Uint8Array(baseObj?.body ?? new ArrayBuffer(0))))
  );
  const first = await changeVaultPassword(
    remote,
    session,
    "old-pass",
    "second-pass"
  );
  await changeVaultPassword(remote, session, "second-pass", "third-pass");

  const baseKeys = await unlock(baseMeta, "old-pass");
  const currentKeys = await unlock(first, "second-pass");
  const nonce = new Uint8Array(12);
  const sealed = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv: nonce },
    baseKeys.contentKey,
    utf8("same-master-key")
  );
  const opened = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: nonce },
    currentKeys.contentKey,
    sealed
  );
  expect(new TextDecoder().decode(opened)).toBe("same-master-key");
  const rows = await logRows(remote);
  const historicalMeta = parse(VaultMeta, rows[0]?.meta);
  expect(historicalMeta.crypto?.wrappedMasterKey).toBe(
    first.crypto?.wrappedMasterKey
  );
  await expect(unlock(historicalMeta, "second-pass")).resolves.toBeDefined();
});

test("OSS password change timeout with unreadable probe reports unknown state", async () => {
  const remote = ossRemote();
  const session = await connect(remote, "old-pass");
  const originalGet = remote.get.bind(remote);
  let gets = 0;
  vi.spyOn(remote, "get").mockImplementation(async (key, options) => {
    gets++;
    if (key === vaultMetaLogPath && gets > 1) throw new Error("network down");
    return originalGet(key, options);
  });
  remote.appendInterceptor = () => {
    throw new Error("socket timeout");
  };
  await expect(
    changeVaultPassword(remote, session, "old-pass", "new-pass")
  ).rejects.toThrow("无法确认远端改密结果");
  expect(await remote.head(vaultMetaLogPath)).toBeNull();
});
