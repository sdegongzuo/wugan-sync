export type Bytes = Uint8Array<ArrayBuffer>;
export const utf8 = (s: string) => new TextEncoder().encode(s);
export const decode = (b: Bytes) =>
  new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(b);
export const random = (size: number) =>
  crypto.getRandomValues(new Uint8Array(size));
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
export function gzip(data: Bytes) {
  return transform(data, new CompressionStream("gzip"));
}
export function gunzip(data: Bytes) {
  return transform(data, new DecompressionStream("gzip"));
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
