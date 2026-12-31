import { describe, expect, it, vi } from "vitest";

vi.mock("../src/sync/admission", async (orig) => {
  const m = await orig<typeof import("../src/sync/admission")>();
  return { ...m, ADMISSION_NORMAL_LIMIT: 64 * 1024 };
});

import { decode, utf8 } from "../src/crypto/bytes";
import { from64 } from "../src/crypto/keys";
import { readAdmission } from "../src/sync/admission-io";
import { SyncEngine } from "../src/sync/engine";
import { joinEpoch } from "../src/sync/engine-join";
import {
  buildEpochCutoverRoot,
  confirmEpochCutoverFinalCard,
  enterEpochCutoverCommitting,
  freezeEpochCutover,
  prepareEpochCutover,
  sendEpochCutoverActivation,
} from "../src/sync/epoch-cutover";
import {
  RETAINED_UNRECOVERED_META_KEY,
  type RetainedUnrecoveredRecord,
} from "../src/sync/epoch-join-guard";
import { admissionKeyFor } from "../src/sync/epoch-ns";
import { AdmissionSoftLimitReservedError } from "../src/sync/outbox";
import { setupE1Vault } from "./epoch-round2-helpers";

describe("dot 第 3 轮 P1-2：准入软限预留前置与残余容量受限 Outbox 保全（64 KiB mock 软限）", () => {
  it("接近软限时新 push 在 Outbox 落盘前抛 AdmissionSoftLimitReservedError 且 Outbox 保持 0", async () => {
    const v = await setupE1Vault("pw-soft-pre");
    // setupE1Vault 已 confirmAndBootstrapAdmission
    let reached = false;
    for (let i = 0; i < 220; i++) {
      try {
        await v.engine.push("f-" + i + ".md", utf8("body-" + i), 1000 + i);
      } catch (err) {
        expect(err).toBeInstanceOf(AdmissionSoftLimitReservedError);
        reached = true;
        break;
      }
    }
    expect(reached).toBe(true);
    expect(await v.st.outbox()).toHaveLength(0);
    const st = (
      await readAdmission({ remote: v.remote, state: v.st, session: v.session })
    ).state;
    expect(st.lastOffset).toBeLessThan(64 * 1024);
    expect(st.lastOffset).toBeGreaterThan(48 * 1024);
  }, 180_000);

  it("软限临近（>= limit-16KiB）存在已冻结未 admit Outbox 时 C7 走保全例外不清零，切 E2 并 join 保全原文", async () => {
    const v = await setupE1Vault("pw-soft-pres");
    for (let i = 0; i < 220; i++) {
      const st = (
        await readAdmission({
          remote: v.remote,
          state: v.st,
          session: v.session,
        })
      ).state;
      if (st.lastOffset >= 49500) break;
      await v.engine.push(
        "seed-" + i + ".md",
        utf8("seed-body-" + i),
        2000 + i
      );
    }
    const beforeOffset = (
      await readAdmission({ remote: v.remote, state: v.st, session: v.session })
    ).state.lastOffset;
    expect(beforeOffset).toBeGreaterThanOrEqual(49500);
    expect(beforeOffset).toBeLessThan(54000);

    // 注入一次 admission admit 追加失败，制造 Outbox 已冻结落盘但未 admit 的真实行
    const origAppend = v.remote.appendObject!.bind(v.remote);
    let injected = false;
    v.remote.appendObject = async (key, pos, body, signal) => {
      if (!injected && key === admissionKeyFor()) {
        injected = true;
        throw new Error("injected admit append failure near soft limit");
      }
      return origAppend(key, pos, body, signal);
    };
    await expect(
      v.engine.push("victim.md", utf8("VICTIM-UNADMITTED-EXACT-BYTES"), 5000)
    ).rejects.toThrow("injected admit append failure");
    v.remote.appendObject = origAppend;
    expect(injected).toBe(true);
    const ob = await v.st.outbox();
    expect(ob).toHaveLength(1);
    expect(ob[0].commitBytesSha256).toBeTruthy();
    expect(ob[0].seq).toBe(
      ((
        await readAdmission({
          remote: v.remote,
          state: v.st,
          session: v.session,
        })
      ).state.admittedSeq[v.engine.deviceId] ?? 0) + 1
    );

    // 在干净异机上切 E1→E2（C7 在本机运行；但 Outbox 在旧设备 st 上，因此在旧设备 st 上直接发起 C7）
    const prep = await prepareEpochCutover({
      remote: v.remote,
      state: v.st,
      session: v.session,
      newPassword: "pw-soft-e2",
      stage1SecretsConfirmed: true,
    });
    // prepareEpochCutover 已通过 C7（未抛 Outbox 非空错误），保留 Outbox 继续冻结
    expect(await v.st.outbox()).toHaveLength(1);
    await freezeEpochCutover({
      remote: v.remote,
      state: v.st,
      sourceSession: v.session,
      password: "pw-soft-e2",
      secretKeyEncoded: prep.secretKeyEncoded,
    });
    const rb = await buildEpochCutoverRoot({
      remote: v.remote,
      state: v.st,
      sourceSession: v.session,
      password: "pw-soft-e2",
      secretKeyEncoded: prep.secretKeyEncoded,
    });
    await confirmEpochCutoverFinalCard({
      state: v.st,
      password: "pw-soft-e2",
      secretKeyEncoded: prep.secretKeyEncoded,
      confirmedByUser: true,
    });
    await enterEpochCutoverCommitting({
      remote: v.remote,
      state: v.st,
      sourceSession: v.session,
      password: "pw-soft-e2",
      secretKeyEncoded: prep.secretKeyEncoded,
      confirmFinalCardBackedUp: true,
    });
    await sendEpochCutoverActivation({
      remote: v.remote,
      state: v.st,
      sourceSession: v.session,
      password: "pw-soft-e2",
      secretKeyEncoded: prep.secretKeyEncoded,
    });
    const uE2 = await (await import("../src/sync/vault-v2")).unlockVaultV2({
      remote: v.remote,
      state: v.st,
      password: "pw-soft-e2",
      recoveryCard: rb.finalCardJson,
    });
    const engE2 = await SyncEngine.open(
      v.remote,
      v.st,
      uE2.session,
      v.disk as never,
      false
    );
    // 清空 Outbox 以外的普通写门禁干扰：join 内部使用 permit 重放
    const jr = await joinEpoch({
      engine: engE2,
      password: "pw-soft-e2",
      secretKeyEncoded: prep.secretKeyEncoded,
      priorSession: v.session,
      confirmDeletes: true,
    });
    expect(jr.status).toBe("completed");
    const onDisk = v.disk.files.get("victim.md");
    const retained =
      (await v.st.getMeta<RetainedUnrecoveredRecord[]>(
        RETAINED_UNRECOVERED_META_KEY
      )) ?? [];
    const inRetained = retained.some(
      (r) =>
        r.inlineBytesBase64 &&
        decode(from64(r.inlineBytesBase64)) === "VICTIM-UNADMITTED-EXACT-BYTES"
    );
    const inConflicts = v.st
      .getConflicts()
      .some(
        (c) =>
          (c.current?.inlineBase64 &&
            decode(from64(c.current.inlineBase64)) ===
              "VICTIM-UNADMITTED-EXACT-BYTES") ||
          (c.other?.inlineBase64 &&
            decode(from64(c.other.inlineBase64)) ===
              "VICTIM-UNADMITTED-EXACT-BYTES")
      );
    const onDiskMatch =
      onDisk && decode(onDisk.data) === "VICTIM-UNADMITTED-EXACT-BYTES";
    expect(Boolean(onDiskMatch || inRetained || inConflicts)).toBe(true);
  }, 180_000);
});
