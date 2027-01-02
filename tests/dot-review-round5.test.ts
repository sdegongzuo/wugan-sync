import { afterAll, describe, expect, it, vi } from "vitest";

const kdfMock = vi.hoisted(() => ({ calls: 0 }));
vi.mock("../src/crypto/pbkdf2", async () => {
  const { createFastPbkdf2Mock } = await import("./helpers/fast-kdf");
  return createFastPbkdf2Mock(kdfMock);
});
afterAll(() => {
  expect(kdfMock.calls).toBeGreaterThan(0);
});

import { type Bytes, decode, sha256, utf8 } from "../src/crypto/bytes";
import { StateStore } from "../src/local/state-store";
import { type Disk, SyncEngine } from "../src/sync/engine";
import { joinEpoch } from "../src/sync/engine-join";
import {
  buildEpochCutoverRoot,
  confirmEpochCutoverFinalCard,
  enterEpochCutoverCommitting,
  freezeEpochCutover,
  prepareEpochCutover,
  sendEpochCutoverActivation,
} from "../src/sync/epoch-cutover";
import { derivePriorSessionForJoin, unlockVaultV2 } from "../src/sync/vault-v2";
import {
  activateCutover,
  memDisk,
  openFreshE2Device,
  setupE1Vault,
} from "./epoch-round2-helpers";

async function readDiskBytes(
  disk: {
    read?: (p: string) => Promise<{ data: Bytes; mtimeMs: number } | null>;
  },
  path: string
): Promise<Bytes> {
  const r = await disk.read?.(path);
  if (!r) throw new Error("missing disk file " + path);
  return r.data;
}

async function cutoverDevice(
  v: Awaited<ReturnType<typeof setupE1Vault>>,
  label: string
) {
  const st = await StateStore.open(
    "r5-cdev-" + label + "-" + crypto.randomUUID()
  );
  await st.commit({ vaultId: v.session.vaultId });
  const disk = memDisk();
  const engine = await SyncEngine.open(
    v.remote,
    st,
    v.session,
    disk as unknown as Disk,
    false
  );
  await engine.pull();
  return {
    remote: v.remote,
    st,
    session: v.session,
    engine,
    disk,
    password: v.password,
  };
}

async function cutoverFromDevice(
  device: {
    remote: Awaited<ReturnType<typeof setupE1Vault>>["remote"];
    st: StateStore;
    session: Awaited<ReturnType<typeof setupE1Vault>>["session"];
  },
  newPw: string
) {
  const prep = await prepareEpochCutover({
    remote: device.remote,
    state: device.st,
    session: device.session,
    newPassword: newPw,
    stage1SecretsConfirmed: true,
  });
  await freezeEpochCutover({
    remote: device.remote,
    state: device.st,
    sourceSession: device.session,
    password: newPw,
    secretKeyEncoded: prep.secretKeyEncoded,
  });
  const rb = await buildEpochCutoverRoot({
    remote: device.remote,
    state: device.st,
    sourceSession: device.session,
    password: newPw,
    secretKeyEncoded: prep.secretKeyEncoded,
  });
  await confirmEpochCutoverFinalCard({
    state: device.st,
    password: newPw,
    secretKeyEncoded: prep.secretKeyEncoded,
    confirmedByUser: true,
  });
  await enterEpochCutoverCommitting({
    remote: device.remote,
    state: device.st,
    sourceSession: device.session,
    password: newPw,
    secretKeyEncoded: prep.secretKeyEncoded,
    confirmFinalCardBackedUp: true,
  });
  const act = await sendEpochCutoverActivation({
    remote: device.remote,
    state: device.st,
    sourceSession: device.session,
    password: newPw,
    secretKeyEncoded: prep.secretKeyEncoded,
  });
  return { cardJson: rb.finalCardJson, skE: prep.secretKeyEncoded, act };
}

