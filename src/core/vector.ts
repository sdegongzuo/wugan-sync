export type Seen = Record<string, number>;
function seq(v: Seen, id: string) {
  return typeof v[id] === "number" ? v[id] : 0;
}
export function mergeMax(a: Seen, b: Seen): Seen {
  return Object.fromEntries(
    [...new Set([...Object.keys(a), ...Object.keys(b)])].map((id) => [
      id,
      Math.max(seq(a, id), seq(b, id)),
    ])
  );
}
function ahead(a: Seen, b: Seen) {
  return Object.keys(a).some((id) => a[id] > seq(b, id));
}
export function happensBefore(a: Seen, b: Seen) {
  return !ahead(a, b) && ahead(b, a);
}
export function isConcurrent(a: Seen, b: Seen) {
  return ahead(a, b) && ahead(b, a);
}
export function versionCovered(
  c: { deviceId: string; seq: number; seen: Seen },
  deviceId: string,
  versionSeq: number | undefined
) {
  if (versionSeq === undefined || versionSeq <= 0) return false;
  if (deviceId === c.deviceId) return versionSeq <= c.seq;
  return seq(c.seen, deviceId) >= versionSeq;
}
type Stamp = { createdAtMs: number; deviceId: string };
export function compareStamp(a: Stamp, b: Stamp) {
  return (
    a.createdAtMs - b.createdAtMs ||
    (a.deviceId === b.deviceId ? 0 : a.deviceId < b.deviceId ? -1 : 1)
  );
}
