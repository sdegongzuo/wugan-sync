import {
  type App,
  type ButtonComponent,
  Modal,
  Notice,
  Setting,
} from "obsidian";
import type { ConflictEntry } from "../core/schema";
import { remoteOverwritePlan } from "../sync/conflicts";
import { formatDeviceLabel } from "../sync/devices";
import type { DiagnosticRow } from "./diagnostics";
import {
  type ActivityEntry,
  type ClassifiedError,
  formatClock,
  formatRelative,
  message,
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
  diagnostics: () => Promise<DiagnosticRow[]>;
  allowFile: (path: string) => Promise<void>;
  prioritize: (path: string) => void;
  overwriteFile: (path: string) => Promise<void>;
  sync: () => void;
  openSettings: () => void;
  lock: () => void;
  unlock: () => void;
  openFile: (path: string) => void;
  resolveConflict: (entryId: string) => void;
  overwriteConflict: (entryId: string) => Promise<void>;
  overwriteAllConflicts: (entryIds: string[]) => void;
  openDevices?: () => void;
}

const actionLabel: Record<NonNullable<ClassifiedError["action"]>, string> = {
  "open-settings": "前往设置",
  unlock: "重新解锁",
  retry: "重试",
};

export class ConfirmOverwriteModal extends Modal {
  constructor(
    app: App,
    private config: {
      title: string;
      description: string;
      sources?: string[];
      paths: string[];
      confirmText: string;
      onConfirm: () => void;
    }
  ) {
    super(app);
  }
  onOpen() {
    const c = this.config;
    const root = this.contentEl;
    this.setTitle(c.title);
    root.createEl("p", { text: c.description });
    if (c.sources?.length) {
      root.createEl("p", {
        text: `来源设备：${c.sources.join("、")}`,
        cls: "wugan-log-detail",
      });
    }
    if (c.paths.length) {
      const list = root.createEl("ul", { cls: "wugan-overwrite-preview-list" });
      for (const path of c.paths.slice(0, 10))
        list.createEl("li", { text: path });
      if (c.paths.length > 10)
        list.createEl("li", { text: `… 等共 ${c.paths.length} 个文件` });
    }
    new Setting(root)
      .addButton((b) =>
        b.setButtonText("取消").onClick(() => {
          this.close();
        })
      )
      .addButton((b) =>
        b
          .setButtonText(c.confirmText)
          .setWarning()
          .onClick(() => {
            this.close();
            c.onConfirm();
          })
      );
  }
  onClose() {
    this.contentEl.empty();
  }
}

export class StatusModal extends Modal {
  private timers: number[] = [];
  constructor(
    app: App,
    private snapshot: StatusSnapshot,
    private actions: StatusActions
  ) {
    super(app);
  }
  private armButton(
    b: ButtonComponent,
    idleText: string,
    confirmText: string,
    run: () => Promise<void>,
    busyCheck?: () => boolean
  ) {
    let armed = false;
    let timer: number | undefined;
    const reset = () => {
      armed = false;
      if (timer !== undefined) {
        window.clearTimeout(timer);
        timer = undefined;
      }
      b.setButtonText(idleText);
      b.buttonEl.removeClass("mod-warning");
    };
    b.setButtonText(idleText).onClick(async () => {
      if (busyCheck?.()) return;
      if (!armed) {
        armed = true;
        b.setButtonText(confirmText);
        b.setWarning();
        timer = window.setTimeout(reset, 4000);
        this.timers.push(timer);
        return;
      }
      reset();
      await run();
    });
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
            item.settingEl.addClass("wugan-conflict-item");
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
            if (row.overwrite)
              item.addButton((b) => {
                this.armButton(b, "用云端覆盖", "确认覆盖", async () => {
                  b.setDisabled(true);
                  try {
                    await a.overwriteFile(row.path);
                    await refresh();
                  } catch {
                    b.setDisabled(false);
                  }
                });
              });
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
      const box = root.createDiv();
      const remaining = [...s.conflicts];
      let busy = false;
      let batchButton: ButtonComponent | undefined;
      const formatWho = (deviceId: string) =>
        deviceId === s.deviceId
          ? "本机旧版"
          : (s.label?.(deviceId) ??
            formatDeviceLabel(undefined, deviceId, s.deviceId));
      const header = new Setting(box)
        .setName(`冲突收件箱（${remaining.length}）`)
        .setDesc("未在笔记目录生成多余文件，可逐条处理或一键全部采用云端版本")
        .addButton((b) => {
          batchButton = b;
          b.setButtonText("全部用云端覆盖")
            .setWarning()
            .onClick(() => {
              if (busy || !remaining.length) return;
              const sources = [
                ...new Set(
                  remaining.map((entry) => {
                    const plan = remoteOverwritePlan(entry, s.deviceId ?? "");
                    return formatWho(plan.version.deviceId);
                  })
                ),
              ];
              const paths = remaining.map((entry) => entry.path);
              const ids = remaining.map((entry) => entry.id);
              new ConfirmOverwriteModal(this.app, {
                title: "全部用云端覆盖",
                description: `即将用云端版本处理以下 ${remaining.length} 个冲突文件，本机尚未同步的改动将被直接覆盖且无法撤销。`,
                sources,
                paths,
                confirmText: "确认全部覆盖",
                onConfirm: () => {
                  this.close();
                  a.overwriteAllConflicts(ids);
                },
              }).open();
            });
        });
      header.settingEl.addClass("wugan-conflict-item");
      const updateCount = () => {
        if (!remaining.length) {
          box.remove();
          if (s.stateText.includes("冲突"))
            stateLine.setText("当前状态：✓ 已同步");
          return;
        }
        header.setName(`冲突收件箱（${remaining.length}）`);
        if (s.stateText.includes("冲突"))
          stateLine.setText(`当前状态：⚠ ${remaining.length} 个冲突`);
      };
      for (const item of s.conflicts) {
        const who = formatWho(item.other.deviceId);
        const modeTag =
          item.mode === "local-held" ? "保留本地待合并" : "已保留较新版";
        const plan = remoteOverwritePlan(item, s.deviceId ?? "");
        const row = new Setting(box)
          .setName(item.path)
          .setDesc(
            `${modeTag} · 另一版本来自${who} · ${formatClock(item.other.createdAtMs)}`
          )
          .addButton((b) =>
            b
              .setButtonText("对比处理")
              .setCta()
              .onClick(() => {
                if (busy) return;
                this.close();
                a.resolveConflict(item.id);
              })
          )
          .addButton((b) => {
            this.armButton(
              b,
              plan.changesDisk ? "用云端覆盖" : "保留云端版",
              plan.changesDisk ? "确认覆盖" : "确认保留",
              async () => {
                busy = true;
                batchButton?.setDisabled(true);
                b.setDisabled(true);
                try {
                  await a.overwriteConflict(item.id);
                  const idx = remaining.findIndex((c) => c.id === item.id);
                  if (idx >= 0) remaining.splice(idx, 1);
                  row.settingEl.remove();
                  updateCount();
                } catch (err) {
                  new Notice(message(err));
                  b.setDisabled(false);
                } finally {
                  busy = false;
                  batchButton?.setDisabled(false);
                }
              },
              () => busy
            );
          })
          .addButton((b) =>
            b.setButtonText("打开笔记").onClick(() => {
              if (busy) return;
              this.close();
              a.openFile(item.path);
            })
          );
        row.settingEl.addClass("wugan-conflict-item");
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
    for (const timer of this.timers) window.clearTimeout(timer);
    this.timers = [];
    this.contentEl.empty();
  }
}
