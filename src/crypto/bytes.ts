import { gunzipSync, gzipSync } from "fflate";
export type Bytes = Uint8Array<ArrayBuffer>;
export const utf8 = (s: string) => new TextEncoder().encode(s);
export const decode = (b: Bytes) =>
  new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(b);
export const random = (size: number) =>
  crypto.getRandomValues(new Uint8Array(size));
export function randomUUID() {
  const source = globalThis.crypto;
  if (typeof source.randomUUID === "function") return source.randomUUID();
  const bytes = source.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join(
    ""
  );
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
export function concat(...parts: Bytes[]) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let pos = 0;
  for (const p of parts) {
    out.set(p, pos);
    pos += p.length;
  }
  return out;
}
export function uint32(n: number) {
  if (!Number.isInteger(n) || n < 0 || n > 0xffffffff)
    throw new RangeError("Invalid uint32");
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n);
  return b;
}
export async function sha256(data: Bytes) {
  return Array.from(
    new Uint8Array(await crypto.subtle.digest("SHA-256", data)),
    (b) => b.toString(16).padStart(2, "0")
  ).join("");
}
export async function gzip(data: Bytes): Promise<Bytes> {
  if (typeof CompressionStream === "function") {
    try {
      return await transform(data, new CompressionStream("gzip"));
    } catch {}
  }
  return new Uint8Array(gzipSync(data));
}
export async function gunzip(data: Bytes): Promise<Bytes> {
  if (typeof DecompressionStream === "function") {
    try {
      return await transform(data, new DecompressionStream("gzip"));
    } catch {}
  }
  return new Uint8Array(gunzipSync(data));
}
async function transform(
  data: Bytes,
  codec: CompressionStream | DecompressionStream
) {
  return new Uint8Array(
    await new Response(
      new Blob([data]).stream().pipeThrough(codec)
    ).arrayBuffer()
  );
}
