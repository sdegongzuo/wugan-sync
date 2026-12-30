import { type App, Modal, Notice, Setting } from "obsidian";
import {
  type DeviceInfo,
  formatDeviceLabel,
  platformLabel,
} from "../sync/devices";
import { formatRelative } from "./messages";
import { message } from "./settings";

export type DeviceActions = {
  selfId: string;
  list: () => Promise<DeviceInfo[]>;
  renameSelf: (name: string) => Promise<void>;
  retire: (deviceId: string) => Promise<void>;
};

export class DeviceModal extends Modal {
  private devices: DeviceInfo[];
  private listEl?: HTMLElement;
  private selfDescEl?: HTMLElement;
  private nameInput?: HTMLInputElement;
  constructor(
    app: App,
    devices: DeviceInfo[],
    private actions: DeviceActions
  ) {
    super(app);
    this.devices = devices;
  }
  onOpen() {
    this.setTitle("同步设备管理");
    const root = this.contentEl;
    root.createEl("p", {
      text: "设备名称与平台来自各端加密设备档案。将遗失或淘汰的设备标记后，该设备下次同步会自动轮换身份并回收旧头，不会复活旧设备。",
    });
    const selfRow = new Setting(root)
      .setName("本机昵称")
      .setDesc(this.selfDescription());
    this.selfDescEl = selfRow.descEl;
    selfRow.addText((t) => {
      this.nameInput = t.inputEl;
      t.inputEl.maxLength = 64;
      t.inputEl.placeholder = "例如 我的 MacBook";
      t.setValue(this.selfInfo()?.name ?? "");
    });
    selfRow.addButton((b) =>
      b
        .setButtonText("保存昵称")
        .setCta()
        .onClick(async () => {
          const name = this.nameInput?.value.trim() ?? "";
          b.setDisabled(true);
          try {
            await this.actions.renameSelf(name);
            await this.reload();
            new Notice("本机昵称已更新");
          } catch (err) {
            new Notice(message(err));
          } finally {
            b.setDisabled(false);
          }
        })
    );
    this.listEl = root.createDiv({ cls: "wugan-device-list" });
    this.renderList();
  }
  private selfInfo() {
    return this.devices.find((item) => item.deviceId === this.actions.selfId);
  }
  private selfDescription() {
    const self = this.selfInfo();
    const platform = platformLabel(self?.platform) || "未知平台";
    return `#${this.actions.selfId.slice(0, 8)} · ${platform}`;
  }
  private async reload() {
    const devices = await this.actions.list();
    this.devices = devices;
    if (this.selfDescEl) this.selfDescEl.textContent = this.selfDescription();
    this.renderList();
  }
  private renderList() {
    const list = this.listEl;
    if (!list) return;
    list.empty();
    for (const device of this.devices) {
      const self = device.deviceId === this.actions.selfId;
      const label = formatDeviceLabel(
        device,
        device.deviceId,
        this.actions.selfId
      );
      const status =
        device.status === "retired"
          ? `已标记遗失/淘汰${device.retiredAtMs ? `（${formatRelative(device.retiredAtMs)}）` : ""}`
          : "正常";
      const desc = [
        platformLabel(device.platform) || "未知平台",
        device.lastActiveAtMs
          ? `最后发布 ${formatRelative(device.lastActiveAtMs)}`
          : "尚无发布记录",
        device.lastSeenAtMs
          ? `最后登记在线 ${formatRelative(device.lastSeenAtMs)}`
          : "尚无在线登记",
        status,
      ].join(" · ");
      const row = new Setting(list).setName(label).setDesc(desc);
      if (self || device.status === "retired") continue;
      let armed = false;
      let timer: number | undefined;
      row.addButton((b) => {
        b.setButtonText("标记遗失/淘汰")
          .setWarning()
          .onClick(async () => {
            if (!armed) {
              armed = true;
              b.setButtonText("再次点击确认淘汰");
              timer = window.setTimeout(() => {
                armed = false;
                b.setButtonText("标记遗失/淘汰");
              }, 4000);
              return;
            }
            window.clearTimeout(timer);
            b.setDisabled(true);
            try {
              await this.actions.retire(device.deviceId);
              await this.reload();
              new Notice(`已将 ${label} 标记为遗失/淘汰`);
            } catch (err) {
              new Notice(message(err));
              armed = false;
              b.setDisabled(false);
              b.setButtonText("标记遗失/淘汰");
            }
          });
      });
    }
  }
  onClose() {
    this.contentEl.empty();
  }
}
