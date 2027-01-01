import { describe, expect, test } from "vitest";
import { random, utf8 } from "../src/crypto/bytes";
import { open, seal } from "../src/crypto/envelope";
import { createVault } from "../src/crypto/keys";
import { StateStore } from "../src/local/state-store";
import { FakeRemoteStore } from "../src/remote/fake-store";
import {
  type BucketVersioning,
  isTransientNetworkMessage,
  retry,
} from "../src/remote/store";
import { connect } from "../src/sync/vault";
import {
  assertNoMixedGenesis,
  changeVaultPasswordV2,
  commitPreparedV1ToV2Upgrade,
  commitPreparedVaultV2,
  inspectMigratedV1Genesis,
  prepareV1ToV2UpgradeDraft,
  prepareVaultV2Draft,
  unlockVaultV2,
  verifyV2WithCachedKeys,
} from "../src/sync/vault-v2";

const ITER = 600_000;

async function setupV1Remote(opts?: { oss?: boolean }) {
  const remote = new FakeRemoteStore() as FakeRemoteStore & {
    bucketVersioning?: () => Promise<BucketVersioning>;
  };
  let versioning: BucketVersioning = "disabled";
  if (opts?.oss) {
    remote.supportsAppendObject = true;
    remote.supportsPutIfMatch = false;
    remote.bucketVersioning = async () => versioning;
  } else {
    remote.supportsPutIfMatch = true;
  }
  const { keys, meta } = await createVault("old-pass-123");
  await remote.put(
    "wugan/vault.json",
    utf8(JSON.stringify(meta)).buffer as ArrayBuffer,
    "application/json",
    { createOnly: true }
  );
  const ctx = { type: 1 as const };
  const sealed = await seal(
    keys.contentKey,
    meta.vaultId,
    ctx,
    utf8("hello v1 note"),
    random(12)
  );
  return {
    remote,
    keys,
    meta,
    ctx,
    sealed,
    setVersioning: (v: BucketVersioning) => {
      versioning = v;
    },
  };
}

describe("mobile IOException transient network handling", () => {
  test("recognizes Android requestUrl IOException messages and rejects non-network errors", () => {
    for (const msg of [
      "Request Failed. IOException Stream closed",
      "Request Failed. java.net.SocketTimeoutException: timeout",
      "Request Failed. UnknownHostException",
      "IOException: Stream closed",
      "Unexpected end of stream",
      "Failed to fetch",
    ]) {
      expect(isTransientNetworkMessage(msg)).toBe(true);
    }
    for (const msg of [
      "Request Failed. 403 Forbidden",
      "远端缺失 v2 创世对象，拒绝降级为 v1 并暂停同步",
      "密钥记录认证失败（HMAC 不匹配）",
    ]) {
      expect(isTransientNetworkMessage(msg)).toBe(false);
    }
  });

  test("retry retries read requests on Stream closed but does not retry write requests", async () => {
    let readCalls = 0;
    const out = await retry(
      async () => {
        readCalls++;
        if (readCalls < 3)
          throw new Error("Request Failed. IOException Stream closed");
        return "ok";
      },
      undefined,
      1,
      "read"
    );
    expect(out).toBe("ok");
    expect(readCalls).toBe(3);

    let writeCalls = 0;
    await expect(
      retry(
        async () => {
          writeCalls++;
          throw new Error("Request Failed. IOException Stream closed");
        },
        undefined,
        1,
        "write"
      )
    ).rejects.toThrow("Stream closed");
    expect(writeCalls).toBe(1);
  });
});

