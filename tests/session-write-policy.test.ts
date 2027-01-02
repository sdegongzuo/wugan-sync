import "fake-indexeddb/auto";
import { readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { describe, expect, test } from "vitest";
import {
  META_PREFIX_REGISTRY,
  META_REGISTRY,
  metaClearBlockReason,
  resetKeepMetaKeys,
  unbindKeepMetaKeys,
} from "../src/local/meta-registry";
import { StateStore } from "../src/local/state-store";
import { deriveWriteBlockReason } from "../src/ui/session-write-policy";

describe("SessionWritePolicy 写阻断纯函数优先级", () => {
  test("按 sessionIntegrityError > epochReadyBlockedReason > ossReadOnlyReason > v2IfMatchReadOnlyReason > userPullOnly 派生", () => {
    expect(
      deriveWriteBlockReason({
        provider: "oss",
        ossVersioning: "enabled",
        v2Effective: { updateMode: "if-match-object" },
        remoteSupportsPutIfMatch: false,
        sessionIntegrityError: "integrity-err",
        epochReadyBlockedReason: "epoch-err",
        userPullOnly: true,
      })
    ).toBe("integrity-err");

    expect(
      deriveWriteBlockReason({
        provider: "oss",
        ossVersioning: "enabled",
        v2Effective: { updateMode: "if-match-object" },
        remoteSupportsPutIfMatch: false,
        epochReadyBlockedReason: "epoch-err",
        userPullOnly: true,
      })
    ).toBe("epoch-err");

    expect(
      deriveWriteBlockReason({
        provider: "oss",
        ossVersioning: "suspended",
        v2Effective: { updateMode: "if-match-object" },
        remoteSupportsPutIfMatch: false,
        userPullOnly: true,
      })
    ).toContain("OSS 桶版本控制");

    expect(
      deriveWriteBlockReason({
        provider: "r2",
        v2Effective: { updateMode: "if-match-object" },
        remoteSupportsPutIfMatch: false,
        userPullOnly: true,
      })
    ).toContain("If-Match");

    expect(
      deriveWriteBlockReason({
        provider: "r2",
        v2Effective: { updateMode: "if-match-object" },
        remoteSupportsPutIfMatch: true,
        userPullOnly: true,
      })
    ).toContain("只读镜像");

    expect(
      deriveWriteBlockReason({
        provider: "oss",
        ossVersioning: "disabled",
        v2Effective: { updateMode: "oss-append-log" },
        remoteSupportsPutIfMatch: false,
      })
    ).toBeUndefined();
  });
});

describe("META_REGISTRY 单源完整性与重置/解绑语义", () => {
  test("源码中写入/读取的顶层 meta 键均已在 META_REGISTRY 登记", async () => {
    const keys = new Set<string>();
    const scanDir = async (dir: string) => {
      const entries = await readdir(dir, { withFileTypes: true });
      for (const entry of entries) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) await scanDir(full);
        else if (entry.name.endsWith(".ts")) {
          const src = new TextDecoder().decode(await readFile(full));
          for (const m of src.matchAll(
            /export const \w+_META_KEY\s*=\s*"([^"]+)"/g
          )) {
            keys.add(m[1]);
          }
          for (const m of src.matchAll(
            /(?:getMeta|setMeta|this\.meta)(?:<[^>]+>)?\(\s*"([^"]+)"/g
          )) {
            keys.add(m[1]);
          }
          for (const m of src.matchAll(
            /\b(?:m|store|meta)\.(?:get|delete)\(\s*"([^"]+)"\s*\)/g
          )) {
            keys.add(m[1]);
          }
          for (const m of src.matchAll(
            /\b(?:m|store|meta)\.put\([^;]*?,\s*"([^"]+)"\s*\)/g
          )) {
            keys.add(m[1]);
          }
        }
      }
    };
    await scanDir(resolve("src"));
    const unregistered = [...keys].filter((k) => !(k in META_REGISTRY)).sort();
    expect(unregistered).toEqual([]);
  });

  test("resetKeepMetaKeys 保留 deviceId / epochReadyForSync / verifiedEpochBindings / syncCostStats，unbindKeepMetaKeys 仅保留基础格式键", () => {
    const resetKeep = resetKeepMetaKeys();
    expect(resetKeep.has("deviceId")).toBe(true);
    expect(resetKeep.has("epochReadyForSync")).toBe(true);
    expect(resetKeep.has("verifiedEpochBindings")).toBe(true);
    expect(resetKeep.has("syncCostStats")).toBe(true);
    expect(resetKeep.has("retainedUnrecoveredConflicts")).toBe(true);
    expect(resetKeep.has("seen")).toBe(false);
    expect(resetKeep.has("appliedRootSha256")).toBe(false);

    const unbindKeep = unbindKeepMetaKeys();
    expect([...unbindKeep].sort()).toEqual([
      "schemaVersion",
      "snapshotGuard",
      "storageFormat",
    ]);
    expect(META_PREFIX_REGISTRY.map((p) => p.prefix).sort()).toEqual([
      "conflict-bytes:",
      "conflict:",
      "retained-bytes:",
      "retained:",
    ]);
  });

  test("resetSyncIndex 保留 deviceId 与 epochReadyForSync，并在存在 join/fresh marker 时阻断", async () => {
    const st = await StateStore.open(`meta-reg-${crypto.randomUUID()}`);
    const devId = await st.deviceId();
    const ready = {
      vaultId: "v-1",
      epoch: 2,
      epochId: "e-2",
      rootRecordSha256: "abc",
    };
    await st.commit({
      metaPut: {
        epochReadyForSync: ready,
        verifiedEpochBindings: { k1: true },
        syncCostStats: { month: "2027-01", reads: 5 },
        appliedRootSha256: "old-root",
      },
    });
    await st.resetSyncIndex();
    expect(await st.deviceId()).toBe(devId);
    expect(await st.getMeta("epochReadyForSync")).toEqual(ready);
    expect(await st.getMeta("verifiedEpochBindings")).toEqual({ k1: true });
    expect(await st.getMeta("syncCostStats")).toEqual({
      month: "2027-01",
      reads: 5,
    });
    expect(await st.getMeta("appliedRootSha256")).toBeUndefined();

    await st.commit({ metaPut: { epochJoinMarker: { txId: "j1" } } });
    await expect(st.assertResettable({ allowRetained: true })).rejects.toThrow(
      "纪元加入事务"
    );
    await st.commit({
      metaDelete: ["epochJoinMarker"],
      metaPut: { epochFreshInitMarker: { txId: "f1" } },
    });
    await expect(st.assertResettable({ allowRetained: true })).rejects.toThrow(
      "空库初始化事务"
    );
    expect(metaClearBlockReason("conflicts", [], () => 0)).toBeUndefined();
    expect(metaClearBlockReason("conflicts", [{}], () => 0)).toBeDefined();
    st.close();
  });
});
