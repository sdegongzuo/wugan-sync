import { Plugin, TFile, TFolder } from "obsidian";
import { type SecretStore, StateStore } from "./local/state-store";
import { Controller } from "./ui/controller";
import { SettingsTab } from "./ui/settings";
import { StatusView, VIEW_TYPE_STATUS } from "./ui/status-view";

function secretStorage(app: unknown): SecretStore | undefined {
  const candidate: unknown =
    typeof app === "object" && app !== null
      ? Reflect.get(app, "secretStorage")
      : undefined;
  if (
    typeof candidate === "object" &&
    candidate !== null &&
    typeof Reflect.get(candidate, "getSecret") === "function" &&
    typeof Reflect.get(candidate, "setSecret") === "function"
  )
    return candidate as SecretStore;
  return undefined;
}

export default class WuganSyncPlugin extends Plugin {
  async onload() {
    const appId: unknown = Reflect.get(this.app, "appId") as unknown;
    if (typeof appId !== "string" || !appId.trim())
      throw new Error("无法识别当前 Vault");
    const state = await StateStore.open(
      appId,
      undefined,
      secretStorage(this.app)
    );
    const controller = new Controller(this, appId, state);
    this.register(() => {
      void controller.dispose();
    });
    this.registerView(
      VIEW_TYPE_STATUS,
      (leaf) => new StatusView(leaf, controller.statusViewHost())
    );
    await controller.init();
    this.registerEvent(
      this.app.workspace.on("file-menu", (menu, file) => {
        if (file instanceof TFolder) {
          const folder = file.path;
          if (!folder || folder === "/") return;
          const pinned = controller.isFolderPinned(folder);
          menu.addItem((item) =>
            item
              .setTitle(pinned ? "取消此目录离线保留" : "离线保留此目录")
              .setIcon(pinned ? "pin-off" : "pin")
              .onClick(() => {
                void controller.togglePinFolder(folder, !pinned);
              })
          );
          menu.addItem((item) =>
            item
              .setTitle("释放此目录本地空间（保留云端）")
              .setIcon("hard-drive-download")
              .onClick(() => {
                void controller.evictFolder(folder);
              })
          );
          return;
        }
        if (!(file instanceof TFile)) return;
        const path = file.path;
        const pinned = controller.isFilePinned(path);
        menu.addItem((item) =>
          item
            .setTitle("查看云端历史")
            .setIcon("history")
            .onClick(() => controller.fileHistory(path))
        );
        if (path.toLowerCase().endsWith(".md")) {
          menu.addItem((item) =>
            item
              .setTitle("查看行级设备归属")
              .setIcon("users")
              .onClick(() => {
                void controller.openFileBlameModal(path);
              })
          );
        }
        menu.addItem((item) =>
          item
            .setTitle("优先同步此文件")
            .setIcon("cloud-upload")
            .onClick(() => controller.prioritize(path))
        );
        menu.addItem((item) =>
          item
            .setTitle(pinned ? "取消离线保留" : "离线保留此文件")
            .setIcon(pinned ? "pin-off" : "pin")
            .onClick(() => {
              void controller.togglePinFile(path, !pinned);
            })
        );
        menu.addItem((item) =>
          item
            .setTitle("释放本地空间（保留云端）")
            .setIcon("hard-drive-download")
            .onClick(() => {
              void controller.evictFile(path);
            })
        );
        menu.addItem((item) =>
          item
            .setTitle("用云端最新覆盖")
            .setIcon("cloud-download")
            .onClick(() => controller.confirmOverwriteFromRemote(path))
        );
        menu.addItem((item) =>
          item
            .setTitle("加入同步忽略")
            .setIcon("cloud-off")
            .onClick(() => controller.changeFileRule(path, false))
        );
      })
    );
    this.registerEvent(
      this.app.workspace.on("editor-menu", (menu) => {
        menu.addItem((item) =>
          item
            .setTitle("切换行级设备归属")
            .setIcon("users")
            .onClick(() => controller.toggleLineBlameGutter())
        );
      })
    );
    this.addSettingTab(new SettingsTab(this.app, this, controller));
    this.addRibbonIcon("cloud", "无感同步状态", () => controller.openStatus());
    this.addCommand({
      id: "sync-now",
      name: "立即同步",
      callback: () => controller.sync(),
    });
    this.addCommand({
      id: "toggle-pause-sync",
      name: "暂停 / 继续同步（支持断点续传）",
      callback: () => controller.togglePauseSync(),
    });
    this.addCommand({
      id: "open-sync-status",
      name: "查看同步状态与日志",
      callback: () => controller.openStatus(),
    });
    this.addCommand({
      id: "open-status-pane",
      name: "在侧边栏打开同步状态",
      callback: () => {
        void controller.openStatusView(true);
      },
    });
    this.addCommand({
      id: "verify-snapshots",
      name: "立即对齐并生成/校验快照",
      callback: controller.verify,
    });
    this.addCommand({
      id: "view-history",
      name: "查看当前笔记云端历史版本",
      callback: controller.history,
    });
    this.addCommand({
      id: "toggle-line-blame",
      name: "切换行级设备归属",
      callback: controller.toggleLineBlameGutter,
    });
    this.addCommand({
      id: "view-deleted",
      name: "查看云端已删除文件",
      callback: controller.openRecycle,
    });
    this.addCommand({
      id: "manage-devices",
      name: "管理同步设备",
      callback: controller.openDevices,
    });
    if (controller.desktop) {
      this.addCommand({
        id: "gc-preview",
        name: "云端存储分析与手动清理（先预览）",
        callback: controller.clean,
      });
    }
  }
}
