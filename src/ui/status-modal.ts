import { type App, Modal, Setting } from "obsidian";
import type { ConflictEntry } from "../core/schema";
import { formatDeviceLabel } from "../sync/devices";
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
  conflicts: ConflictEntry[];
  deviceId?: string;
  label?: (deviceId: string) => string;
  issue?: ClassifiedError;
  log: ActivityEntry[];
}

export interface StatusActions {
  diagnostics: () => Promise<
    { path: string; reason: string; allow: boolean; local: boolean }[]
  >;
  allowFile: (path: string) => Promise<void>;
  prioritize: (path: string) => void;
  sync: () => void;
  openSettings: () => void;
  lock: () => void;
  unlock: () => void;
  openFile: (path: string) => void;
  resolveConflict: (entryId: string) => void;
  openDevices?: () => void;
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
    stateLine.addClass("wugan-strong");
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
      )
      .addButton((b) =>
        b.setButtonText("管理设备").onClick(() => {
          this.close();
          a.openDevices?.();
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

    const details = root.createEl("details");
    details.createEl("summary", { text: "未同步 / 已跳过" });
    const panel = details.createDiv();
    let revision = 0;
    const refresh = async () => {
      const current = ++revision;
      panel.empty();
      panel.setText("正在检查…");
      try {
        const rows = await a.diagnostics();
        if (current !== revision || !details.isConnected) return;
        panel.empty();
        new Setting(panel)
          .setName(`共 ${rows.length} 项`)
          .addButton((b) => b.setButtonText("刷新").onClick(refresh));
        let offset = 0;
        const more = () => {
          for (const row of rows.slice(offset, offset + 50)) {
            const item = new Setting(panel)
              .setName(row.path)
              .setDesc(row.reason);
            if (row.local)
              item.addButton((b) =>
                b.setButtonText("打开").onClick(() => {
                  this.close();
                  a.openFile(row.path);
                })
              );
            if (row.allow)
              item.addButton((b) =>
                b.setButtonText("仅放行此文件").onClick(async () => {
                  b.setDisabled(true);
                  await a.allowFile(row.path);
                  await refresh();
                })
              );
            else if (row.local && row.reason === "本地待推送")
              item.addButton((b) =>
                b.setButtonText("优先同步").onClick(() => {
                  this.close();
                  a.prioritize(row.path);
                })
              );
          }
          offset += 50;
          if (offset < rows.length) {
            const next = new Setting(panel).addButton((b) =>
              b.setButtonText("加载更多").onClick(() => {
                next.settingEl.remove();
                more();
              })
            );
          }
        };
        more();
      } catch {
        if (current === revision) panel.setText("检查失败，请重新展开重试");
      }
    };
    details.ontoggle = () => {
      if (details.open) void refresh();
    };
    if (s.conflicts.length) {
      new Setting(root)
        .setName(`冲突收件箱（${s.conflicts.length}）`)
        .setDesc("未在笔记目录生成多余文件，点击下方按钮对比并一键解决");
      for (const item of s.conflicts) {
        const who =
          item.other.deviceId === s.deviceId
            ? "本机旧版"
            : (s.label?.(item.other.deviceId) ??
              formatDeviceLabel(undefined, item.other.deviceId, s.deviceId));
        const modeTag =
          item.mode === "local-held" ? "保留本地待合并" : "已保留较新版";
        new Setting(root)
          .setName(item.path)
          .setDesc(
            `${modeTag} · 另一版本来自${who} · ${formatClock(item.other.createdAtMs)}`
          )
          .addButton((b) =>
            b
              .setButtonText("对比处理")
              .setCta()
              .onClick(() => {
                this.close();
                a.resolveConflict(item.id);
              })
          )
          .addButton((b) =>
            b.setButtonText("打开笔记").onClick(() => {
              this.close();
              a.openFile(item.path);
            })
          );
      }
    }

    root.createEl("p", {
      text: "最近动态",
      cls: "wugan-log-title",
    });
    if (!s.log.length) {
      root.createEl("p", { text: "暂无同步记录" });
    } else {
      for (const entry of s.log.slice(0, 20)) {
        const line = root.createEl("p", {
          text: `${formatClock(entry.atMs)} · ${entry.summary}`,
          cls: "wugan-log-line",
        });
        const detail = [
          entry.detail,
          entry.paths?.length ? entry.paths.join("、") : undefined,
        ]
          .filter(Boolean)
          .join(" · ");
        if (detail) {
          line.title = detail;
          root.createEl("p", {
            text: detail,
            cls: "wugan-log-detail",
          });
        }
      }
    }
  }
  onClose() {
    this.contentEl.empty();
  }
}
