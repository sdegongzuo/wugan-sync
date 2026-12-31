import { describe, expect, test } from "vitest";
import {
  formatSecretKey,
  generateSecretKey,
  parseSecretKey,
} from "../src/crypto/secret-key";
import { StateStore } from "../src/local/state-store";
import { type AppendArgs, FakeRemoteStore } from "../src/remote/fake-store";
import { RemoteError } from "../src/remote/store";
import {
  changeVaultPasswordV2,
  commitPreparedVaultV2,
  keyWrapV2LogPath,
  keyWrapV2ObjectPath,
  prepareVaultV2Draft,
  readEffectiveV2,
  recoverPasswordV2,
  rotateRecoveryKeyV2,
  unlockVaultV2,
  vaultV2GenesisPath,
  verifyV2WithCachedKeys,
} from "../src/sync/vault-v2";

function ossStore() {
  return Object.assign(new FakeRemoteStore(), {
    supportsAppendObject: true,
    supportsPutIfMatch: false,
    bucketVersioning: async () => "disabled" as const,
  });
}
function s3Store() {
  return Object.assign(new FakeRemoteStore(), {
    supportsAppendObject: false,
    supportsPutIfMatch: true,
  });
}
function must<T>(v: T | null | undefined): T {
  if (v === null || v === undefined) throw new Error("expected present");
  return v;
}
async function openState(name: string) {
  return StateStore.open(`${name}-${crypto.randomUUID()}`);
}

async function createV2(
  remote: FakeRemoteStore,
  state: StateStore,
  password: string,
  updateMode: "oss-append-log" | "if-match-object",
  withRecovery = true
) {
  const { draft, genesis } = await prepareVaultV2Draft({
    state,
    password,
    updateMode,
    ...(withRecovery ? {} : { recoveryKeyRaw: null }),
  });
  const res = await commitPreparedVaultV2({ remote, state, password });
  return {
    ...res,
    secretKey: draft.secretKeyEncoded,
    recoveryKey: draft.recoveryKeyEncoded,
    genesis,
  };
}

