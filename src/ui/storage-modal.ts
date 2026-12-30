import { type App, Modal, Setting } from "obsidian";
import type { manualGC } from "../sync/gc-manager";

function size(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1048576) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / 1048576).toFixed(2)} MiB`;
}
export function showStorage(
  app: App,
  plan: Awaited<ReturnType<typeof manualGC>>
) {
  const modal = new Modal(app);
  modal.setTitle("云端存储分析与清理预览");
  const el = modal.contentEl;
  const { current, history, orphan, largest, behind } = plan.storage;
  const total = current + history + orphan;
  if (behind)
    el.createEl("p", {
      text: "本机尚未追上云端，当前内容和大文件排名按本机同步记录计算。同步后再扫描可更新结果。",
    });
  el.createEl("h3", { text: `加密文件对象共 ${size(total)}` });
  el.createEl("p", {
    text: "每个对象只计一次，含分片和清单，不含提交、快照等元数据。",
  });
  for (const [label, value] of [
    ["当前内容", current],
    ["历史、快照与待提交引用", history],
    ["孤立对象（含保护期内）", orphan],
  ] as const) {
    const ratio = total ? value / total : 0;
    const row = new Setting(el)
      .setName(label)
      .setDesc(`${size(value)} · ${(ratio * 100).toFixed(1)}%`);
    const bar = row.controlEl.createEl("progress");
    bar.max = 1;
    bar.value = ratio;
    bar.setAttr("aria-label", label);
  }
  el.createEl("h3", { text: "清理预览 · Dry-run" });
  el.createEl("p", {
    text: `扫描时发现陈旧孤立对象 ${plan.blobs.length} 个，历史提交 ${plan.commits.length} 条，合计 ${size(plan.bytes)}。涉及过期或遗失设备 ${plan.devices.length} 台、可裁剪历史的活跃设备 ${plan.headUpdates.length} 台。当前版本仅提供只读预览与存储分析，不执行远端删除。`,
  });
  if (plan.blocked) el.createEl("p", { text: plan.blocked });
  else if (plan.blobs.length + plan.commits.length + plan.heads.length > 0) {
    const detail = el.createEl("details");
    detail.createEl("summary", { text: "查看清理对象与保留边界" });
    const items = [
      ...plan.headUpdates.map(
        (h) => `${h.deviceId} 保留序号 ≥ ${h.minRetainedSeq}`
      ),
      ...plan.heads,
      ...plan.commits,
      ...plan.blobs,
    ];
    const list = detail.createEl("pre");
    list.style.maxHeight = "25vh";
    list.style.overflow = "auto";
    list.setText(items.join("\n"));
  }
  if (largest.length)
    el.createEl("h3", { text: "最大的文件（按明文大小，最多 10 个）" });
  for (const file of largest)
    new Setting(el).setName(file.path).setDesc(size(file.size));
  modal.open();
}
