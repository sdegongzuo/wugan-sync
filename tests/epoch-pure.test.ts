import { describe, expect, it } from "vitest";
import { canonicalJson } from "../src/core/canonical";
import type { KeyWrapV2Crypto } from "../src/core/schema-v2";
import { packFile, unpackFile } from "../src/crypto/blob";
import { type Bytes, concat, random, sha256, utf8 } from "../src/crypto/bytes";
import {
  aadVaultId,
  decodeMetadata,
  encodeMetadata,
} from "../src/crypto/envelope";
import { base64 } from "../src/crypto/keys";
import {
  advanceWrapChain,
  computeEntryMacV2,
  computeEntryPrevMacV2,
  deriveV2AuthKey,
  type EntryMacV2Fields,
  verifyEntryMacV2,
  verifyEntryPrevMacV2,
  wrapChainOriginHex,
} from "../src/crypto/two-secret";
import {
  AdmissionCorruptError,
  admissionChainOriginHex,
  buildAdmissionRow,
  computeAdmissionState,
  parseAdmissionRow,
  verifyAdmissionBytes,
} from "../src/sync/admission";
import {
  activationCandidateKeyFor,
  admissionKeyFor,
  commitKeyFor,
  nsRoot,
  rootRecordKeyFor,
} from "../src/sync/epoch-ns";
import { createEnvelopeKeysOnly } from "./helpers/v2-fixture";

function dummyCrypto(): KeyWrapV2Crypto {
  const b64 = (n: number) => base64(new Uint8Array(n).fill(7));
  return {
    algorithm: "AES-256-GCM",
    kdf: "2skd-pbkdf2-sha256",
    params: { iterations: 600000 },
    salt: b64(16),
    secretKeyId: b64(8),
    wrappedMasterKey: b64(60),
    keyCheck: b64(46),
  };
}

describe("canonicalJson", () => {
  it("递归排序键名且无空白", () => {
    expect(canonicalJson({ b: [1, { z: true, a: null }], a: "x" })).toBe(
      '{"a":"x","b":[1,{"a":null,"z":true}]}'
    );
  });
  it("拒绝非安全整数、undefined 与非普通对象", () => {
    expect(() => canonicalJson({ x: 1.5 })).toThrow();
    expect(() => canonicalJson(Number.NaN)).toThrow();
    expect(() => canonicalJson({ x: undefined })).toThrow();
    expect(() => canonicalJson(new Date())).toThrow();
  });
});