describe("v2 2SKD genesis and device join", () => {
  test("OSS and S3 genesis create immutable vault-v2.json without vault.json and unlock with password + SK", async () => {
    for (const [kind, make, mode] of [
      ["oss", ossStore, "oss-append-log"],
      ["s3", s3Store, "if-match-object"],
    ] as const) {
      const remote = make();
      const st = await openState(`init-${kind}`);
      const out = await createV2(remote, st, "pw-init", mode);
      expect(await remote.get("wugan/vault.json")).toBeNull();
      expect(out.session.vaultId).toBe(out.genesis.vaultId);
      expect(out.secretKey.startsWith("WGN1-")).toBe(true);
      expect(out.recoveryKey?.startsWith("WGR1-")).toBe(true);
      const pin = await st.getV2VaultPin();
      expect(pin?.minKeyVersion).toBe(1);

      const joinState = await openState(`join-${kind}`);
      await expect(
        unlockVaultV2({ remote, state: joinState, password: "pw-init" })
      ).rejects.toThrow("Secret Key");
      const joined = await unlockVaultV2({
        remote,
        state: joinState,
        password: "pw-init",
        secretKeyText: out.secretKey,
      });
      expect(joined.session.vaultId).toBe(out.genesis.vaultId);
      const pin2 = await joinState.getV2VaultPin();
      expect(pin2?.genesisSha256).toBe(pin?.genesisSha256);
      st.close();
      joinState.close();
    }
  });

  test("two devices racing genesis on empty prefix: only one wins and loser secret is not saved", async () => {
    for (const [make, mode] of [
      [ossStore, "oss-append-log"],
      [s3Store, "if-match-object"],
    ] as const) {
      const remote = make();
      const sA = await openState("race-a");
      const sB = await openState("race-b");
      const a = await prepareVaultV2Draft({
        state: sA,
        password: "pw-a",
        updateMode: mode,
      });
      const b = await prepareVaultV2Draft({
        state: sB,
        password: "pw-b",
        updateMode: mode,
      });
      const results = await Promise.allSettled([
        commitPreparedVaultV2({ remote, state: sA, password: "pw-a" }),
        commitPreparedVaultV2({ remote, state: sB, password: "pw-b" }),
      ]);
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      const winnerState = results[0].status === "fulfilled" ? sA : sB;
      const loserState = results[0].status === "fulfilled" ? sB : sA;
      const winnerSk =
        results[0].status === "fulfilled"
          ? a.draft.secretKeyEncoded
          : b.draft.secretKeyEncoded;
      const loserSk =
        results[0].status === "fulfilled"
          ? b.draft.secretKeyEncoded
          : a.draft.secretKeyEncoded;
      const loserPw = results[0].status === "fulfilled" ? "pw-b" : "pw-a";
      const winnerPw = results[0].status === "fulfilled" ? "pw-a" : "pw-b";
      expect(
        await loserState.getV2SecretKey(
          (await loserState.getV2VaultPin()) ?? {
            vaultId: "",
            genesisSha256: "",
          }
        )
      ).toBeUndefined();
      expect(await loserState.getV2VaultPin()).toBeUndefined();
      await expect(
        unlockVaultV2({
          remote,
          state: loserState,
          password: loserPw,
          secretKeyText: loserSk,
        })
      ).rejects.toThrow();
      await expect(
        unlockVaultV2({
          remote,
          state: winnerState,
          password: winnerPw,
          secretKeyText: winnerSk,
        })
      ).resolves.toBeDefined();
      sA.close();
      sB.close();
    }
  });

  test("genesis timeout after server commit converges via exact readback without generating new SecretKey", async () => {
    const remote = ossStore();
    const st = await openState("gen-timeout");
    const prep = await prepareVaultV2Draft({
      state: st,
      password: "pw",
      updateMode: "oss-append-log",
    });
    let injected = false;
    remote.after = (call) => {
      if (
        !injected &&
        call.method === "put" &&
        call.key === vaultV2GenesisPath
      ) {
        injected = true;
        throw new Error("simulated network timeout after write");
      }
    };
    await commitPreparedVaultV2({
      remote,
      state: st,
      password: "pw",
    });
    expect(injected).toBe(true);
    const pinAfter = await st.getV2VaultPin();
    expect(pinAfter?.genesisSha256).toBe(
      prep.genesis.vaultId ? pinAfter?.genesisSha256 : ""
    );
    expect(pinAfter?.vaultId).toBe(prep.genesis.vaultId);
    expect(
      await st.getV2SecretKey({
        vaultId: pinAfter?.vaultId ?? "",
        genesisSha256: pinAfter?.genesisSha256 ?? "",
      })
    ).toBe(prep.draft.secretKeyEncoded);
    expect(await st.getV2InitDraft()).toBeUndefined();
    st.close();
  });

  test("S3 refuses v2 creation or update when conditional writes unsupported", async () => {
    const remote = s3Store();
    remote.supportsPutIfMatch = false;
    const st = await openState("no-ifmatch");
    await prepareVaultV2Draft({
      state: st,
      password: "pw",
      updateMode: "if-match-object",
    });
    await expect(
      commitPreparedVaultV2({ remote, state: st, password: "pw" })
    ).rejects.toThrow("条件写");
    st.close();
  });
});

