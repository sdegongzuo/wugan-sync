import { type App, Modal, Setting } from "obsidian";
import type { ConflictRecord } from "../sync/apply";
import {
  type ActivityEntry,
  type ClassifiedError,
  formatClock,
  formatRelative,
} from "./messages";

export interface StatusSnapshot {
  locked: boolean;
  stateText: string;
  stateTitle: string;
  provider: string;
  remote: string;
  lastSync?: { atMs: number; pushed: number; pulled: number };
  conflicts: ConflictRecord[];
  issue?: ClassifiedError;
  log: ActivityEntry[];
}

export interface StatusActions {
  sync: () => void;
  openSettings: () => void;
  lock: () => void;
  unlock: () => void;
  openFile: (path: string) => void;
  clearConflicts: () => void;
}

const actionLabel: Record<NonNullable<ClassifiedError["action"]>, string> = {
  "open-settings": "前往设置",
  unlock: "重新解锁",
  retry: "重试",
};

export class StatusModal extends Modal {
  constructor(
    app: App,
    private snapshot: StatusSnapshot,
    private actions: StatusActions
  ) {
    super(app);
  }
  onOpen() {
    const s = this.snapshot;
    const a = this.actions;
    const root = this.contentEl;
    this.setTitle("无感同步状态");

    const overview = root.createDiv();
    const stateLine = overview.createEl("p", {
      text: `当前状态：${s.stateText}`,
    });
    stateLine.style.fontWeight = "600";
    if (s.stateTitle) stateLine.title = s.stateTitle;
    overview.createEl("p", { text: `远端：${s.provider} · ${s.remote}` });
    const last = s.lastSync;
    overview.createEl("p", {
      text: last
        ? `上次同步：${formatRelative(last.atMs)}（${formatClock(last.atMs)}）· 推送 ${last.pushed} / 拉取 ${last.pulled}`
        : "上次同步：尚未同步",
    });
    new Setting(root)
      .addButton((b) =>
        b
          .setButtonText("立即同步")
          .setCta()
          .onClick(() => {
            this.close();
            a.sync();
          })
      )
      .addButton((b) =>
        b.setButtonText("打开设置").onClick(() => {
          this.close();
          a.openSettings();
        })
      )
      .addButton((b) =>
        b.setButtonText(s.locked ? "解锁" : "锁定").onClick(() => {
          this.close();
          if (s.locked) a.unlock();
          else a.lock();
        })
      );

    if (s.issue) {
      const issue = root.createDiv();
      issue.createEl("p", { text: s.issue.userMessage });
      const action = s.issue.action;
      new Setting(issue).addButton((b) =>
        b.setButtonText(actionLabel[action ?? "retry"]).onClick(() => {
          this.close();
          if (action === "open-settings") a.openSettings();
          else if (action === "unlock") a.unlock();
          else a.sync();
        })
      );
    }

    if (s.conflicts.length) {
      new Setting(root)
        .setName(`冲突副本（${s.conflicts.length}）`)
        .addButton((b) =>
          b.setButtonText("清空提示").onClick(() => {
            this.close();
            a.clearConflicts();
          })
        );
      for (const item of s.conflicts) {
        new Setting(root)
          .setName(item.source)
          .setDesc(`副本：${item.copy} · ${formatClock(item.atMs)}`)
          .addButton((b) =>
            b.setButtonText("打开原文件").onClick(() => {
              this.close();
              a.openFile(item.source);
            })
          )
          .addButton((b) =>
            b.setButtonText("打开副本").onClick(() => {
              this.close();
              a.openFile(item.copy);
            })
          );
      }
    }

    const logTitle = root.createEl("p", { text: "最近动态" });
    logTitle.style.fontWeight = "600";
    logTitle.style.marginTop = "16px";
    if (!s.log.length) {
      root.createEl("p", { text: "暂无同步记录" });
    } else {
      for (const entry of s.log.slice(0, 20)) {
        const line = root.createEl("p", {
          text: `${formatClock(entry.atMs)} · ${entry.summary}`,
        });
        line.style.margin = "2px 0";
        const detail = [
          entry.detail,
          entry.paths?.length ? entry.paths.join("、") : undefined,
        ]
          .filter(Boolean)
          .join(" · ");
        if (detail) line.title = detail;
      }
    }
  }
  onClose() {
    this.contentEl.empty();
  }
}
