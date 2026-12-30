import { ItemView, type WorkspaceLeaf } from "obsidian";
import {
  type StatusActions,
  StatusPanel,
  type StatusSnapshot,
} from "./status-modal";

export const VIEW_TYPE_STATUS = "wugan-sync-status";

export interface StatusViewHost {
  snapshot: () => StatusSnapshot;
  actions: () => StatusActions;
  subscribe: (listener: () => void) => () => void;
  refreshDevices: () => void;
}

export class StatusView extends ItemView {
  private panel?: StatusPanel;
  private unsubscribe?: () => void;
  private ticker?: number;

  constructor(
    leaf: WorkspaceLeaf,
    private host: StatusViewHost
  ) {
    super(leaf);
  }

  getViewType() {
    return VIEW_TYPE_STATUS;
  }

  getDisplayText() {
    return "无感同步";
  }

  getIcon() {
    return "cloud";
  }

  async onOpen() {
    this.contentEl.empty();
    this.contentEl.addClass("wugan-status-view");
    this.host.refreshDevices();
    this.panel = new StatusPanel(
      this.app,
      this.contentEl,
      this.host.snapshot(),
      this.host.actions(),
      { compact: true }
    );
    const refresh = () => {
      this.panel?.update(this.host.snapshot());
    };
    this.unsubscribe = this.host.subscribe(refresh);
    this.ticker = window.setInterval(refresh, 30_000);
  }

  async onClose() {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    if (this.ticker !== undefined) {
      window.clearInterval(this.ticker);
      this.ticker = undefined;
    }
    this.panel?.destroy();
    this.panel = undefined;
    this.contentEl.empty();
  }
}
