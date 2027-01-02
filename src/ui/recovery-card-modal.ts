import { type App, Modal, Notice, Setting } from "obsidian";
import { copyToClipboard, exportText } from "./export-actions";

export type RecoveryCardInfo = {
  title: string;
  vaultId: string;
  genesisSha256: string;
  secretKey: string;
  recoveryKey: string | null;
};

export function buildRecoveryCardText(info: RecoveryCardInfo) {
  return [
    "wugan-sync 2SKD 双秘密恢复卡（高权限解密材料，请离线保管，勿与云存储 AK/SK 放在一起）",
    "说明：日常解锁需要同步口令 + Secret Key；忘记口令时用 Recovery Key + Secret Key 重置口令。",
    "注意：2SKD 不是多因素身份认证（MFA）。改密不会轮换数据主密钥；若 Secret Key 或 Recovery Key 已泄露，可在「安全与密钥纪元」中撤销并切换新纪元，再手动清扫退役旧纪元前缀（已外拷的明文副本无法收回）。",
    `生成时间（本地）：${new Date().toISOString()}`,
    `vaultId: ${info.vaultId}`,
    `genesisSha256: ${info.genesisSha256}`,
    `SecretKey: ${info.secretKey}`,
    `RecoveryKey: ${info.recoveryKey ?? "（未启用）"}`,
  ].join("\n");
}

export class RecoveryCardModal extends Modal {
  private settled = false;
  constructor(
    app: App,
    private info: RecoveryCardInfo,
    private resolveDone: (ok: boolean) => void
  ) {
    super(app);
  }
  private finish(ok: boolean) {
    if (this.settled) return;
    this.settled = true;
    this.close();
    this.resolveDone(ok);
  }
  onOpen() {
    const { contentEl, info } = this;
    this.setTitle(info.title);
    contentEl.createEl("p", {
      text: "请先复制或下载离线保存下面的恢复卡。同步口令与 Secret Key 缺一不可；Recovery Key 用于忘记口令时重置口令。它们是高权限解密材料，请不要和云存储 AccessKey 放在同一目录或同一份云文档里。",
    });
    contentEl.createEl("p", {
      text: `仓库标识 vaultId：${info.vaultId}\n创世指纹 SHA-256：${info.genesisSha256}`,
      cls: "wugan-log-detail",
    });
    contentEl.createEl("p", {
      text: `Secret Key（日常解锁用）：${info.secretKey}`,
    });
    if (info.recoveryKey) {
      contentEl.createEl("p", {
        text: `Recovery Key（忘口令重置用，请单独妥善保管）：${info.recoveryKey}`,
      });
    }
    const text = buildRecoveryCardText(info);
    new Setting(contentEl)
      .addButton((b) =>
        b.setButtonText("复制 Secret Key").onClick(() => {
          void copyToClipboard(info.secretKey).then(
            (ok) =>
              new Notice(ok ? "已复制 Secret Key" : "复制失败，请手动抄写")
          );
        })
      )
      .addButton((b) =>
        b.setButtonText("复制完整恢复卡").onClick(() => {
          void copyToClipboard(text).then(
            (ok) => new Notice(ok ? "已复制恢复卡" : "复制失败，请改用下载")
          );
        })
      )
      .addButton((b) =>
        b.setButtonText("下载离线恢复卡").onClick(() => {
          void exportText(
            JSON.stringify(
              {
                format: "wugan-2skd-recovery-card-v1",
                vaultId: info.vaultId,
                genesisSha256: info.genesisSha256,
                secretKey: info.secretKey,
                recoveryKey: info.recoveryKey,
                exportedAtMs: Date.now(),
              },
              null,
              2
            ),
            `wugan-2skd-recovery-${info.vaultId.slice(0, 8)}.json`,
            false
          ).then(
            () => new Notice("已触发离线恢复卡下载，请确认文件已保存到安全位置")
          );
        })
      );
    const lastGroup = info.secretKey.split("-").pop()?.toLowerCase() ?? "";
    let confirmBtn: { setDisabled: (d: boolean) => unknown } | undefined;
    new Setting(contentEl)
      .setName("回填 Secret Key 最后一组字符")
      .setDesc(
        `请输入上面 Secret Key 最后一组 ${lastGroup.length} 位字符，确认你已备份`
      )
      .addText((t) => {
        t.onChange((v) => {
          const ok =
            v.trim().toLowerCase() === lastGroup && lastGroup.length > 0;
          if (confirmBtn) confirmBtn.setDisabled(!ok);
        });
      });
    new Setting(contentEl)
      .addButton((b) => {
        confirmBtn = b as unknown as { setDisabled: (d: boolean) => unknown };
        b.setButtonText("已离线备份，确认继续")
          .setCta()
          .setDisabled(true)
          .onClick(() => this.finish(true));
      })
      .addButton((b) =>
        b.setButtonText("取消").onClick(() => this.finish(false))
      );
  }
  onClose() {
    if (!this.settled) {
      this.settled = true;
      this.resolveDone(false);
    }
    this.contentEl.empty();
  }
}