describe("dot 第 5 轮复审：同步层反例回归", () => {
  it.each([
    ["planned", "unchanged"],
    ["planned", "delete"],
    ["planned", "modify"],
    ["applied", "delete"],
    ["applied", "modify"],
    ["admitted", "delete"],
    ["admitted", "modify"],
    ["settled", "delete"],
    ["settled", "modify"],
  ])(
    "三方合并 M 跨 E3 接续 %s → %s",
    async (stage, action) => {
      const pwE1 = "pw-r5-p01a-e1";
      const pwE2 = "pw-r5-p01a-e2";
      const pwE3 = "pw-r5-p01a-e3";
      const v = await setupE1Vault(pwE1);
      const baseText = "line1=A\nline2=A";
      const base = utf8(baseText);
      await v.engine.push("doc.md", base, 1);
      v.disk.files.set("doc.md", { data: base, mtimeMs: 1 });
      const c = await cutoverDevice(v, "p01a");
      const rText = "line1=A\nline2=R";
      const rBytes = utf8(rText);
      c.disk.files.set("doc.md", { data: rBytes, mtimeMs: 2 });
      await c.engine.push("doc.md", rBytes, 2);
      const act2 = await activateCutover(c, pwE2);
      const uE2 = await unlockVaultV2({
        remote: v.remote,
        state: v.st,
        password: pwE2,
        recoveryCard: act2.finalCardJson,
      });
      const lText = "line1=L\nline2=A";
      const lBytes = utf8(lText);
      v.disk.files.set("doc.md", { data: lBytes, mtimeMs: 50 });
      const origApply = v.disk.apply.bind(v.disk);
      let crashInjected = false;
      let applyProbe = 0;
      v.disk.apply = async (op, content) => {
        if (op.kind === "put" && op.path === "doc.md") {
          applyProbe++;
          if (stage === "planned" && !crashInjected) {
            crashInjected = true;
            throw new Error("power-loss-before-merge-apply");
          }
        }
        return origApply(op, content);
      };
      const commit = v.st.commit.bind(v.st);
      const save = v.st.writeEpochJoinBoxMarker.bind(v.st);
      v.st.commit = async (batch) => {
        if (stage === "admitted" && batch.removeOutbox?.length && batch.seen) {
          crashInjected = true;
          throw new Error("power-loss-before-merge-apply");
        }
        return commit(batch);
      };
      v.st.writeEpochJoinBoxMarker = async (args) => {
        const plan = (
          args.planIndex as { paths: Record<string, { stage: string }> }
        )?.paths["doc.md"];
        if (
          (stage === "applied" && plan?.stage === "replay-queued") ||
          (stage === "settled" && plan?.stage === "done")
        ) {
          crashInjected = true;
          throw new Error("power-loss-before-merge-apply");
        }
        return save(args);
      };
      const engJoin2 = await SyncEngine.open(
        v.remote,
        v.st,
        uE2.session,
        v.disk as unknown as Disk,
        false
      );
      await expect(
        joinEpoch({
          engine: engJoin2,
          password: pwE2,
          secretKeyEncoded: act2.skE,
          priorSession: v.session,
          confirmDeletes: true,
        })
      ).rejects.toThrow("power-loss-before-merge-apply");
      expect(crashInjected).toBe(true);
      expect(applyProbe).toBeGreaterThan(0);
      v.st.commit = commit;
      v.st.writeEpochJoinBoxMarker = save;
      const merged = "line1=L\nline2=R";
      const published = stage === "admitted" || stage === "settled";
      expect(v.st.files.get("doc.md")?.blob.plainSha256).toBe(
        await sha256(stage === "settled" ? utf8(merged) : rBytes)
      );
      expect(decode(await readDiskBytes(v.disk, "doc.md"))).toBe(
        stage === "planned" ? lText : merged
      );
      const e2Clean = await openFreshE2Device(
        v.remote,
        act2.finalCardJson,
        pwE2
      );
      expect(decode(await readDiskBytes(e2Clean.disk, "doc.md"))).toBe(
        published ? merged : rText
      );
      const modified = "line1=" + (published ? "L" : "A") + "\nline2=E3";
      if (action === "delete") {
        e2Clean.disk.files.delete("doc.md");
        await e2Clean.engine.change({ kind: "delete", path: "doc.md" });
      } else if (action === "modify") {
        e2Clean.disk.files.set("doc.md", {
          data: utf8(modified),
          mtimeMs: 100,
        });
        await e2Clean.engine.push("doc.md", utf8(modified), 100);
      }
      const cut3 = await cutoverFromDevice(
        { remote: v.remote, st: e2Clean.st, session: e2Clean.session },
        pwE3
      );
      const uE3 = await unlockVaultV2({
        remote: v.remote,
        state: v.st,
        password: pwE3,
        recoveryCard: cut3.cardJson,
      });
      const engJoin3 = await SyncEngine.open(
        v.remote,
        v.st,
        uE3.session,
        v.disk as unknown as Disk,
        false
      );
      const jr3 = await joinEpoch({
        engine: engJoin3,
        password: pwE3,
        secretKeyEncoded: cut3.skE,
        priorSession: uE2.session,
        confirmDeletes: true,
      });
      expect(jr3.status).toBe("completed");
      if (published && action === "delete") {
        expect(v.disk.files.has("doc.md")).toBe(false);
        expect(v.st.files.has("doc.md")).toBe(false);
        return;
      }
      const expectText =
        action === "modify"
          ? "line1=L\nline2=E3"
          : stage === "planned" && action === "delete"
            ? lText
            : merged;
      const expectSha = await sha256(utf8(expectText));
      expect(v.st.files.get("doc.md")?.blob.plainSha256).toBe(expectSha);
      expect(decode(await readDiskBytes(v.disk, "doc.md"))).toBe(expectText);
    },
    30_000
  );

  it("P0-1b clean-align 已 done 后用户改回旧内容跨 E3 接续不得静默覆盖", async () => {
    const pwE1 = "pw-r5-p01b-e1";
    const pwE2 = "pw-r5-p01b-e2";
    const pwE3 = "pw-r5-p01b-e3";
    const v = await setupE1Vault(pwE1);
    const a1 = utf8("doc1-A");
    const x2 = utf8("doc2-X");
    await v.engine.push("doc1.md", a1, 1);
    await v.engine.push("doc2.md", x2, 2);
    v.disk.files.set("doc1.md", { data: a1, mtimeMs: 1 });
    v.disk.files.set("doc2.md", { data: x2, mtimeMs: 2 });
    const c = await cutoverDevice(v, "p01b");
    const b1 = utf8("doc1-B");
    const y2 = utf8("doc2-Y");
    c.disk.files.set("doc1.md", { data: b1, mtimeMs: 3 });
    c.disk.files.set("doc2.md", { data: y2, mtimeMs: 4 });
    await c.engine.push("doc1.md", b1, 3);
    await c.engine.push("doc2.md", y2, 4);
    const act2 = await activateCutover(c, pwE2);
    const uE2 = await unlockVaultV2({
      remote: v.remote,
      state: v.st,
      password: pwE2,
      recoveryCard: act2.finalCardJson,
    });
    const origApply = v.disk.apply.bind(v.disk);
    let crashInjected = false;
    let doc1Applied = 0;
    v.disk.apply = async (op, content) => {
      if (op.kind === "put" && op.path === "doc1.md") doc1Applied++;
      if (op.kind === "put" && op.path === "doc2.md") {
        if (!crashInjected) {
          crashInjected = true;
          throw new Error("power-loss-on-doc2-apply");
        }
      }
      return origApply(op, content);
    };
    const engJoin2 = await SyncEngine.open(
      v.remote,
      v.st,
      uE2.session,
      v.disk as unknown as Disk,
      false
    );
    await expect(
      joinEpoch({
        engine: engJoin2,
        password: pwE2,
        secretKeyEncoded: act2.skE,
        priorSession: v.session,
        confirmDeletes: true,
      })
    ).rejects.toThrow("power-loss-on-doc2-apply");
    expect(crashInjected).toBe(true);
    expect(doc1Applied).toBeGreaterThan(0);
    expect(v.st.files.get("doc1.md")?.blob.plainSha256).toBe(await sha256(b1));
    expect(decode(await readDiskBytes(v.disk, "doc1.md"))).toBe("doc1-B");
    expect(decode(await readDiskBytes(v.disk, "doc2.md"))).toBe("doc2-X");
    v.disk.files.set("doc1.md", { data: a1, mtimeMs: 999 });
    const e2Clean = await openFreshE2Device(v.remote, act2.finalCardJson, pwE2);
    expect(decode(await readDiskBytes(e2Clean.disk, "doc1.md"))).toBe("doc1-B");
    const cut3 = await cutoverFromDevice(
      { remote: v.remote, st: e2Clean.st, session: e2Clean.session },
      pwE3
    );
    const uE3 = await unlockVaultV2({
      remote: v.remote,
      state: v.st,
      password: pwE3,
      recoveryCard: cut3.cardJson,
    });
    const engJoin3 = await SyncEngine.open(
      v.remote,
      v.st,
      uE3.session,
      v.disk as unknown as Disk,
      false
    );
    const jr3 = await joinEpoch({
      engine: engJoin3,
      password: pwE3,
      secretKeyEncoded: cut3.skE,
      priorSession: uE2.session,
      confirmDeletes: true,
    });
    expect(jr3.status).toBe("completed");
    expect(v.st.files.get("doc1.md")?.blob.plainSha256).toBe(await sha256(a1));
    expect(decode(await readDiskBytes(v.disk, "doc1.md"))).toBe("doc1-A");
    expect(v.st.files.get("doc2.md")?.blob.plainSha256).toBe(await sha256(y2));
    expect(decode(await readDiskBytes(v.disk, "doc2.md"))).toBe("doc2-Y");
  }, 30_000);

  it("P1-2 旧纪元只读取证得到只读 priorSession、不回退 pin/不安装旧密钥，错误凭据拒绝", async () => {
    const pwE1 = "pw-r5-p12-e1";
    const pwE2 = "pw-r5-p12-e2";
    const v = await setupE1Vault(pwE1);
    const doc = utf8("doc-p12");
    await v.engine.push("doc.md", doc, 1);
    v.disk.files.set("doc.md", { data: doc, mtimeMs: 1 });
    const c = await cutoverDevice(v, "p12");
    const act = await activateCutover(c, pwE2);
    const pinOld = await v.st.getV2VaultPin();
    const oldSk = await v.st.getV2SecretKey({
      vaultId: pinOld!.vaultId,
      genesisSha256: pinOld!.genesisSha256,
    });
    expect(oldSk).toBeTruthy();
    const uE2 = await unlockVaultV2({
      remote: v.remote,
      state: v.st,
      password: pwE2,
      recoveryCard: act.finalCardJson,
    });
    const pin0 = await v.st.getV2VaultPin();
    const pinBefore = JSON.stringify(await v.st.getV2VaultPin());
    const skBefore = await v.st.getV2SecretKey({
      vaultId: pin0!.vaultId,
      genesisSha256: pin0!.genesisSha256,
    });
    expect(skBefore).toBe(act.skE);
    const derived = await derivePriorSessionForJoin({
      remote: v.remote,
      state: v.st,
      targetSession: uE2.session,
      password: pwE1,
      secretKeyText: oldSk,
    });
    expect(derived.epoch).toBe(1);
    expect(derived.epochId).toBeUndefined();
    expect(derived.vaultId).toBe(v.session.vaultId);
    expect(derived.protocolVersion).toBe(2);
    expect(derived.authKey).toBeTruthy();
    expect(JSON.stringify(await v.st.getV2VaultPin())).toBe(pinBefore);
    expect(
      await v.st.getV2SecretKey({
        vaultId: pin0!.vaultId,
        genesisSha256: pin0!.genesisSha256,
      })
    ).toBe(skBefore);
    await expect(
      derivePriorSessionForJoin({
        remote: v.remote,
        state: v.st,
        targetSession: uE2.session,
        password: pwE1 + "-wrong",
        secretKeyText: oldSk,
      })
    ).rejects.toThrow();
    await expect(
      derivePriorSessionForJoin({
        remote: v.remote,
        state: v.st,
        targetSession: uE2.session,
      })
    ).rejects.toThrow();
  }, 30_000);
});
