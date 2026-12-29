import { type App, Modal, Setting } from "obsidian";

export class ConfirmModal extends Modal {
  constructor(
    app: App,
    private title: string,
    private body: string,
    private confirmText: string,
    private onConfirm: () => void
  ) {
    super(app);
  }
  onOpen() {
    this.setTitle(this.title);
    this.contentEl.createEl("p", { text: this.body });
    new Setting(this.contentEl)
      .addButton((b) =>
        b.setButtonText("取消").onClick(() => {
          this.close();
        })
      )
      .addButton((b) =>
        b
          .setButtonText(this.confirmText)
          .setWarning()
          .onClick(() => {
            this.close();
            this.onConfirm();
          })
      );
  }
  onClose() {
    this.contentEl.empty();
  }
}
