export function normalizeSyncPath(input: string) {
  const canonicalPath = input
    .replace(/\\/g, "/")
    .replace(/^\/+|\/+$/g, "")
    .replace(/\/+/g, "/");
  const path = canonicalPath.normalize("NFC");
  if (
    !path ||
    /^[a-z]:/i.test(path) ||
    /[\p{Cc}\p{Cs}]/u.test(path) ||
    path.split("/").some((x) => x === "." || x === "..")
  )
    throw new Error("Invalid sync path");
  return { path, foldPath: path.toLowerCase() };
}
