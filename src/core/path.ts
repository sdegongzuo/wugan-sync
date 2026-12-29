const reserved = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const illegal = /[:*?"<>|]/;
function validSegment(segment: string) {
  if (!segment || segment === "." || segment === "..") return false;
  if (/[\p{Cc}\p{Cs}]/u.test(segment) || illegal.test(segment)) return false;
  if (/[ .]$/.test(segment)) return false;
  const base = segment.split(".")[0];
  return !reserved.test(base);
}
export function normalizeSyncPath(input: string) {
  const canonicalPath = input
    .replace(/\\/g, "/")
    .replace(/^\/+|\/+$/g, "")
    .replace(/\/+/g, "/");
  const path = canonicalPath.normalize("NFC");
  if (!path || /^[a-z]:/i.test(path) || !path.split("/").every(validSegment))
    throw new Error("Invalid sync path");
  return { path, foldPath: path.toLowerCase() };
}
