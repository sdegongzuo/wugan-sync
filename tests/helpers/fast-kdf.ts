import { type Bytes, concat, uint32, utf8 } from "../../src/crypto/bytes";

async function fastDeriveBits(
  password: string,
  salt: Bytes,
  iterations: number
): Promise<Bytes> {
  const pwBytes = utf8(password);
  const iterBytes = utf8(String(iterations));
  const input = concat(
    utf8("wugan-fast-kdf-v1\0"),
    uint32(pwBytes.byteLength),
    pwBytes,
    uint32(salt.byteLength),
    salt,
    uint32(iterBytes.byteLength),
    iterBytes
  );
  const digest = await crypto.subtle.digest("SHA-256", input);
  return new Uint8Array(digest);
}

export function createFastPbkdf2Mock(counter: { calls: number }) {
  return {
    async pbkdf2Sha256Bits(
      password: string,
      salt: Bytes,
      iterations: number
    ): Promise<Bytes> {
      counter.calls += 1;
      return fastDeriveBits(password, salt, iterations);
    },
    async pbkdf2Sha256AesKey(
      password: string,
      salt: Bytes,
      iterations: number
    ): Promise<CryptoKey> {
      counter.calls += 1;
      const bits = await fastDeriveBits(password, salt, iterations);
      try {
        return await crypto.subtle.importKey(
          "raw",
          bits,
          { name: "AES-GCM", length: 256 },
          false,
          ["encrypt", "decrypt"]
        );
      } finally {
        bits.fill(0);
      }
    },
  };
}
