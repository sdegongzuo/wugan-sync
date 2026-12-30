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

export type StatusTone =
  "ok" | "syncing" | "pending" | "warn" | "error" | "muted";

export interface StatusSnapshot {
  locked: boolean;
  syncing?: boolean;
  tone?: StatusTone;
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

function clearTimers(list: number[]) {
  for (const timer of list) window.clearTimeout(timer);
  list.length = 0;
}

function conflictSignature(s: StatusSnapshot) {
  return s.conflicts
    .map((item) => {
      const who =
        item.other.deviceId === s.deviceId
          ? "self"
          : (s.label?.(item.other.deviceId) ?? item.other.deviceId);
      return `${item.id}:${item.path}:${item.mode}:${item.other.createdAtMs}:${who}`;
    })
    .join("|");
}

function logSignature(entries: ActivityEntry[]) {
  return entries
    .slice(0, 20)
    .map(
      (entry) =>
        `${entry.atMs}:${entry.level}:${entry.summary}:${entry.detail ?? ""}:${entry.paths?.join(",") ?? ""}`
    )
    .join("|");
}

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

export class StatusPanel {
  private conflictTimers: number[] = [];
  private diagTimers: number[] = [];
  private overviewEl: HTMLElement;
  private issueEl: HTMLElement;
  private conflictsEl: HTMLElement;
  private diagnosticsEl: HTMLElement;
  private logEl: HTMLElement;
  private stateTextEl?: HTMLElement;
  private conflictKey?: string;
  private logKey?: string;
  private snapshot: StatusSnapshot;

  constructor(
    private app: App,
    root: HTMLElement,
    initial: StatusSnapshot,
    private actions: StatusActions,
    private options?: { onDismiss?: () => void; compact?: boolean }
  ) {
    this.snapshot = initial;
    this.overviewEl = root.createDiv({
      cls: options?.compact ? "wugan-pane-section" : undefined,
    });
    this.issueEl = root.createDiv({
      cls: options?.compact ? "wugan-pane-section" : undefined,
    });
    this.conflictsEl = root.createDiv({
      cls: options?.compact ? "wugan-pane-section" : undefined,
    });
    this.diagnosticsEl = root.createDiv({
      cls: options?.compact ? "wugan-pane-section" : undefined,
    });
    this.logEl = root.createDiv({
      cls: options?.compact ? "wugan-pane-section" : undefined,
    });
    this.mountDiagnostics();
    this.update(initial);
  }

  private dismiss() {
    this.options?.onDismiss?.();
  }

