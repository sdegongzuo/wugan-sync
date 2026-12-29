import { type App, Modal, Setting } from "obsidian";
import type { BulkDecision, BulkReview } from "../sync/bulk-guard";

export function confirmBulk(
  app: App,
  review: BulkReview,
  signal?: AbortSignal
) {
  return new Promise<BulkDecision>((resolve) => {
    const modal = new Modal(app);
    const finish = (decision: BulkDecision) => {
      resolve(decision);
      modal.close();
    };
    const cancel = () => finish("pause");
    modal.onClose = () => {
      signal?.removeEventListener("abort", cancel);
      resolve("pause");
    };
    if (signal?.aborted) return resolve("pause");
    signal?.addEventListener("abort", cancel, { once: true });
    modal.setTitle(review.inbound ? "确认云端批量删除" : "确认本机批量变更");
    const el = modal.contentEl;
    el.createEl("p", {
      text: review.inbound
        ? `云端删除涉及 ${review.deleted.length} 个本地文件。`
        : `将向其他设备同步 ${review.deleted.length} 项删除、${review.modified.length} 项修改。恢复会丢弃下列本地变更，其他新增和重命名仍会同步。`,
    });
    const list = el.createEl("pre");
    list.style.maxHeight = "35vh";
    list.style.overflow = "auto";
    list.setText(
      [
        ...review.deleted.map((p) => `删除  ${p}`),
        ...review.modified.map((p) => `修改  ${p}`),
      ].join("\n")
    );
    el.createEl("p", {
      text: "关闭窗口将暂停同步。点击「立即同步」可重新确认。",
    });
    const actions = new Setting(el).addButton((b) =>
      b.setButtonText("暂停").onClick(cancel)
    );
    let armed = false;
    if (!review.inbound)
      actions.addButton((b) =>
        b.setButtonText("从云端恢复").onClick(() => {
          if (armed) return finish("restore");
          armed = true;
          b.setWarning().setButtonText("确认丢弃本地变更");
        })
      );
    actions.addButton((b) =>
      b
        .setWarning()
        .setButtonText(review.inbound ? "应用删除" : "继续推送")
        .onClick(() => finish("continue"))
    );
    modal.open();
  });
}
