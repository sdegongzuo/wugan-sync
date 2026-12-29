import { Plugin } from "obsidian";
import { type SecretStore, StateStore } from "./local/state-store";
import { Controller } from "./ui/controller";
import { SettingsTab } from "./ui/settings";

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
    await controller.init();
    this.addSettingTab(new SettingsTab(this.app, this, controller));
    this.addRibbonIcon("cloud", "无感同步状态", () => controller.openStatus());
    this.addCommand({
      id: "sync-now",
      name: "立即同步",
      callback: () => controller.sync(),
    });
    this.addCommand({
      id: "open-sync-status",
      name: "查看同步状态与日志",
      callback: () => controller.openStatus(),
    });
    this.addCommand({
      id: "verify-snapshots",
      name: "全量校验快照",
      callback: controller.verify,
    });
    this.addCommand({
      id: "view-history",
      name: "查看当前笔记云端历史版本",
      callback: controller.history,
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
        name: "手动清理 Dry-run",
        callback: controller.clean,
      });
      this.addCommand({
        id: "gc-execute",
        name: "手动清理执行（删除远端过期对象）",
        callback: controller.cleanExecute,
      });
    }
  }
}