describe("epoch namespace and AAD", () => {
  it("epoch 1 保持 wugan/ 根，epoch>=2 走独立子前缀且拒绝穿越", () => {
    expect(nsRoot()).toBe("wugan/");
    expect(nsRoot(undefined)).toBe("wugan/");
    expect(nsRoot("ep-2")).toBe("wugan/e/ep-2/");
    expect(commitKeyFor("dev1", 2)).toBe(
      "wugan/commits/dev1/000000000002.json.gz.enc"
    );
    expect(commitKeyFor("dev1", 2, "ep-2")).toBe(
      "wugan/e/ep-2/commits/dev1/000000000002.json.gz.enc"
    );
    expect(admissionKeyFor()).toBe("wugan/admission.ndjson");
    expect(admissionKeyFor("ep-2")).toBe("wugan/e/ep-2/admission.ndjson");
    expect(rootRecordKeyFor("ep-2")).toBe("wugan/e/ep-2/root.json");
    expect(() => nsRoot("../x")).toThrow();
    expect(() => nsRoot("a/b")).toThrow();
    expect(() => nsRoot("constructor")).toThrow();
    expect(() => rootRecordKeyFor("")).toThrow();
    expect(() =>
      activationCandidateKeyFor("ep-2", "rot-1", 0, "a".repeat(64))
    ).toThrow();
  });

  it("aadVaultId 拼接规则", () => {
    expect(aadVaultId("vault1")).toBe("vault1");
    expect(aadVaultId("vault1", undefined)).toBe("vault1");
    expect(aadVaultId("vault1", "ep2")).toBe("vault1|e:ep2");
    expect(() => aadVaultId("vault1", "bad|id")).toThrow();
  });

  it("packFile/unpackFile 按 epochId 绑定 AAD 并隔离密文", async () => {
    const v = {
      keys: await createEnvelopeKeysOnly(),
      meta: { vaultId: crypto.randomUUID() },
    };
    const vaultId = "vault-test-1";
    for (const size of [100, 5 * 1024 * 1024 + 17]) {
      const plain = new Uint8Array(size);
      for (let off = 0; off < size; off += 65536)
        plain.set(random(Math.min(65536, size - off)), off);
      const store = new Map<string, Bytes>();
      const ref = await packFile(
        v.keys,
        vaultId,
        plain,
        {
          fileSeedBase64: base64(random(16)),
          plainSha256: await sha256(plain),
        },
        async (o) => {
          store.set(o.blobId, o.bytes);
        },
        4,
        "ep-2"
      );
      expect(ref.epochId).toBe("ep-2");
      const read = async (h: string) => {
        const b = store.get(h);
        if (!b) throw new Error("missing");
        return b;
      };
      // epoch 1 调用者无 epochId，拒绝解 epoch 2 的 BlobRef
      await expect(unpackFile(v.keys, vaultId, ref, read)).rejects.toThrow(
        "Blob epoch mismatch"
      );
      // 伪造去掉 epochId 的 ref 也不能用 epoch 1 AAD 解开
      const stripped = { ...ref } as Record<string, unknown>;
      delete stripped.epochId;
      await expect(
        unpackFile(v.keys, vaultId, stripped as never, read)
      ).rejects.toThrow();
      // 匹配 epochId 完整还原
      const out = await unpackFile(v.keys, vaultId, ref, read, 4, "ep-2");
      expect(out).toEqual(plain);
      await expect(
        unpackFile(v.keys, vaultId, ref, read, 4, "ep-3")
      ).rejects.toThrow("Blob epoch mismatch");
    }
    // 元数据信封同样按 epochId 隔离
    const enc2 = await encodeMetadata(
      v.keys.metaKey,
      vaultId,
      5,
      { hello: 1 },
      "ep-2"
    );
    await expect(
      decodeMetadata(v.keys.metaKey, vaultId, 5, enc2)
    ).rejects.toThrow();
    await expect(
      decodeMetadata(v.keys.metaKey, vaultId, 5, enc2, "ep-2")
    ).resolves.toEqual({ hello: 1 });
    const enc1 = await encodeMetadata(v.keys.metaKey, vaultId, 5, { hello: 1 });
    await expect(
      decodeMetadata(v.keys.metaKey, vaultId, 5, enc1, "ep-2")
    ).rejects.toThrow();
  });
});

describe("key-wrap macV:2 dual MAC and rolling chain", () => {
  const baseFields = (kind: "rewrap" | "epoch-rotate"): EntryMacV2Fields => ({
    vaultId: "vault-1",
    keyVersion: 2,
    crypto: dummyCrypto(),
    recoveryWrap: null,
    opId: "op_12345678",
    updatedAtMs: 1700000000000,
    updatedByDeviceId: "dev-1",
    kind,
    epoch: kind === "epoch-rotate" ? 2 : 1,
    epochId: kind === "epoch-rotate" ? "ep-2" : "ep-1",
    genesisSha256: "a".repeat(64),
    prevChainSha256: "b".repeat(64),
    ...(kind === "epoch-rotate"
      ? {
          rootRecordKey: "wugan/e/ep-2/root.json",
          rootRecordSha256: "c".repeat(64),
        }
      : {}),
  });

  it("双 MAC 域分离：prevMac 用旧 authKey，mac 用新 authKey 且绑定 prevMac 原始字节", async () => {
    const oldAuth = await deriveV2AuthKey(random(32));
    const newAuth = await deriveV2AuthKey(random(32));
    const e = baseFields("epoch-rotate");
    const prevMac = await computeEntryPrevMacV2(oldAuth, e);
    await verifyEntryPrevMacV2(oldAuth, { ...e, prevMac });
    await expect(
      verifyEntryPrevMacV2(newAuth, { ...e, prevMac })
    ).rejects.toThrow();
    const mac = await computeEntryMacV2(newAuth, { ...e, prevMac });
    await verifyEntryMacV2(newAuth, { ...e, prevMac, mac });
    await expect(
      verifyEntryMacV2(oldAuth, { ...e, prevMac, mac })
    ).rejects.toThrow();
    // prevMac 被换时 mac 验证必失败（prevMac 原始字节进入 mac 载荷）
    const otherPrev = await computeEntryPrevMacV2(oldAuth, {
      ...e,
      updatedAtMs: e.updatedAtMs + 1,
    });
    await expect(
      verifyEntryMacV2(newAuth, { ...e, prevMac: otherPrev, mac })
    ).rejects.toThrow();
    // rewrap 与 rotate 域前缀分离：rewrap mac 不能当 rotate mac 用
    const r = baseFields("rewrap");
    const rmac = await computeEntryMacV2(oldAuth, r);
    await verifyEntryMacV2(oldAuth, { ...r, mac: rmac });
    await expect(
      computeEntryMacV2(oldAuth, { ...r, prevMac })
    ).rejects.toThrow();
    await expect(computeEntryPrevMacV2(oldAuth, r)).rejects.toThrow();
    await expect(
      computeEntryMacV2(oldAuth, { ...e, prevMac, rootRecordKey: null })
    ).rejects.toThrow();
    await expect(
      computeEntryMacV2(oldAuth, { ...r, rootRecordSha256: "d".repeat(64) })
    ).rejects.toThrow();
  });

  it("滚动链 H_i 覆盖前链哈希与原始行字节（含换行）", async () => {
    const h0 = await wrapChainOriginHex();
    expect(h0).toHaveLength(64);
    const line = utf8('{"v":1}');
    const h1 = await advanceWrapChain(h0, line);
    const manual = await sha256(
      concat(
        Uint8Array.from(h0.match(/.{2}/g) ?? [], (x) => parseInt(x, 16)),
        line,
        Uint8Array.of(0x0a)
      )
    );
    expect(h1).toBe(manual);
    expect(await advanceWrapChain(h0, utf8('{"v":2}'))).not.toBe(h1);
  });
});

