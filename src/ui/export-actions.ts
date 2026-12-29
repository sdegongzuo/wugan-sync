export type ExportResult =
  "downloaded" | "shared" | "copied" | "cancelled" | "manual";
export async function copyToClipboard(text: string): Promise<boolean> {
  const nav = (globalThis as { navigator?: Navigator }).navigator;
  const clipboard = nav?.clipboard;
  if (clipboard && typeof clipboard.writeText === "function") {
    try {
      await clipboard.writeText(text);
      return true;
    } catch {}
  }
  return legacyCopy(text);
}
function legacyCopy(text: string): boolean {
  try {
    const doc = (globalThis as { document?: Document }).document;
    if (!doc?.body || typeof doc.execCommand !== "function") return false;
    const area = doc.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.opacity = "0";
    doc.body.appendChild(area);
    area.select();
    const ok = doc.execCommand("copy");
    area.remove();
    return ok === true;
  } catch {
    return false;
  }
}
async function shareFile(
  text: string,
  filename: string
): Promise<"shared" | "cancelled" | undefined> {
  const nav = (globalThis as { navigator?: Navigator }).navigator;
  if (!nav || typeof nav.share !== "function" || typeof File !== "function")
    return undefined;
  try {
    const file = new File([text], filename, { type: "application/json" });
    if (typeof nav.canShare === "function" && !nav.canShare({ files: [file] }))
      return undefined;
    await nav.share({ files: [file], title: filename });
    return "shared";
  } catch (err) {
    if (
      typeof err === "object" &&
      err !== null &&
      (err as { name?: string }).name === "AbortError"
    )
      return "cancelled";
    return undefined;
  }
}
async function copyResult(text: string): Promise<ExportResult> {
  return (await copyToClipboard(text)) ? "copied" : "manual";
}
export async function exportText(
  text: string,
  filename: string,
  mobile: boolean
): Promise<ExportResult> {
  if (mobile) {
    const shared = await shareFile(text, filename);
    if (shared) return shared;
    return copyResult(text);
  }
  try {
    const url = URL.createObjectURL(
      new Blob([text], { type: "application/json" })
    );
    const link = document.createElement("a");
    link.href = url;
    link.download = filename;
    link.style.display = "none";
    document.body.appendChild(link);
    link.click();
    link.remove();
    globalThis.setTimeout(() => URL.revokeObjectURL(url), 1000);
    return "downloaded";
  } catch {
    return copyResult(text);
  }
}
