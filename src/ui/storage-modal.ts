import { type App, Modal, Setting } from "obsidian";
import type { manualGC } from "../sync/gc-manager";

function size(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1048576) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / 1048576).toFixed(2)} MiB`;
}
export function showStorage(
  app: App,
  plan: Awaited<ReturnType<typeof manualGC>>,
  execute: (
    signal: AbortSignal,
    progress: (done: number, total: number) => void
  ) => Promise<void>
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
    text: `扫描时发现陈旧孤立对象 ${plan.blobs.length} 个，历史提交 ${plan.commits.length} 条，合计 ${size(plan.bytes)}。涉及过期或遗失设备 ${plan.devices.length} 台、可裁剪历史的活跃设备 ${plan.headUpdates.length} 台。预览不会删除远端对象。`,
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
    const status = el.createEl("p", {
      text: "永久删除清单内的云端对象后，部分历史版本将无法恢复。过期设备重连时会重新分配身份。请先备份，并确认所有设备已升级到支持归档追赶的版本。",
    });
    const controls = new Setting(el);
    let running: AbortController | undefined;
    modal.onClose = () => running?.abort();
    controls.addButton((b) =>
      b
        .setWarning()
        .setButtonText("清理远端…")
        .onClick(() => {
          b.setDisabled(true);
          controls.clear();
          controls.setName("输入「清理」确认永久删除");
          let phrase = "";
          controls.addText((t) =>
            t.setPlaceholder("清理").onChange((value) => {
              phrase = value;
            })
          );
          controls.addButton((confirm) =>
            confirm
              .setWarning()
              .setButtonText("确认永久删除")
              .onClick(async () => {
                if (phrase !== "清理" || running) {
                  status.setText("请准确输入「清理」");
                  return;
                }
                const controller = new AbortController();
                running = controller;
                controls.clear();
                controls.addButton((stop) =>
                  stop.setButtonText("停止清理").onClick(() => {
                    controller.abort();
                    stop.setDisabled(true);
                  })
                );
                status.setText("正在复核清理清单…");
                try {
                  await execute(controller.signal, (done, total) =>
                    status.setText(`清理进度 ${done} / ${total}`)
                  );
                  status.setText(
                    `清理完成，已确认移除 ${plan.heads.length + plan.commits.length + plan.blobs.length} 个远端对象。请重新预览查看最新占用。`
                  );
                  modal.setTitle("远端清理完成");
                } catch (err) {
                  const reason = controller.signal.aborted
                    ? "已停止清理"
                    : err instanceof Error
                      ? err.message
                      : "清理失败";
                  status.setText(
                    `${reason}。已完成的删除无法撤销，请重新预览。`
                  );
                } finally {
                  controls.clear();
                  running = undefined;
                }
              })
          );
        })
    );
  }
  if (largest.length)
    el.createEl("h3", { text: "最大的文件（按明文大小，最多 10 个）" });
  for (const file of largest)
    new Setting(el).setName(file.path).setDesc(size(file.size));
  modal.open();
}