  private armButton(
    timers: number[],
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
        timers.push(timer);
        return;
      }
      reset();
      await run();
    });
  }

  update(next: StatusSnapshot) {
    this.snapshot = next;
    this.renderOverview(next);
    this.renderIssue(next);
    const nextConflictKey = conflictSignature(next);
    if (nextConflictKey !== this.conflictKey) {
      this.conflictKey = nextConflictKey;
      this.renderConflicts(next);
    }
    const nextLogKey = logSignature(next.log);
    if (nextLogKey !== this.logKey) {
      this.logKey = nextLogKey;
      this.renderLog(next);
    }
  }

  private renderOverview(s: StatusSnapshot) {
    const a = this.actions;
    this.overviewEl.empty();
    const last = s.lastSync;
    const lastText = last
      ? `上次同步：${formatRelative(last.atMs)}（${formatClock(last.atMs)}）· 推送 ${last.pushed} / 拉取 ${last.pulled}`
      : "上次同步：尚未同步";

    if (this.options?.compact) {
      const card = this.overviewEl.createDiv({ cls: "wugan-pane-card" });
      const badge = card.createDiv({
        text: s.stateText,
        cls: `wugan-pane-badge wugan-tone-${s.tone ?? "ok"}`,
      });
      if (s.stateTitle) badge.title = s.stateTitle;
      this.stateTextEl = badge;
      card.createDiv({ text: lastText, cls: "wugan-pane-meta" });
      card.createDiv({
        text: `远端：${s.provider} · ${s.remote}`,
        cls: "wugan-pane-meta",
      });

      const bar = this.overviewEl.createDiv({ cls: "wugan-pane-actions" });
      const syncBtn = bar.createEl("button", {
        text: s.syncing ? "同步中…" : "立即同步",
        cls: "mod-cta",
      });
      syncBtn.disabled = !!s.syncing;
      syncBtn.addEventListener("click", () => {
        this.dismiss();
        a.sync();
      });

      const settingsBtn = bar.createEl("button", { text: "打开设置" });
      settingsBtn.addEventListener("click", () => {
        this.dismiss();
        a.openSettings();
      });

      const lockBtn = bar.createEl("button", {
        text: s.locked ? "解锁" : "锁定",
      });
      lockBtn.addEventListener("click", () => {
        this.dismiss();
        if (s.locked) a.unlock();
        else a.lock();
      });

      if (a.openDevices) {
        const devicesBtn = bar.createEl("button", { text: "管理设备" });
        devicesBtn.addEventListener("click", () => {
          this.dismiss();
          a.openDevices?.();
        });
      }
      return;
    }

    const overview = this.overviewEl.createDiv();
    const stateLine = overview.createEl("p", {
      text: `当前状态：${s.stateText}`,
    });
    stateLine.addClass("wugan-strong");
    if (s.stateTitle) stateLine.title = s.stateTitle;
    this.stateTextEl = stateLine;
    overview.createEl("p", { text: `远端：${s.provider} · ${s.remote}` });
    overview.createEl("p", { text: lastText });
    new Setting(this.overviewEl)
      .addButton((b) =>
        b
          .setButtonText("立即同步")
          .setCta()
          .onClick(() => {
            this.dismiss();
            a.sync();
          })
      )
      .addButton((b) =>
        b.setButtonText("打开设置").onClick(() => {
          this.dismiss();
          a.openSettings();
        })
      )
      .addButton((b) =>
        b.setButtonText(s.locked ? "解锁" : "锁定").onClick(() => {
          this.dismiss();
          if (s.locked) a.unlock();
          else a.lock();
        })
      )
      .addButton((b) =>
        b.setButtonText("管理设备").onClick(() => {
          this.dismiss();
          a.openDevices?.();
        })
      );
  }

  private renderIssue(s: StatusSnapshot) {
    this.issueEl.empty();
    if (!s.issue) {
      this.issueEl.addClass("is-hidden");
      return;
    }
    this.issueEl.removeClass("is-hidden");
    const box = this.issueEl.createDiv({
      cls: this.options?.compact ? "wugan-pane-issue" : undefined,
    });
    box.createEl("p", { text: s.issue.userMessage });
    const action = s.issue.action;
    const a = this.actions;
    new Setting(box).addButton((b) =>
      b.setButtonText(actionLabel[action ?? "retry"]).onClick(() => {
        this.dismiss();
        if (action === "open-settings") a.openSettings();
        else if (action === "unlock") a.unlock();
        else a.sync();
      })
    );
  }

  private mountDiagnostics() {
    const a = this.actions;
    const details = this.diagnosticsEl.createEl("details", {
      cls: this.options?.compact ? "wugan-pane-details" : undefined,
    });
    details.createEl("summary", { text: "未同步 / 已跳过" });
    const panel = details.createDiv();
    let revision = 0;
    const refresh = async () => {
      const current = ++revision;
      clearTimers(this.diagTimers);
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
                  this.dismiss();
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
                  this.dismiss();
                  a.prioritize(row.path);
                })
              );
            if (row.overwrite)
              item.addButton((b) => {
                this.armButton(
                  this.diagTimers,
                  b,
                  "用云端覆盖",
                  "确认覆盖",
                  async () => {
                    b.setDisabled(true);
                    try {
                      await a.overwriteFile(row.path);
                      await refresh();
                    } catch {
                      b.setDisabled(false);
                    }
                  }
                );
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
  }

  private renderConflicts(s: StatusSnapshot) {
    clearTimers(this.conflictTimers);
    this.conflictsEl.empty();
    if (!s.conflicts.length) {
      this.conflictsEl.addClass("is-hidden");
      return;
    }
    this.conflictsEl.removeClass("is-hidden");
    const a = this.actions;
    const box = this.conflictsEl.createDiv();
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
                this.dismiss();
                a.overwriteAllConflicts(ids);
              },
            }).open();
          });
      });
    header.settingEl.addClass("wugan-conflict-item");
    const updateCount = () => {
      const prefix = this.options?.compact ? "" : "当前状态：";
      if (!remaining.length) {
        box.remove();
        this.conflictsEl.addClass("is-hidden");
        if (this.snapshot.stateText.includes("冲突"))
          this.stateTextEl?.setText(`${prefix}✓ 已同步`);
        return;
      }
      header.setName(`冲突收件箱（${remaining.length}）`);
      if (this.snapshot.stateText.includes("冲突"))
        this.stateTextEl?.setText(`${prefix}⚠ ${remaining.length} 个冲突`);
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
              this.dismiss();
              a.resolveConflict(item.id);
            })
        )
        .addButton((b) => {
          this.armButton(
            this.conflictTimers,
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
            this.dismiss();
            a.openFile(item.path);
          })
        );
      row.settingEl.addClass("wugan-conflict-item");
    }
  }

  private renderLog(s: StatusSnapshot) {
    this.logEl.empty();
    this.logEl.createEl("p", {
      text: "最近动态",
      cls: "wugan-log-title",
    });
    if (!s.log.length) {
      this.logEl.createEl("p", { text: "暂无同步记录" });
      return;
    }
    for (const entry of s.log.slice(0, 20)) {
      const line = this.logEl.createEl("p", {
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
        this.logEl.createEl("p", {
          text: detail,
          cls: "wugan-log-detail",
        });
      }
    }
  }

  destroy() {
    clearTimers(this.conflictTimers);
    clearTimers(this.diagTimers);
  }
}

export class StatusModal extends Modal {
  private panel?: StatusPanel;
  constructor(
    app: App,
    private snapshot: StatusSnapshot,
    private actions: StatusActions
  ) {
    super(app);
  }
  onOpen() {
    this.setTitle("无感同步状态");
    this.panel = new StatusPanel(
      this.app,
      this.contentEl,
      this.snapshot,
      this.actions,
      { onDismiss: () => this.close() }
    );
  }
  onClose() {
    this.panel?.destroy();
    this.panel = undefined;
    this.contentEl.empty();
  }
}