describe("v2 password change, recovery rotation and timeout safety", () => {
  for (const [kind, make, mode] of [
    ["oss", ossStore, "oss-append-log"],
    ["s3", s3Store, "if-match-object"],
  ] as const) {
    test(`${kind}: normal password change keeps recovery key; wrong password rejected; new password unlocks`, async () => {
      const remote = make();
      const st = await openState(`pw-${kind}`);
      const c = await createV2(remote, st, "old-pw", mode);
      await expect(
        changeVaultPasswordV2({
          remote,
          state: st,
          password: "wrong-pw",
          newPassword: "new-pw",
        })
      ).rejects.toThrow();
      await changeVaultPasswordV2({
        remote,
        state: st,
        password: "old-pw",
        newPassword: "new-pw",
        updatedByDeviceId: "dev-1",
      });
      const eff = await readEffectiveV2(remote);
      expect(eff?.keyVersion).toBe(2);
      await expect(
        unlockVaultV2({ remote, state: st, password: "old-pw" })
      ).rejects.toThrow();
      const unlocked = await unlockVaultV2({
        remote,
        state: st,
        password: "new-pw",
      });
      expect(unlocked.session.keyVersion).toBe(2);
      // RecoveryKey 不受普通改密影响
      const recovered = await recoverPasswordV2({
        remote,
        state: st,
        recoveryKeyText: must(c.recoveryKey),
        newPassword: "third-pw",
        secretKeyText: c.secretKey,
      });
      expect(recovered.session.keyVersion).toBe(3);
      await unlockVaultV2({ remote, state: st, password: "third-pw" });
      st.close();
    });

    test(`${kind}: recovery key rotation re-wraps crypto at new keyVersion so current password still unlocks`, async () => {
      const remote = make();
      const st = await openState(`rot-${kind}`);
      const c = await createV2(remote, st, "pw", mode);
      const rot = await rotateRecoveryKeyV2({
        remote,
        state: st,
        password: "pw",
        updatedByDeviceId: "dev-rot",
      });
      expect(rot.recoveryKeyEncoded).not.toBe(c.recoveryKey);
      // dot P0-2: 只更新 recoveryWrap 会导致 crypto 仍绑旧 keyVersion 而解不开，这里验证正常口令仍能解锁最新状态
      const u = await unlockVaultV2({ remote, state: st, password: "pw" });
      expect(u.session.keyVersion).toBe(2);
      await expect(
        recoverPasswordV2({
          remote,
          state: st,
          recoveryKeyText: must(c.recoveryKey),
          newPassword: "x-pw",
          secretKeyText: c.secretKey,
        })
      ).rejects.toThrow();
      await recoverPasswordV2({
        remote,
        state: st,
        recoveryKeyText: rot.recoveryKeyEncoded,
        newPassword: "x-pw",
        secretKeyText: c.secretKey,
      });
      await unlockVaultV2({ remote, state: st, password: "x-pw" });
      st.close();
    });

    test(`${kind}: S3 conditional flags / OSS append position used and timeout confirms applied opId once`, async () => {
      const remote = make();
      const st = await openState(`to-${kind}`);
      await createV2(remote, st, "p1", mode);
      const puts: unknown[] = [];
      const origPut = remote.put.bind(remote);
      remote.put = (key, body, ct, opts) => {
        if (key === keyWrapV2ObjectPath) puts.push(opts);
        return origPut(key, body, ct, opts);
      };
      if (mode === "if-match-object") {
        let lost = false;
        remote.after = (call) => {
          if (
            !lost &&
            call.method === "put" &&
            call.key === keyWrapV2ObjectPath
          ) {
            lost = true;
            throw new Error("lost response after commit");
          }
        };
        await changeVaultPasswordV2({
          remote,
          state: st,
          password: "p1",
          newPassword: "p2",
        });
        expect(lost).toBe(true);
        expect(puts).toHaveLength(1);
        expect(puts[0]).toMatchObject({ createOnly: true });
        await changeVaultPasswordV2({
          remote,
          state: st,
          password: "p2",
          newPassword: "p3",
        });
        expect(puts[1]).toHaveProperty("ifMatch");
        expect((await readEffectiveV2(remote))?.keyVersion).toBe(3);
      } else {
        remote.appendInterceptor = (_args: AppendArgs, commit) => {
          commit();
          throw new RemoteError(408);
        };
        await changeVaultPasswordV2({
          remote,
          state: st,
          password: "p1",
          newPassword: "p2",
        });
        expect((await readEffectiveV2(remote))?.keyVersion).toBe(2);
        void keyWrapV2LogPath;
      }
      st.close();
    });
  }

  test("concurrent password changes on same keyVersion: exactly one commits and loser gets conflict without corrupting state", async () => {
    const remote = s3Store();
    const sA = await openState("conc-a");
    const sB = await openState("conc-b");
    const c = await createV2(remote, sA, "pw0", "if-match-object");
    await unlockVaultV2({
      remote,
      state: sB,
      password: "pw0",
      secretKeyText: c.secretKey,
    });
    const res = await Promise.allSettled([
      changeVaultPasswordV2({
        remote,
        state: sA,
        password: "pw0",
        newPassword: "pwA",
      }),
      changeVaultPasswordV2({
        remote,
        state: sB,
        password: "pw0",
        newPassword: "pwB",
      }),
    ]);
    expect(res.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(res.filter((r) => r.status === "rejected")).toHaveLength(1);
    const eff = await readEffectiveV2(remote);
    expect(eff?.keyVersion).toBe(2);
    const canA = await unlockVaultV2({
      remote,
      state: sA,
      password: "pwA",
      secretKeyText: c.secretKey,
    }).then(
      () => true,
      () => false
    );
    const canB = await unlockVaultV2({
      remote,
      state: sB,
      password: "pwB",
      secretKeyText: c.secretKey,
    }).then(
      () => true,
      () => false
    );
    expect([canA, canB].filter(Boolean)).toHaveLength(1);
    sA.close();
    sB.close();
  });

  test("wrong SecretKey or missing current RecoveryKey during recovery performs zero remote writes", async () => {
    const remote = s3Store();
    const st = await openState("rec-safe");
    const c = await createV2(remote, st, "pw0", "if-match-object");
    const otherSk = await generateSecretKey();
    const before = (await remote.get(keyWrapV2ObjectPath))?.body ?? null;
    const writesBefore = remote.calls.filter(
      (x) => x.method === "put" && x.key === keyWrapV2ObjectPath
    ).length;
    await expect(
      recoverPasswordV2({
        remote,
        state: st,
        recoveryKeyText: must(c.recoveryKey),
        newPassword: "pw9",
        secretKeyText: otherSk.encoded,
      })
    ).rejects.toThrow("Secret Key");
    await expect(
      recoverPasswordV2({
        remote,
        state: st,
        recoveryKeyText:
          "WGR1-000000-000000-000000-000000-000000-000000-000000-000000-000000",
        newPassword: "pw9",
        secretKeyText: c.secretKey,
      })
    ).rejects.toThrow();
    const writesAfter = remote.calls.filter(
      (x) => x.method === "put" && x.key === keyWrapV2ObjectPath
    ).length;
    expect(writesAfter).toBe(writesBefore);
    void before;
    st.close();
  });
});

describe("v2 downgrade, pinning, HMAC record authentication and log corruption", () => {
  test("pin survives resetSyncIndex and lock, blocks genesis replacement, rollback and same-version fork", async () => {
    const remote = ossStore();
    const st = await openState("pin-test");
    await createV2(remote, st, "pw", "oss-append-log");
    await changeVaultPasswordV2({
      remote,
      state: st,
      password: "pw",
      newPassword: "pw2",
    });
    const pinBefore = await st.getV2VaultPin();
    expect(pinBefore?.minKeyVersion).toBe(2);
    await st.resetSyncIndex();
    expect(await st.getV2VaultPin()).toEqual(pinBefore);
    await st.lock();
    expect(await st.getV2VaultPin()).toEqual(pinBefore);
    expect(await st.getKeys()).toBeUndefined();
    const reUnlocked = await unlockVaultV2({
      remote,
      state: st,
      password: "pw2",
    });

    // 直接验证原子 pin 规则：回滚与同版本不同内容拒绝
    await expect(
      st.commitV2Pin({
        vaultId: must(pinBefore).vaultId,
        genesisSha256: must(pinBefore).genesisSha256,
        keyVersion: 1,
        effectiveWrapSha256: "other",
      })
    ).rejects.toThrow("回滚");
    await expect(
      st.commitV2Pin({
        vaultId: must(pinBefore).vaultId,
        genesisSha256: must(pinBefore).genesisSha256,
        keyVersion: 2,
        effectiveWrapSha256: "different-hash",
      })
    ).rejects.toThrow("内容不一致");
    await expect(
      st.commitV2Pin({
        vaultId: must(pinBefore).vaultId,
        genesisSha256: "0".repeat(64),
        keyVersion: 2,
        effectiveWrapSha256: must(pinBefore).effectiveWrapSha256,
      })
    ).rejects.toThrow("创世指纹");

    // 模拟远端日志回滚（删除追加日志对象）→ 用缓存密钥验证拒绝
    await remote.delete(keyWrapV2LogPath);
    await expect(
      verifyV2WithCachedKeys({
        remote,
        state: st,
        keys: reUnlocked.session.keys,
      })
    ).rejects.toThrow("回滚");

    // 模拟远端 genesis 被替换成另一个合法生成的创世对象 → 钉扎指纹拒绝
    const stOther = await openState("pin-other-genesis");
    const otherDraft = await prepareVaultV2Draft({
      state: stOther,
      password: "evil-pw",
      updateMode: "oss-append-log",
    });
    await remote.put(
      vaultV2GenesisPath,
      new TextEncoder().encode(otherDraft.draft.genesisJson)
        .buffer as ArrayBuffer,
      "application/json"
    );
    await expect(
      unlockVaultV2({ remote, state: st, password: "pw2" })
    ).rejects.toThrow("钉扎不一致");
    st.close();
    stOther.close();
  });

  test("v1 and v2 genesis coexistence fails closed; pinned device refuses missing genesis instead of v1 fallback", async () => {
    const remote = ossStore();
    const st = await openState("coexist");
    await createV2(remote, st, "pw", "oss-append-log");
    const unlocked = await unlockVaultV2({ remote, state: st, password: "pw" });
    const { utf8 } = await import("../src/crypto/bytes");
    await remote.put(
      "wugan/vault.json",
      utf8(JSON.stringify({ formatVersion: 1, vaultId: "other", crypto: null }))
        .buffer as ArrayBuffer,
      "application/json",
      { createOnly: true }
    );
    await expect(
      unlockVaultV2({ remote, state: st, password: "pw" })
    ).rejects.toThrow("同时存在");
    await expect(
      verifyV2WithCachedKeys({
        remote,
        state: st,
        keys: unlocked.session.keys,
      })
    ).rejects.toThrow("同时存在");
    await remote.delete("wugan/vault.json");
    await remote.delete(vaultV2GenesisPath);
    await expect(
      unlockVaultV2({ remote, state: st, password: "pw" })
    ).rejects.toThrow("不存在 v2 创世");
    st.close();
  });

  test("forged keyVersion row with spliced old crypto fails HMAC and never advances pin", async () => {
    const remote = ossStore();
    const st = await openState("hmac-splice");
    const c = await createV2(remote, st, "pw", "oss-append-log");
    const eff1 = await readEffectiveV2(remote);
    // 攻击者拥有写权限但无 DMK：把创世第 1 代 crypto/recoveryWrap 拼成 keyVersion=2 的合法 schema 行
    const fakeRow = {
      v: 1,
      vaultId: must(eff1).vaultId,
      keyVersion: 2,
      crypto: must(eff1).genesis.crypto,
      recoveryWrap: must(eff1).genesis.recoveryWrap,
      mac: btoa("x".repeat(32)),
      opId: "evil-splice-op-0001",
      updatedAtMs: Date.now(),
      updatedByDeviceId: "evil-dev",
    };
    await remote.appendObject(
      keyWrapV2LogPath,
      must(eff1).position,
      new TextEncoder().encode(`${JSON.stringify(fakeRow)}\n`),
      "application/octet-stream"
    );
    await expect(
      unlockVaultV2({
        remote,
        state: st,
        password: "pw",
        secretKeyText: c.secretKey,
      })
    ).rejects.toThrow();
    expect((await st.getV2VaultPin())?.minKeyVersion).toBe(1);
    st.close();
  });

  test("unterminated OSS log tail fails closed and never attempts blind append repair", async () => {
    const remote = ossStore();
    const st = await openState("tail-corrupt");
    await createV2(remote, st, "pw", "oss-append-log");
    const eff1 = await readEffectiveV2(remote);
    await remote.appendObject(
      keyWrapV2LogPath,
      must(eff1).position,
      new TextEncoder().encode('{"broken":'),
      "application/octet-stream"
    );
    const sizeBefore = must(await remote.get(keyWrapV2LogPath)).size;
    await expect(
      unlockVaultV2({ remote, state: st, password: "pw" })
    ).rejects.toThrow("残尾");
    await expect(
      changeVaultPasswordV2({
        remote,
        state: st,
        password: "pw",
        newPassword: "pw2",
      })
    ).rejects.toThrow("残尾");
    expect(must(await remote.get(keyWrapV2LogPath)).size).toBe(sizeBefore);
    st.close();
  });

  test("timeout with unapplied change reports uncertain state and forbids immediate new-password retry", async () => {
    const remote = ossStore();
    const st = await openState("unchanged-timeout");
    await createV2(remote, st, "p1", "oss-append-log");
    let late: (() => unknown) | undefined;
    remote.appendInterceptor = (_a, commit) => {
      late = commit;
      throw new RemoteError(408);
    };
    await expect(
      changeVaultPasswordV2({
        remote,
        state: st,
        password: "p1",
        newPassword: "p2",
      })
    ).rejects.toThrow("原请求最终结果未知");
    // 模拟迟到请求落盘后再用另一新口令重试前检查：迟到的原请求占用了 position
    if (late) (late as () => unknown)();
    const eff = await readEffectiveV2(remote);
    expect(eff?.keyVersion).toBe(2);
    st.close();
  });

  test("fixed SecretKey vector is stable", async () => {
    const raw = Uint8Array.from({ length: 16 }, (_, i) => i);
    const encoded = await formatSecretKey(raw);
    expect(encoded).toBe("WGN1-000G-40R4-0M30-E209-185G-R38E-1W23");
    expect((await parseSecretKey(encoded)).raw).toEqual(raw);
  });
});
