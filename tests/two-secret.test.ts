import { parse } from "valibot";
import { describe, expect, test } from "vitest";
import { KeyWrapV2Crypto, VaultV2Genesis } from "../src/core/schema-v2";
import { concat, utf8 } from "../src/crypto/bytes";
import { createVault } from "../src/crypto/keys";
import {
  formatRecoveryKey,
  formatSecretKey,
  generateRecoveryKey,
  generateSecretKey,
  parseRecoveryKey,
  parseSecretKey,
} from "../src/crypto/secret-key";
import {
  buildKeyWrapV2,
  buildRecoveryWrapV2,
  verifyKeyCheckValue,
  withRecoveryMasterV2,
  withUnlockedMasterV2,
} from "../src/crypto/two-secret";

async function v1Master(meta: {
  vaultId: string;
  salt: string;
  wrappedMasterKey: string;
  params: { iterations: number };
}) {
  const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
  const salt = unb64(meta.salt);
  const pw = await crypto.subtle.importKey(
    "raw",
    utf8("my-pass"),
    "PBKDF2",
    false,
    ["deriveKey"]
  );
  const kek = await crypto.subtle.deriveKey(
    {
      name: "PBKDF2",
      salt,
      iterations: meta.params.iterations,
      hash: "SHA-256",
    },
    pw,
    { name: "AES-GCM", length: 256 },
    false,
    ["decrypt"]
  );
  const b = unb64(meta.wrappedMasterKey);
  return new Uint8Array(
    await crypto.subtle.decrypt(
      {
        name: "AES-GCM",
        iv: b.subarray(0, 12),
        additionalData: utf8(meta.vaultId),
      },
      kek,
      b.subarray(12)
    )
  ) as Uint8Array<ArrayBuffer>;
}

describe("SecretKey and RecoveryKey encoding", () => {
  test("roundtrip with canonical format, case/hyphen tolerance and O/I mapping", async () => {
    const sk = await generateSecretKey();
    expect(sk.raw.byteLength).toBe(16);
    expect(sk.encoded.startsWith("WGN1-")).toBe(true);
    expect(sk.encoded.split("-")).toHaveLength(8);
    expect(sk.encoded.replace(/-/g, "").slice(4)).toHaveLength(28);
    const reparsed = await parseSecretKey(sk.encoded.toLowerCase());
    expect(Array.from(reparsed.raw)).toEqual(Array.from(sk.raw));
    expect(reparsed.id).toBe(sk.id);
    const messy = `WGN1-${sk.encoded.slice(5).replace(/0/g, "O").replace(/1/g, "I")}`;
    expect(await parseSecretKey(messy).then((p) => Array.from(p.raw))).toEqual(
      Array.from(sk.raw)
    );

    const rk = await generateRecoveryKey();
    expect(rk.raw.byteLength).toBe(32);
    expect(rk.encoded.replace(/-/g, "").slice(4)).toHaveLength(54);
    expect((await parseRecoveryKey(rk.encoded)).raw).toEqual(rk.raw);
  });

  test("tampering data bits fails checksum", async () => {
    const enc = await formatSecretKey(new Uint8Array(16));
    await expect(
      parseSecretKey(enc.replace("0000-0000", "1000-0000"))
    ).rejects.toThrow("校验位");
    const renc = await formatRecoveryKey(new Uint8Array(32));
    await expect(
      parseRecoveryKey(renc.replace("000000-000000", "100000-000000"))
    ).rejects.toThrow("校验位");
  });
});

