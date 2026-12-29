import { afterEach, expect, test, vi } from "vitest";
import { decode, gunzip, gzip, randomUUID, utf8 } from "../src/crypto/bytes";

afterEach(() => {
  vi.unstubAllGlobals();
});

test("randomUUID falls back to getRandomValues when randomUUID is missing", () => {
  const source = globalThis.crypto;
  const getRandomValues = source.getRandomValues.bind(source);
  vi.stubGlobal("crypto", { getRandomValues });
  const a = randomUUID();
  const b = randomUUID();
  expect(a).toMatch(
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
  );
  expect(b).toMatch(
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
  );
  expect(a).not.toBe(b);
});

test("randomUUID prefers native crypto.randomUUID", () => {
  vi.stubGlobal("crypto", {
    randomUUID: () => "00000000-0000-4000-8000-000000000000",
  });
  expect(randomUUID()).toBe("00000000-0000-4000-8000-000000000000");
});

test("gzip and gunzip fall back when CompressionStream is unavailable", async () => {
  vi.stubGlobal("CompressionStream", undefined);
  vi.stubGlobal("DecompressionStream", undefined);
  const text = "移动端压缩回退".repeat(200);
  const packed = await gzip(utf8(text));
  expect(packed.length).toBeGreaterThan(2);
  expect(packed[0]).toBe(0x1f);
  expect(packed[1]).toBe(0x8b);
  expect(decode(await gunzip(packed))).toBe(text);
});

test("gzip and gunzip still use streams when available", async () => {
  const text = "stream".repeat(100);
  const packed = await gzip(utf8(text));
  expect(decode(await gunzip(packed))).toBe(text);
});

test("native and fflate gzip outputs decompress across environments", async () => {
  const text = "跨设备压缩互通".repeat(100);
  vi.stubGlobal("CompressionStream", undefined);
  vi.stubGlobal("DecompressionStream", undefined);
  const fallbackPacked = await gzip(utf8(text));
  vi.unstubAllGlobals();
  const nativePacked = await gzip(utf8(text));
  expect(decode(await gunzip(fallbackPacked))).toBe(text);
  vi.stubGlobal("DecompressionStream", undefined);
  expect(decode(await gunzip(nativePacked))).toBe(text);
});