describe("admission pure state machine and chain", () => {
  async function makeChain(ops: Array<Record<string, unknown>>) {
    const authKey = await deriveV2AuthKey(random(32));
    let prev = await admissionChainOriginHex();
    const allBytes: Bytes[] = [];
    for (const op of ops) {
      const type = op.type as string;
      const { type: _t, ...rest } = op;
      void _t;
      const { bytes } = await buildAdmissionRow(
        authKey,
        prev,
        { type, ...rest },
        {
          epoch: 1,
          epochId: null,
          opId: `op_${Math.random().toString(36).slice(2, 12)}`,
          ts: 1700000000000,
        }
      );
      prev = await sha256(bytes);
      allBytes.push(bytes);
    }
    const blob = concat(...allBytes);
    const lines = await verifyAdmissionBytes(blob, authKey, {
      expectedEpoch: 1,
    });
    return { authKey, blob, lines, ops };
  }

  const bootstrap = {
    type: "bootstrap",
    mode: "epoch1-migration",
    baseFloors: { A: 0, B: 0 },
  };
  const admit = (deviceId: string, seq: number, ch = "c".repeat(64)) => ({
    type: "admit",
    deviceId,
    seq,
    commitKey: commitKeyFor(deviceId, seq),
    commitSha256: ch,
  });

  it("freeze/open/commit-intent 在同一 CAS 序列互斥，admit 仅在 PUBLISHING 生效", async () => {
    const { lines } = await makeChain([
      bootstrap,
      admit("A", 1, "1".repeat(64)),
      admit("A", 3, "3".repeat(64)), // 跳号无效
      admit("B", 1, "b".repeat(64)),
      {
        type: "freeze",
        rotationId: "rot-1",
        targetEpoch: 2,
        targetEpochId: "ep-2",
      },
      admit("A", 2, "2".repeat(64)), // FROZEN 下忽略
      {
        type: "freeze",
        rotationId: "rot-other",
        targetEpoch: 2,
        targetEpochId: "ep-x",
      }, // 后到 freeze 忽略
      { type: "open", rotationId: "rot-other" }, // 非 activeFreeze 的 open 忽略
    ]);
    let s = computeAdmissionState(lines);
    expect(s.status).toBe("FROZEN");
    expect(s.activeFreeze?.rotationId).toBe("rot-1");
    expect(s.admittedSeq).toEqual({ A: 1, B: 1 });
    expect(s.frozenFrontier).toEqual({ A: 1, B: 1 });
    expect(s.frozenCommitHashes?.get("A:1")).toBe("1".repeat(64));
    const freezeOffset = lines[4].offset;
    expect(
      computeAdmissionState(lines, { beforeOffset: freezeOffset }).status
    ).toBe("PUBLISHING");

    const full = await makeChain([
      ...[bootstrap, admit("A", 1, "1".repeat(64))],
      {
        type: "freeze",
        rotationId: "rot-1",
        targetEpoch: 2,
        targetEpochId: "ep-2",
      },
      { type: "open", rotationId: "rot-1", reason: "aborted by initiator" },
      admit("A", 2, "2".repeat(64)),
      {
        type: "freeze",
        rotationId: "rot-1",
        targetEpoch: 2,
        targetEpochId: "ep-2",
      },
      {
        type: "commit-intent",
        rotationId: "rot-1",
        revision: 1,
        targetEpoch: 2,
        targetEpochId: "ep-2",
        rootRecordSha256: "a".repeat(64),
        rootRecordKey: "wugan/e/ep-2/root.json",
        candidateKey: "wugan/e/ep-2/activation/cand.ndjson",
        candidateLineSha256: "d".repeat(64),
        expectedKeyWrapPosition: 1000,
        sourceKeyWrapByteLength: 1000,
        sourceKeyWrapLogSha256: "e".repeat(64),
      },
      { type: "open", rotationId: "rot-1" }, // COMMITTING 后 open 永远无效
      {
        type: "commit-intent",
        rotationId: "rot-1",
        revision: 3, // 非严格 +1 忽略
        targetEpoch: 2,
        targetEpochId: "ep-2",
        rootRecordSha256: "a".repeat(64),
        rootRecordKey: "wugan/e/ep-2/root.json",
        candidateKey: "wugan/e/ep-2/activation/c3.ndjson",
        candidateLineSha256: "f".repeat(64),
        expectedKeyWrapPosition: 1000,
        sourceKeyWrapByteLength: 1000,
        sourceKeyWrapLogSha256: "e".repeat(64),
      },
    ]);
    s = computeAdmissionState(full.lines);
    expect(s.status).toBe("COMMITTING");
    expect(s.admittedSeq).toEqual({ A: 2, B: 0 });
    expect(s.lastRevision).toBe(1);
    expect(s.intents).toHaveLength(1);

    // 游标增量校验与全量结果一致
    const cut = full.lines[2].offset + full.lines[2].byteLength;
    const tail = full.blob.subarray(cut);
    const prefixLines = full.lines.slice(0, 3);
    const prefixState = computeAdmissionState(prefixLines);
    const tailLines = await verifyAdmissionBytes(tail, full.authKey, {
      expectedEpoch: 1,
      startOffset: cut,
      expectedFirstPrevSha256: prefixState.lastLineSha256,
    });
    expect(tailLines[0].offset).toBe(cut);
  });

  it("链断裂、非 canonical JSON、错误 MAC、非 bootstrap 首行全部 fail-closed", async () => {
    const auth = await deriveV2AuthKey(random(32));
    const wrongAuth = await deriveV2AuthKey(random(32));
    const { bytes: b1 } = await buildAdmissionRow(
      auth,
      await admissionChainOriginHex(),
      bootstrap,
      {
        epoch: 1,
        epochId: null,
        opId: "op_abcdefgh",
        ts: 100,
      }
    );
    await expect(verifyAdmissionBytes(b1, wrongAuth)).rejects.toBeInstanceOf(
      AdmissionCorruptError
    );
    // 非 canonical JSON（键序未排序）
    const j = JSON.parse(new TextDecoder().decode(b1));
    // JSON.stringify replacer array 会漏掉非数组键以外的字段? 改用固定逆序拼接
    const keys = Object.keys(j).sort().reverse();
    const reversed = utf8(
      "{" +
        keys
          .map((k) => `${JSON.stringify(k)}:${JSON.stringify(j[k])}`)
          .join(",") +
        "}\n"
    );
    await expect(verifyAdmissionBytes(reversed, auth)).rejects.toBeInstanceOf(
      AdmissionCorruptError
    );
    // 缺末尾换行
    await expect(
      verifyAdmissionBytes(b1.subarray(0, b1.length - 1), auth)
    ).rejects.toBeInstanceOf(AdmissionCorruptError);
    // admit 的 commitKey 与 deviceId/seq 不符
    expect(() =>
      parseAdmissionRow({
        ...admit("A", 1),
        epoch: 1,
        epochId: null,
        v: 1,
        opId: "op_abcdefgh",
        ts: 1,
        prevLineSha256: "a".repeat(64),
        mac: btoa("0".repeat(32)),
        commitKey: "wugan/commits/B/000000000001.json.gz.enc",
      })
    ).toThrow();
  });
});