describe("2SKD master key wrapping", () => {
  test("password + SecretKey unlocks and derives same contentKey as v1 master", async () => {
    const v1 = await createVault("my-pass");
    const meta = v1.meta.crypto;
    if (!meta) throw new Error("expected crypto");
    const master = await v1Master({
      ...meta,
      vaultId: v1.meta.vaultId,
      params: meta.params,
    });
    const sk = await generateSecretKey();
    const w = await buildKeyWrapV2({
      password: "my-pass",
      secretKeyRaw: sk.raw,
      master,
      vaultId: "v-1",
      keyVersion: 1,
    });
    expect(atob(w.wrappedMasterKey)).toHaveLength(60);
    expect(atob(w.keyCheck)).toHaveLength(46);
    const keys = await withUnlockedMasterV2(
      {
        password: "my-pass",
        secretKeyRaw: sk.raw,
        crypto: w,
        vaultId: "v-1",
        keyVersion: 1,
      },
      async (_, k) => k
    );
    expect(keys.contentKey.extractable).toBe(false);
    // 与直接用同一 master HKDF 派生的 contentKey 互通
    const hkey = await crypto.subtle.importKey("raw", master, "HKDF", false, [
      "deriveKey",
    ]);
    const expected = await crypto.subtle.deriveKey(
      {
        name: "HKDF",
        salt: new Uint8Array(),
        hash: "SHA-256",
        info: utf8("wugan-content-v1"),
      },
      hkey,
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"]
    );
    const iv = new Uint8Array(12);
    const ct = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv },
      expected,
      utf8("note")
    );
    expect(
      new TextDecoder().decode(
        await crypto.subtle.decrypt(
          { name: "AES-GCM", iv },
          keys.contentKey,
          ct
        )
      )
    ).toBe("note");
    void v1;
  });

  test("wrong password or wrong SecretKey fails and AAD binds parameters", async () => {
    const sk = await generateSecretKey();
    const sk2 = await generateSecretKey();
    const master = crypto.getRandomValues(new Uint8Array(32));
    const w = await buildKeyWrapV2({
      password: "pw-one",
      secretKeyRaw: sk.raw,
      master,
      vaultId: "v-1",
      keyVersion: 2,
    });
    await expect(
      withUnlockedMasterV2(
        {
          password: "pw-two",
          secretKeyRaw: sk.raw,
          crypto: w,
          vaultId: "v-1",
          keyVersion: 2,
        },
        async () => 1
      )
    ).rejects.toThrow("口令或 Secret Key");
    await expect(
      withUnlockedMasterV2(
        {
          password: "pw-one",
          secretKeyRaw: sk2.raw,
          crypto: w,
          vaultId: "v-1",
          keyVersion: 2,
        },
        async () => 1
      )
    ).rejects.toThrow("Secret Key");
    await expect(
      withUnlockedMasterV2(
        {
          password: "pw-one",
          secretKeyRaw: sk.raw,
          crypto: w,
          vaultId: "v-2",
          keyVersion: 2,
        },
        async () => 1
      )
    ).rejects.toThrow("口令或 Secret Key");
    await expect(
      withUnlockedMasterV2(
        {
          password: "pw-one",
          secretKeyRaw: sk.raw,
          crypto: w,
          vaultId: "v-1",
          keyVersion: 3,
        },
        async () => 1
      )
    ).rejects.toThrow("口令或 Secret Key");
    const badSalt = { ...w, salt: btoa("0".repeat(16)) };
    await expect(
      withUnlockedMasterV2(
        {
          password: "pw-one",
          secretKeyRaw: sk.raw,
          crypto: badSalt,
          vaultId: "v-1",
          keyVersion: 2,
        },
        async () => 1
      )
    ).rejects.toThrow();
    // 迭代次数改小先被区间检查拒绝，改区间内值因 AAD/HKDF 不符解包失败
    await expect(
      withUnlockedMasterV2(
        {
          password: "pw-one",
          secretKeyRaw: sk.raw,
          crypto: { ...w, params: { iterations: 1000 } },
          vaultId: "v-1",
          keyVersion: 2,
        },
        async () => 1
      )
    ).rejects.toThrow("迭代次数");
    await expect(
      withUnlockedMasterV2(
        {
          password: "pw-one",
          secretKeyRaw: sk.raw,
          crypto: { ...w, params: { iterations: 600001 } },
          vaultId: "v-1",
          keyVersion: 2,
        },
        async () => 1
      )
    ).rejects.toThrow("口令或 Secret Key");
  });

  test("recovery wrap unlocks same master and is rotatable, schema strict and DoS-safe", async () => {
    const sk = await generateSecretKey();
    const rk = await generateRecoveryKey();
    const rk2 = await generateRecoveryKey();
    const master = crypto.getRandomValues(new Uint8Array(32));
    const w = await buildKeyWrapV2({
      password: "pw",
      secretKeyRaw: sk.raw,
      master,
      vaultId: "v-9",
      keyVersion: 1,
    });
    const rec = await buildRecoveryWrapV2({
      recoveryKeyRaw: rk.raw,
      master,
      vaultId: "v-9",
      recoveryVersion: 1,
    });
    const direct = await withUnlockedMasterV2(
      {
        password: "pw",
        secretKeyRaw: sk.raw,
        crypto: w,
        vaultId: "v-9",
        keyVersion: 1,
      },
      async (_, k) => k
    );
    const viaRec = await withRecoveryMasterV2(
      { recoveryKeyRaw: rk.raw, recoveryWrap: rec, vaultId: "v-9" },
      async (_, k) => k
    );
    const iv = new Uint8Array(12);
    const sealed = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv },
      direct.metaKey,
      utf8("x")
    );
    await expect(
      verifyKeyCheckValue(viaRec.metaKey, "v-9", w.keyCheck)
    ).resolves.toBeUndefined();
    expect(
      await crypto.subtle.decrypt(
        { name: "AES-GCM", iv },
        viaRec.metaKey,
        sealed
      )
    ).toBeDefined();
    await expect(
      withRecoveryMasterV2(
        { recoveryKeyRaw: rk2.raw, recoveryWrap: rec, vaultId: "v-9" },
        async () => 1
      )
    ).rejects.toThrow();
    await expect(
      withRecoveryMasterV2(
        {
          recoveryKeyRaw: rk.raw,
          recoveryWrap: { ...rec, recoveryVersion: 2 },
          vaultId: "v-9",
        },
        async () => 1
      )
    ).rejects.toThrow();
    expect(() => parse(KeyWrapV2Crypto, { ...w, extra: 1 })).toThrow();
    expect(() =>
      parse(KeyWrapV2Crypto, { ...w, params: { iterations: 100 } })
    ).toThrow();
    expect(() => parse(VaultV2Genesis, { formatVersion: 2 })).toThrow();
    void concat;
  });
});