describe("v1 to v2 in-place upgrade", () => {
  test("upgrades S3/if-match-object v1 vault to v2 preserving vaultId, keys, and encrypted data", async () => {
    const { remote, keys, meta, ctx, sealed } = await setupV1Remote();
    const state = await StateStore.open(`up-s3-${crypto.randomUUID()}`);
    await state.commit({ vaultId: meta.vaultId });
    await state.setKeys(keys);
    await state.setProtocolVersion(1);

    const first = await prepareV1ToV2UpgradeDraft({
      remote,
      state,
      password: "old-pass-123",
      updateMode: "if-match-object",
      targetKey: "s3://test/vault",
      iterations: ITER,
    });
    expect(first.reused).toBe(false);
    expect(first.genesis.vaultId).toBe(meta.vaultId);
    expect(first.genesis.migratedFromV1?.v1VaultSha256).toMatch(
      /^[a-f0-9]{64}$/
    );

    await expect(
      prepareV1ToV2UpgradeDraft({
        remote,
        state,
        password: "wrong",
        updateMode: "if-match-object",
        targetKey: "s3://test/vault",
        iterations: ITER,
      })
    ).rejects.toThrow("升级草稿");

    const reused = await prepareV1ToV2UpgradeDraft({
      remote,
      state,
      password: "old-pass-123",
      updateMode: "if-match-object",
      targetKey: "s3://test/vault",
      iterations: ITER,
    });
    expect(reused.reused).toBe(true);
    expect(reused.draft.secretKeyEncoded).toBe(first.draft.secretKeyEncoded);

    const committed = await commitPreparedV1ToV2Upgrade({
      remote,
      state,
      password: "old-pass-123",
    });
    expect(committed.session.protocolVersion).toBe(2);
    expect(committed.session.vaultId).toBe(meta.vaultId);
    expect(await state.getProtocolVersion()).toBe(2);
    expect(await state.getV2InitDraft()).toBeUndefined();

    const plain = await open(
      committed.session.keys.contentKey,
      meta.vaultId,
      ctx,
      sealed
    );
    expect(new TextDecoder().decode(plain)).toBe("hello v1 note");

    expect(await remote.head("wugan/vault.json")).not.toBeNull();
    await expect(assertNoMixedGenesis(remote)).resolves.toBeUndefined();
    expect(await inspectMigratedV1Genesis(remote)).toEqual({
      migrated: true,
      vaultId: meta.vaultId,
    });
    await expect(connect(remote, "old-pass-123")).rejects.toThrow(
      "vault-v2.json"
    );

    await expect(
      verifyV2WithCachedKeys({
        remote,
        state,
        keys: committed.session.keys,
      })
    ).resolves.toBeTruthy();

    const state2 = await StateStore.open(`up-s3-d2-${crypto.randomUUID()}`);
    await state2.commit({ vaultId: meta.vaultId });
    await state2.setProtocolVersion(1);
    const device2 = await unlockVaultV2({
      remote,
      state: state2,
      password: "old-pass-123",
      secretKeyText: first.draft.secretKeyEncoded,
    });
    expect(device2.session.vaultId).toBe(meta.vaultId);
    expect(device2.session.protocolVersion).toBe(2);
    expect(await state2.getProtocolVersion()).toBe(2);

    const rekeyed = await changeVaultPasswordV2({
      remote,
      state,
      password: "old-pass-123",
      newPassword: "new-pass-456",
    });
    expect(rekeyed.keyVersion).toBe(2);
  });

  test("upgrades OSS v1 vault when versioning is disabled and refuses when enabled", async () => {
    const { remote, meta, setVersioning } = await setupV1Remote({ oss: true });
    setVersioning("enabled");
    const state = await StateStore.open(`up-oss-${crypto.randomUUID()}`);
    await state.commit({ vaultId: meta.vaultId });
    await prepareV1ToV2UpgradeDraft({
      remote,
      state,
      password: "old-pass-123",
      updateMode: "oss-append-log",
      iterations: ITER,
    });
    await expect(
      commitPreparedV1ToV2Upgrade({
        remote,
        state,
        password: "old-pass-123",
      })
    ).rejects.toThrow("disabled");

    setVersioning("disabled");
    const upgraded = await commitPreparedV1ToV2Upgrade({
      remote,
      state,
      password: "old-pass-123",
    });
    expect(upgraded.session.protocolVersion).toBe(2);
    expect(upgraded.effective.updateMode).toBe("oss-append-log");
  });

  test("assertNoMixedGenesis still fails closed on tampered vault.json or non-migrated v2", async () => {
    const { remote, meta } = await setupV1Remote();
    const state = await StateStore.open(`up-tamper-${crypto.randomUUID()}`);
    await state.commit({ vaultId: meta.vaultId });
    await prepareV1ToV2UpgradeDraft({
      remote,
      state,
      password: "old-pass-123",
      updateMode: "if-match-object",
      iterations: ITER,
    });
    await commitPreparedV1ToV2Upgrade({
      remote,
      state,
      password: "old-pass-123",
    });

    const tampered = { ...meta, formatVersion: 1 as const, extra: "bad" };
    await remote.put(
      "wugan/vault.json",
      utf8(JSON.stringify(tampered)).buffer as ArrayBuffer,
      "application/json"
    );
    await expect(assertNoMixedGenesis(remote)).rejects.toThrow("fail-closed");

    const freshRemote = new FakeRemoteStore();
    freshRemote.supportsPutIfMatch = true;
    const freshState = await StateStore.open(`up-fresh-${crypto.randomUUID()}`);
    await prepareVaultV2Draft({
      state: freshState,
      password: "pass-123",
      updateMode: "if-match-object",
      iterations: ITER,
    });
    await commitPreparedVaultV2({
      remote: freshRemote,
      state: freshState,
      password: "pass-123",
    });
    const otherV1 = await createVault("pass-123");
    await freshRemote.put(
      "wugan/vault.json",
      utf8(JSON.stringify(otherV1.meta)).buffer as ArrayBuffer,
      "application/json"
    );
    await expect(assertNoMixedGenesis(freshRemote)).rejects.toThrow(
      "fail-closed"
    );
  });
});
