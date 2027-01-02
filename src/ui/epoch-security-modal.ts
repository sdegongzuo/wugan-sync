import { type App, Modal, Notice, Platform, Setting } from "obsidian";
import { parse } from "valibot";
import {
  type EpochRecoveryCard,
  EpochRecoveryCard as EpochRecoveryCardSchema,
} from "../core/schema-v2";
import type { StateStore } from "../local/state-store";
import type { RemoteStore } from "../remote/store";
import {
  confirmAndBootstrapAdmission,
  isAdmissionActive,
  readAdmission,
} from "../sync/admission-io";
import type { SyncEngine } from "../sync/engine";
import {
  EpochJoinInProgressError,
  joinEpoch,
  listArchivedJoins,
  readEpochJoinTx,
  resumeEpochJoin,
} from "../sync/engine-join";
import {
  abandonEpochCutover,
  buildEpochCutoverRoot,
  CAPACITY_C7_PRESERVE_META_KEY,
  confirmEpochCutoverFinalCard,
  type EpochCutoverDraft,
  enterEpochCutoverCommitting,
  freezeEpochCutover,
  isCapacityPreserveRecord,
  loadEpochCutoverDraft,
  peekEpochCutoverIndex,
  prepareEpochCutover,
  recoverCommittingEpoch,
  sendEpochCutoverActivation,
} from "../sync/epoch-cutover";
import {
  authorizeEpochSweep,
  EpochSweepResidualError,
  type EpochSweepTx,
  effectiveSweepStatus,
  getEpochSweepTx,
  prepareEpochSweepPlan,
  runEpochSweep,
} from "../sync/epoch-sweep";
import type { VaultSession } from "../sync/vault";
import { readEffectiveV2, v2EffectiveEpoch } from "../sync/vault-v2";
import { copyToClipboard, exportText } from "./export-actions";
import { epochSweepStatusText, message } from "./messages";

export type RunExclusiveTask = <T>(
  fn: (signal: AbortSignal) => Promise<T>
) => Promise<T>;

export class EpochCardDisplayModal extends Modal {
  constructor(
    app: App,
    private cardJson: string,
    private title: string
  ) {
    super(app);
  }
  onOpen() {
    this.setTitle(this.title);
    this.contentEl.createEl("p", {
      text: "请复制或下载并离线妥善保管此恢复卡。它包含新纪元的 Secret Key 与认证根指纹，配合对应口令即可在新设备解锁；切勿与桶 AK/SK 或同步口令放在同一位置。",
    });
    const card = parse(
      EpochRecoveryCardSchema,
      JSON.parse(this.cardJson)
    ) as EpochRecoveryCard;
    this.contentEl.createEl("p", {
      text: `目标纪元：第 ${card.epoch} 纪元（epochId: ${card.epochId}）\n认证根指纹（前 16 位）：${card.rootRecordSha256.slice(0, 16)}`,
    });
    this.contentEl.createEl("pre", {
      text: this.cardJson,
      cls: "wugan-log-detail",
      attr: {
        style:
          "white-space: pre-wrap; word-break: break-all; user-select: text;",
      },
    });
    new Setting(this.contentEl)
      .addButton((b) =>
        b.setButtonText("复制恢复卡 JSON").onClick(() => {
          void copyToClipboard(this.cardJson).then(
            (ok) => new Notice(ok ? "已复制恢复卡" : "复制失败，请下载")
          );
        })
      )
      .addButton((b) =>
        b
          .setButtonText("下载恢复卡文件")
          .setCta()
          .onClick(() => {
            void exportText(
              this.cardJson,
              `wugan-epoch-card-${card.epochId.slice(0, 12)}.json`,
              false
            ).then(() => new Notice("已触发下载，请确认文件已保存到安全位置"));
          })
      );
  }
  onClose() {
    this.contentEl.empty();
  }
}

export type EpochCardImportMode = "unlock" | "join" | "recover-committing";

export class EpochCardImportModal extends Modal {
  private cardText = "";
  private mode: EpochCardImportMode = "unlock";
  private busy = false;
  constructor(
    app: App,
    private onSubmit: (
      cardJson: string,
      mode: EpochCardImportMode
    ) => Promise<void>
  ) {
    super(app);
  }
  onOpen() {
    this.render();
  }
  private render() {
    const { contentEl } = this;
    contentEl.empty();
    this.setTitle("导入密钥纪元恢复卡");
    contentEl.createEl("p", {
      text: "粘贴恢复卡 JSON 或选择 .json 文件。新设备选「解锁此纪元」；本机保留旧数据需并入已激活新纪元时选「本机数据对账并入（join）」；撤销卡在 COMMITTING 未完成激活时选「异机续传撤销」。",
    });
    const ta = contentEl.createEl("textarea", {
      attr: {
        rows: "7",
        style: "width: 100%; font-family: monospace; margin-bottom: 8px;",
        placeholder: '{ "v": 1, "epoch": 2, ... }',
      },
    });
    ta.value = this.cardText;
    ta.addEventListener("input", () => {
      this.cardText = ta.value;
    });
    new Setting(contentEl).addButton((b) =>
      b.setButtonText("选择恢复卡 .json 文件").onClick(() => {
        const input = document.createElement("input");
        input.type = "file";
        input.accept = ".json,application/json";
        input.addEventListener("change", () => {
          const f = input.files?.[0];
          if (!f) return;
          void f.text().then((txt) => {
            this.cardText = txt;
            this.render();
          });
        });
        input.click();
      })
    );
    new Setting(contentEl).setName("导入方式").addDropdown((d) => {
      d.addOption("unlock", "解锁此纪元（新设备或已具备最新卡的设备）");
      d.addOption("join", "本机数据对账并入新纪元（join）");
      d.addOption(
        "recover-committing",
        "异机续传未完成的撤销激活（COMMITTING）"
      );
      d.setValue(this.mode);
      d.onChange((v) => {
        this.mode = v as EpochCardImportMode;
        this.render();
      });
    });
    new Setting(contentEl).addButton((b) => {
      b.setButtonText(this.busy ? "处理中…" : "下一步")
        .setCta()
        .setDisabled(this.busy)
        .onClick(() => {
          if (this.busy) return;
          try {
            parse(EpochRecoveryCardSchema, JSON.parse(this.cardText));
          } catch {
            new Notice("恢复卡 JSON 格式无效");
            return;
          }
          this.busy = true;
          this.close();
          void this.onSubmit(this.cardText.trim(), this.mode).catch((err) => {
            new Notice(message(err), 10000);
          });
        });
    });
  }
  onClose() {
    this.contentEl.empty();
  }
}

export class EpochCutoverWizardModal extends Modal {
  private stage:
    | "loading"
    | "init"
    | "unlock-existing"
    | "draft"
    | "final-card"
    | "c8"
    | "committing"
    | "done" = "loading";
  private draft: EpochCutoverDraft | null = null;
  private newPw = "";
  private confirmPw = "";
  private skEInput = "";
  private pwUnlock = "";
  private cardJson = "";
  private fingerprint = "";
  private fpInput = "";
  private stage1Saved = false;
  private finalSaved = false;
  private c8Checked = false;
  private c8BootstrapChecked = false;
  softLimitPreserveChecked = false;
  private bootstrapActive: boolean | null = null;
  private busy = false;
  private statusLine = "";

  constructor(
    app: App,
    private deps: {
      remote: RemoteStore;
      state: StateStore;
      getSession: () => VaultSession | null;
      runTask: RunExclusiveTask;
      verifyLocalClean?: (
        signal?: AbortSignal,
        preserveSoftLimit?: boolean
      ) => Promise<boolean>;
      onActivated: (session: VaultSession) => Promise<void>;
    }
  ) {
    super(app);
  }

  onOpen() {
    void this.init();
  }
  onClose() {
    this.contentEl.empty();
    this.onDidClose?.();
  }
  onDidClose?: () => void;

  private async init() {
    const { state } = this.deps;
    const idx = await peekEpochCutoverIndex(state);
    if (idx && idx.phase !== "aborted") {
      if (idx.phase === "committing" || idx.phase === "activation-sent")
        this.stage = "committing";
      else this.stage = "unlock-existing";
      this.render();
      return;
    }
    const session = this.deps.getSession();
    const adm = session
      ? await readAdmission({ remote: this.deps.remote, state, session }).catch(
          () => null
        )
      : null;
    if (session)
      this.bootstrapActive = await isAdmissionActive({
        remote: this.deps.remote,
        state,
        session,
      }).catch(() => false);
    if (adm && adm.state.status === "COMMITTING") this.stage = "committing";
    else this.stage = "init";
    this.render();
  }

  private async isSoftLimitPreserveActive(): Promise<boolean> {
    if (this.softLimitPreserveChecked) return true;
    return isCapacityPreserveRecord(
      await this.deps.state.getMeta<unknown>(CAPACITY_C7_PRESERVE_META_KEY)
    );
  }

  private requireSourceSession(): VaultSession {
    const s = this.deps.getSession();
    if (!s) throw new Error("当前会话已锁定，请先重新解锁后再操作");
    return s;
  }

  private async run(label: string, fn: (signal: AbortSignal) => Promise<void>) {
    if (this.busy) return;
    this.busy = true;
    this.statusLine = label;
    this.render();
    try {
      await this.deps.runTask((sig) => fn(sig));
    } catch (err) {
      new Notice(message(err), 10000);
      this.statusLine = `未完成：${message(err)}`;
    } finally {
      this.busy = false;
      if (this.contentEl.isConnected) this.render();
    }
  }

  private reloadDraft(pw: string, skE: string) {
    return loadEpochCutoverDraft({
      state: this.deps.state,
      password: pw,
      secretKeyEncoded: skE,
    });
  }

  private render() {
    const { contentEl } = this;
    contentEl.empty();
    this.setTitle("密钥纪元安全撤销（轮换数据主密钥）");
    contentEl.createEl("p", {
      text: "密钥撤销（切到新纪元）会更换数据主密钥与 Secret Key。只有旧口令泄露而 Secret Key 未泄露时普通改密足够；Secret Key 泄露必须做密钥纪元撤销。全程草稿加密保存在本机，锁定不会删除草稿，可随时恢复。",
    });
    if (this.statusLine)
      contentEl.createEl("p", {
        text: this.statusLine,
        cls: "wugan-log-detail",
      });
    if (this.stage === "loading") {
      contentEl.createEl("p", { text: "正在读取切钥状态…" });
      return;
    }
    if (this.stage === "init") return this.renderInit();
    if (this.stage === "unlock-existing") return this.renderUnlockExisting();
    if (this.stage === "draft") return this.renderDraftStage();
    if (this.stage === "final-card") return this.renderFinalCardStage();
    if (this.stage === "c8") return this.renderC8Stage();
    if (this.stage === "committing") return this.renderCommittingStage();
    contentEl.createEl("p", {
      text: "新纪元已激活！若本机还保留旧数据未并入，请继续执行「纪元加入对账」。",
      cls: "mod-success",
    });
  }

  private renderInit() {
    const { contentEl } = this;
    if (this.bootstrapActive === false) {
      contentEl.createEl("p", {
        text: "当前仓库尚未启用准入协议（admission）。首次切钥前需要先完成一次性准入迁移，这要求所有其他客户端已升级到 0.4.0 或已停用（C8）。",
      });
      new Setting(contentEl)
        .setName("C8：确认其他客户端已升级至 0.4.0 或已停用，启用准入协议")
        .addToggle((tg) => {
          tg.setValue(this.c8BootstrapChecked);
          tg.onChange((v) => {
            this.c8BootstrapChecked = v;
          });
        });
    }
    new Setting(contentEl).setName("新同步口令").addText((t) => {
      t.inputEl.type = "password";
      t.onChange((v) => {
        this.newPw = v;
      });
    });
    new Setting(contentEl).setName("确认新口令").addText((t) => {
      t.inputEl.type = "password";
      t.onChange((v) => {
        this.confirmPw = v;
      });
    });
    new Setting(contentEl)
      .setName("容量接近软限保全切钥（普通同步因软限被拒时使用）")
      .setDesc(
        "仅当 admission 接近软限且普通 push 被容量预留拒绝时生效：先把本地未同步修改的路径与原始基线/本地字节持久化到本机保全记录（不推送旧纪元），切钥后通过 join 三方重放或冲突保全恢复。普通洁净检查不放宽。"
      )
      .addToggle((tg) => {
        tg.setValue(this.softLimitPreserveChecked);
        tg.onChange((v) => {
          this.softLimitPreserveChecked = v;
        });
      });
    new Setting(contentEl)
      .setName("我已理解撤销范围并确认离线备份")
      .setDesc(
        "撤销后旧口令与旧 Secret Key 将无法解锁新纪元数据；历史已退役纪元需手动清扫后才无法再用旧密钥读取（本流程绝不自动后台清扫）。"
      )
      .addToggle((tg) =>
        tg.onChange((v) => {
          this.stage1Saved = v;
        })
      );
    new Setting(contentEl).addButton((b) =>
      b
        .setButtonText(this.busy ? "生成中…" : "生成新纪元密钥草稿")
        .setCta()
        .setDisabled(this.busy)
        .onClick(() => {
          void this.run("正在生成并持久化加密草稿…", async (sig) => {
            if (!this.newPw || this.newPw.length < 8)
              throw new Error("新口令至少 8 位字符");
            if (this.newPw !== this.confirmPw)
              throw new Error("两次输入的新口令不一致");
            if (!this.stage1Saved)
              throw new Error("请先勾选确认离线备份与撤销范围");
            const session = this.requireSourceSession();
            if (
              !(await isAdmissionActive({
                remote: this.deps.remote,
                state: this.deps.state,
                session,
              }))
            ) {
              if (!this.c8BootstrapChecked)
                throw new Error(
                  "首次启用准入协议需先勾选确认 C8（其他客户端已升级或停用）"
                );
              await confirmAndBootstrapAdmission(
                { remote: this.deps.remote, state: this.deps.state, session },
                { signal: sig }
              );
              this.bootstrapActive = true;
            }
            const preserveCap = await this.isSoftLimitPreserveActive();
            const verifyClean = this.deps.verifyLocalClean;
            const prep = await prepareEpochCutover({
              remote: this.deps.remote,
              state: this.deps.state,
              session,
              newPassword: this.newPw,
              stage1SecretsConfirmed: true,
              ...(verifyClean
                ? {
                    verifyLocalClean: (s?: AbortSignal) =>
                      verifyClean(s, preserveCap),
                  }
                : {}),
              allowCapacitySoftLimitLocalEdits: preserveCap,
              signal: sig,
            });
            const loaded = await this.reloadDraft(
              this.newPw,
              prep.secretKeyEncoded
            );
            if (!loaded) throw new Error("草稿加密盒未能回读验证");
            this.draft = loaded.draft;
            this.skEInput = prep.secretKeyEncoded;
            this.pwUnlock = this.newPw;
            this.stage = "draft";
          });
        })
    );
  }

  private renderUnlockExisting() {
    const { contentEl } = this;
    contentEl.createEl("p", {
      text: "检测到本机存在未完成的切钥草稿。输入切钥时设置的新口令与该草稿的新 Secret Key（SK_E）继续。",
    });
    new Setting(contentEl).setName("新口令").addText((t) => {
      t.inputEl.type = "password";
      t.onChange((v) => {
        this.pwUnlock = v;
      });
    });
    new Setting(contentEl)
      .setName("阶段一新 Secret Key（SK_E）")
      .addText((t) => {
        t.onChange((v) => {
          this.skEInput = v.trim();
        });
      });
    new Setting(contentEl)
      .addButton((b) =>
        b
          .setButtonText("解锁并继续草稿")
          .setCta()
          .setDisabled(this.busy)
          .onClick(() => {
            void this.run("正在解锁切钥草稿…", async () => {
              const loaded = await this.reloadDraft(
                this.pwUnlock,
                this.skEInput
              );
              if (!loaded)
                throw new Error("未找到草稿或口令 / Secret Key 不正确");
              this.draft = loaded.draft;
              this.newPw = this.pwUnlock;
              if (
                this.draft.phase === "committing" ||
                this.draft.phase === "activation-sent"
              )
                this.stage = "committing";
              else if (
                this.draft.phase === "root-built" ||
                this.draft.phase === "final-card-ready"
              )
                this.stage = this.draft.finalCardConfirmed
                  ? "c8"
                  : "final-card";
              else {
                this.stage = "draft";
                if (this.draft.phase === "frozen")
                  this.statusLine =
                    "草稿已冻结但根构建未完成，点击下方按钮继续构建新根。";
              }
            });
          })
      )
      .addButton((b) =>
        b
          .setButtonText("放弃本次切钥")
          .setWarning()
          .setDisabled(this.busy)
          .onClick(() => {
            void this.run("正在放弃未完成的切钥草稿…", async (sig) => {
              const session = this.requireSourceSession();
              await abandonEpochCutover({
                remote: this.deps.remote,
                state: this.deps.state,
                sourceSession: session,
                password: this.pwUnlock,
                secretKeyEncoded: this.skEInput,
                reason: "用户在设置页显式放弃未完成切钥",
                signal: sig,
              });
              this.stage = "done";
              this.statusLine =
                "已放弃本次切钥草稿（仅未进入不可逆 COMMITTING 时可放弃）。";
            });
          })
      );
  }

  private renderDraftStage() {
    const { contentEl } = this;
    const draft = this.draft;
    if (!draft) {
      this.stage = "init";
      this.render();
      return;
    }
    contentEl.createEl("p", {
      text: `目标纪元：第 ${draft.targetEpoch} 纪元（${draft.targetEpochId}），草稿阶段：${draft.phase}`,
    });
    contentEl.createEl("p", {
      text: `阶段一新 Secret Key：${draft.secretKeyEncoded}`,
    });
    contentEl.createEl("p", {
      text: `新 Recovery Key：${draft.recoveryKeyEncoded}`,
    });
    new Setting(contentEl)
      .addButton((b) =>
        b.setButtonText("复制 SK_E").onClick(() => {
          void copyToClipboard(draft.secretKeyEncoded).then(
            () => new Notice("已复制")
          );
        })
      )
      .addButton((b) =>
        b.setButtonText("下载草稿秘密备份").onClick(() => {
          void exportText(
            JSON.stringify(
              {
                epoch: draft.targetEpoch,
                epochId: draft.targetEpochId,
                secretKeyEncoded: draft.secretKeyEncoded,
                recoveryKeyEncoded: draft.recoveryKeyEncoded,
              },
              null,
              2
            ),
            `wugan-cutover-stage1-${draft.targetEpochId.slice(0, 8)}.json`,
            false
          ).then(() => new Notice("已触发下载"));
        })
      );
    new Setting(contentEl)
      .setName("已离线保存上述 SK_E 与 Recovery Key")
      .addToggle((tg) => {
        tg.setValue(this.stage1Saved);
        tg.onChange((v) => {
          this.stage1Saved = v;
        });
      });
    new Setting(contentEl).addButton((b) =>
      b
        .setButtonText(this.busy ? "冻结/构建中…" : "冻结旧纪元并构建认证新根")
        .setCta()
        .setDisabled(this.busy)
        .onClick(() => {
          void this.run(
            "正在冻结并构建认证根（请勿关闭窗口）…",
            async (sig) => {
              if (!this.stage1Saved)
                throw new Error("请先确认已离线保存阶段一密钥");
              const session = this.requireSourceSession();
              if (draft.phase !== "frozen") {
                const preserveCap = await this.isSoftLimitPreserveActive();
                const verifyClean = this.deps.verifyLocalClean;
                await freezeEpochCutover({
                  remote: this.deps.remote,
                  state: this.deps.state,
                  sourceSession: session,
                  password: this.newPw,
                  secretKeyEncoded: draft.secretKeyEncoded,
                  ...(verifyClean
                    ? {
                        verifyLocalClean: (s?: AbortSignal) =>
                          verifyClean(s, preserveCap),
                      }
                    : {}),
                  allowCapacitySoftLimitLocalEdits: preserveCap,
                  signal: sig,
                });
              }
              await buildEpochCutoverRoot({
                remote: this.deps.remote,
                state: this.deps.state,
                sourceSession: session,
                password: this.newPw,
                secretKeyEncoded: draft.secretKeyEncoded,
                signal: sig,
              });
              const loaded = await this.reloadDraft(
                this.newPw,
                draft.secretKeyEncoded
              );
              if (!loaded?.draft.finalCard)
                throw new Error("根构建后未找到最终恢复卡");
              this.draft = loaded.draft;
              this.cardJson = JSON.stringify(this.draft.finalCard, null, 2);
              this.fingerprint = (this.draft.rootRecordSha256 ?? "").slice(
                0,
                16
              );
              this.stage = "final-card";
            }
          );
        })
    );
  }

  private renderFinalCardStage() {
    const { contentEl } = this;
    const draft = this.draft;
    if (!draft?.finalCard || !draft.rootRecordSha256) {
      contentEl.createEl("p", {
        text: "草稿缺少最终恢复卡信息，请返回重新构建根。",
      });
      new Setting(contentEl).addButton((b) =>
        b.setButtonText("返回草稿").onClick(() => {
          this.stage = "draft";
          this.render();
        })
      );
      return;
    }
    contentEl.createEl("p", {
      text: "【第 2 步：最终恢复卡人工核对】请务必在继续前离线备份最终恢复卡，并人工核对下方 16 位认证根指纹。",
    });
    contentEl.createEl("p", {
      text: `16 位认证根指纹：${this.fingerprint}`,
      cls: "wugan-log-detail",
    });
    contentEl.createEl("pre", {
      text: this.cardJson,
      attr: {
        style:
          "white-space: pre-wrap; word-break: break-all; user-select: text; max-height: 180px; overflow: auto;",
      },
    });
    new Setting(contentEl)
      .addButton((b) =>
        b.setButtonText("复制最终恢复卡").onClick(() => {
          void copyToClipboard(this.cardJson).then(() => new Notice("已复制"));
        })
      )
      .addButton((b) =>
        b.setButtonText("下载最终恢复卡 JSON").onClick(() => {
          void exportText(
            this.cardJson,
            `wugan-epoch-card-${draft.targetEpochId.slice(0, 12)}.json`,
            false
          ).then(() => new Notice("已触发下载"));
        })
      );
    new Setting(contentEl)
      .setName("回填 16 位指纹核对")
      .setDesc("请手动输入上方 16 位十六进制指纹")
      .addText((t) => {
        t.inputEl.classList.add("wugan-monospace-input");
        t.onChange((v) => {
          this.fpInput = v.trim().toLowerCase();
        });
      });
    new Setting(contentEl).setName("我已离线备份最终恢复卡").addToggle((tg) => {
      tg.setValue(this.finalSaved);
      tg.onChange((v) => {
        this.finalSaved = v;
      });
    });
    new Setting(contentEl).addButton((b) =>
      b
        .setButtonText("确认最终恢复卡，进入撤销提交确认")
        .setCta()
        .setDisabled(this.busy)
        .onClick(() => {
          void this.run("正在确认最终恢复卡…", async () => {
            if (
              this.fpInput !== this.fingerprint ||
              this.fingerprint.length !== 16
            )
              throw new Error("16 位指纹输入不匹配，请逐位核对");
            if (!this.finalSaved)
              throw new Error("请先确认已离线备份最终恢复卡");
            await confirmEpochCutoverFinalCard({
              state: this.deps.state,
              password: this.newPw,
              secretKeyEncoded: draft.secretKeyEncoded,
              confirmedByUser: true,
            });
            this.stage = "c8";
          });
        })
    );
  }

  private renderC8Stage() {
    const { contentEl } = this;
    contentEl.createEl("h4", {
      text: "第 3 步：不可逆提交前 C8 / C1–C7 最终确认",
    });
    const items = [
      "C8（其他客户端升级前提）：你确认所有仍在使用该仓库的其他设备已升级并运行本版本（0.4.0），或已停用旧客户端。0.3.x 等旧客户端不识别 admission 协议，其后续写入不会被新纪元读取。残余边界：本插件无法阻止外部旧二进制直接发请求到桶。",
      "进入 COMMITTING 后不可通过 open 放弃；本机旧密码与旧 Secret Key 将逐步失去对新数据的解密能力。",
      "撤销只承诺阻止旧密钥解密新纪元数据；未激活候选前缀不会自动删除（也不提供删除按钮）。",
      "被撤销者事先外拷的副本、桶 AK/SK 泄露者及其重传内容不在承诺内；建议撤销完成后在对象存储控制台轮换桶 AK/SK。",
      "本机激活完成后还需执行一次「纪元加入对账（join）」把本机未并入的本地变更按三方规则并入新纪元。",
    ];
    for (const text of items) contentEl.createEl("li", { text });
    new Setting(contentEl)
      .setName("我已确认上述 C8 前置条件与不可逆后果")
      .addToggle((tg) => {
        tg.setValue(this.c8Checked);
        tg.onChange((v) => {
          this.c8Checked = v;
        });
      });
    new Setting(contentEl).addButton((b) =>
      b
        .setButtonText(
          this.busy ? "提交撤销中…" : "提交撤销并发送激活（不可逆）"
        )
        .setWarning()
        .setDisabled(this.busy)
        .onClick(() => {
          void this.run("正在提交 COMMITTING 并发送激活…", async (sig) => {
            if (!this.c8Checked) throw new Error("请先勾选确认 C8 前置条件");
            const draft = this.draft;
            if (!draft) throw new Error("缺少草稿");
            const session = this.requireSourceSession();
            await enterEpochCutoverCommitting({
              remote: this.deps.remote,
              state: this.deps.state,
              sourceSession: session,
              password: this.newPw,
              secretKeyEncoded: draft.secretKeyEncoded,
              confirmFinalCardBackedUp: true,
              signal: sig,
            });
            const out = await sendEpochCutoverActivation({
              remote: this.deps.remote,
              state: this.deps.state,
              sourceSession: session,
              password: this.newPw,
              secretKeyEncoded: draft.secretKeyEncoded,
              signal: sig,
            });
            this.stage = "done";
            await this.deps.onActivated(out.session);
            new Notice("密钥纪元撤销已激活！");
          });
        })
    );
  }

  private renderCommittingStage() {
    const { contentEl } = this;
    contentEl.createEl("p", {
      text: "检测到撤销已进入 COMMITTING（不可逆）阶段。若本机草稿盒在手可直接续传；若为本机丢失草稿的异机续传，请使用「导入密钥纪元恢复卡 → 异机续传未完成的撤销激活」。",
      cls: "wugan-log-detail",
    });
    new Setting(contentEl).setName("新口令").addText((t) => {
      t.inputEl.type = "password";
      t.onChange((v) => {
        this.pwUnlock = v;
      });
    });
    new Setting(contentEl)
      .setName("SK_E（本机有草稿盒时填写）")
      .addText((t) => {
        t.onChange((v) => {
          this.skEInput = v.trim();
        });
      });
    new Setting(contentEl).addButton((b) =>
      b
        .setButtonText("续传完成撤销激活")
        .setCta()
        .setDisabled(this.busy)
        .onClick(() => {
          void this.run("正在续传撤销激活…", async (sig) => {
            let cardJson: string | undefined;
            if (this.skEInput) {
              const loaded = await this.reloadDraft(
                this.pwUnlock,
                this.skEInput
              );
              if (loaded?.draft.finalCard)
                cardJson = JSON.stringify(loaded.draft.finalCard);
            }
            if (!cardJson)
              throw new Error(
                "本机草稿不可用，请通过「导入密钥纪元恢复卡 → 异机续传」提供恢复卡继续"
              );
            const out = await recoverCommittingEpoch({
              remote: this.deps.remote,
              state: this.deps.state,
              password: this.pwUnlock,
              cardJson,
              ...(this.deps.getSession()
                ? { oldSession: this.deps.getSession() as VaultSession }
                : {}),
              signal: sig,
            });
            if (!out.activated) throw new Error("撤销尚未完成激活，请稍后重试");
            this.stage = "done";
            await this.deps.onActivated(out.session);
          });
        })
    );
  }
}

export class EpochArchiveModal extends Modal {
  constructor(
    app: App,
    private state: StateStore
  ) {
    super(app);
  }

  onOpen() {
    this.setTitle("导出旧对账归档");
    const el = this.contentEl;
    el.createEl("p", {
      text: "请保留对应纪元的旧密码和 Secret Key，直到确认独有保全材料已恢复。导出文件含明文笔记和附件（Base64），请安全保存。",
    });
    const status = el.createEl("p");
    void listArchivedJoins(this.state)
      .then((archives) => {
        if (!archives.length) {
          status.textContent = "本机没有旧对账归档";
          return;
        }
        let archivedTxId = archives[0].txId;
        let password = "";
        let secretKeyEncoded = "";
        new Setting(el).setName("旧对账事务").addDropdown((drop) => {
          for (const item of archives)
            drop.addOption(
              item.txId,
              `${item.epochId ?? "旧纪元"} · ${item.txId} · ${new Date(item.supersededAtMs).toLocaleString()}`
            );
          drop.setValue(archivedTxId).onChange((value) => {
            archivedTxId = value;
          });
        });
        new Setting(el).setName("旧密码").addText((t) => {
          t.inputEl.type = "password";
          t.onChange((value) => {
            password = value;
          });
        });
        new Setting(el).setName("旧 Secret Key").addText((t) => {
          t.inputEl.type = "password";
          t.onChange((value) => {
            secretKeyEncoded = value;
          });
        });
        new Setting(el).addButton((button) =>
          button.setButtonText("解锁并导出 JSON").onClick(async () => {
            button.setDisabled(true);
            try {
              const tx = await readEpochJoinTx({
                state: this.state,
                archivedTxId,
                password,
                secretKeyEncoded,
              });
              if (!tx) throw Error("归档不存在");
              const files = Object.entries(tx.paths).flatMap(([path, entry]) =>
                entry.plannedBytesInlineBase64 === undefined
                  ? []
                  : [{ path, bytesBase64: entry.plannedBytesInlineBase64 }]
              );
              const result = await exportText(
                JSON.stringify({
                  txId: tx.txId,
                  epoch: tx.targetEpoch,
                  epochId: tx.targetEpochId,
                  files,
                  retained: tx.retainedExtra,
                  conflicts: tx.oldConflicts,
                  baseInlineByPath: tx.baseInlineByPath,
                }),
                `wugan-archive-${tx.txId}.json`,
                Platform.isMobile
              );
              status.textContent =
                result === "cancelled"
                  ? "已取消"
                  : result === "manual"
                    ? "导出失败"
                    : result === "copied"
                      ? "已复制到剪贴板"
                      : "已导出，请确认保存位置";
            } catch {
              status.textContent = "无法解锁或导出，请检查对应纪元的凭据和归档";
            } finally {
              button.setDisabled(false);
            }
          })
        );
      })
      .catch(() => {
        status.textContent = "归档读取失败";
      });
  }

  onClose() {
    this.contentEl.empty();
  }
}

export class EpochJoinWizardModal extends Modal {
  private pw: string;
  private skE = "";
  private busy = false;
  private pendingDeletes: string[] = [];
  private confirmDelChecked = false;
  private status = "";
  private completed = false;

  constructor(
    app: App,
    private deps: {
      engine: SyncEngine;
      initialPassword?: string;
      secretKeyEncodedFromCard?: string;
      priorSession?: VaultSession;
      derivePriorSession?: (input: {
        password: string;
        secretKeyText?: string;
        recoveryCard?: string;
        signal: AbortSignal;
      }) => Promise<VaultSession>;
      runTask: RunExclusiveTask;
      onCompleted: () => Promise<void>;
    }
  ) {
    super(app);
    this.pw = deps.initialPassword ?? "";
  }
  private oldPw = "";
  private oldSk = "";
  private oldCard = "";
  private derivedPriorSession: VaultSession | undefined;
  onOpen() {
    this.render();
  }
  onClose() {
    this.contentEl.empty();
  }

  private async runJoin(confirmDeletes: boolean) {
    if (this.busy) return;
    this.busy = true;
    this.status = "正在执行新纪元三方对账（join）…";
    this.render();
    try {
      const engine = this.deps.engine;
      const pw = this.pw;
      const skEVal = this.skE || this.deps.secretKeyEncodedFromCard;
      const runTask = this.deps.runTask;
      await runTask(async (sig) => {
        const oldCredsProvided =
          this.oldPw.trim() !== "" ||
          this.oldSk.trim() !== "" ||
          this.oldCard.trim() !== "";
        let priorSession = this.deps.priorSession ?? this.derivedPriorSession;
        if (!priorSession && oldCredsProvided) {
          if (!this.deps.derivePriorSession)
            throw new Error(
              "当前入口不支持旧纪元只读取证，请先恢复旧纪元会话后再继续"
            );
          if (!this.oldPw.trim())
            throw new Error("请提供本机同步基线所属纪元的口令");
          const derived = await this.deps.derivePriorSession({
            password: this.oldPw,
            ...(this.oldSk.trim() ? { secretKeyText: this.oldSk.trim() } : {}),
            ...(this.oldCard.trim()
              ? { recoveryCard: this.oldCard.trim() }
              : {}),
            signal: sig,
          });
          this.derivedPriorSession = derived;
          priorSession = derived;
        }
        const base = {
          engine,
          password: pw,
          ...(skEVal ? { secretKeyEncoded: skEVal } : {}),
          ...(priorSession ? { priorSession } : {}),
          ...(confirmDeletes ? { confirmDeletes: true } : {}),
          signal: sig,
        };
        const res = await (async () => {
          try {
            return await resumeEpochJoin(base);
          } catch (err) {
            if (
              sig.aborted ||
              (err instanceof Error && err.name === "EpochJoinCorruptBoxError")
            )
              throw err;
            return await joinEpoch(base);
          }
        })();
        if (res.status === "awaiting-delete-confirm") {
          this.pendingDeletes = res.pendingDeletes;
          this.status =
            "对账暂停：以下重放删除需要人工确认后才继续（未确认前普通同步保持关闭）。";
          return;
        }
        if (sig.aborted) throw new Error("对账已中止，停止会话交接");
        this.completed = true;
        this.status = `纪元加入对账完成（本次拉取 ${res.pulledCommits} 个提交）。`;
        await this.deps.onCompleted();
      });
    } catch (err) {
      this.status =
        err instanceof EpochJoinInProgressError
          ? `对账正在进行中：${message(err)}`
          : `对账未完成：${message(err)}`;
      new Notice(this.status, 10000);
    } finally {
      this.busy = false;
      if (this.contentEl.isConnected) this.render();
    }
  }

  private render() {
    const { contentEl } = this;
    contentEl.empty();
    this.setTitle("新纪元数据对账（join）");
    contentEl.createEl("p", {
      text: "join 会把本机未同步的旧纪元基线与新纪元认证根快照做三方对账：远端优先、本地干净对齐、本地修改重放、冲突双方版本自包含保全。完成前普通同步保持关闭；锁定不会删除对账盒与 marker。",
    });
    if (this.status)
      contentEl.createEl("p", { text: this.status, cls: "wugan-log-detail" });
    if (!this.completed && this.pendingDeletes.length === 0) {
      new Setting(contentEl).setName("加入恢复卡对应的新密码").addText((t) => {
        t.inputEl.type = "password";
        t.setValue(this.pw);
        t.onChange((v) => {
          this.pw = v;
        });
      });
      new Setting(contentEl)
        .setName("新 Secret Key（可留空则自动使用卡内 SK）")
        .addText((t) => {
          t.onChange((v) => {
            this.skE = v.trim();
          });
        });
      if (!this.deps.priorSession && !this.derivedPriorSession) {
        contentEl.createEl("p", {
          text: "若本机缺少旧纪元会话（例如重启后导入新恢复卡），但上次 join 前已有已 admit 未落账 Outbox 或已安装旧事务，则需输入本机同步基线所属纪元的凭据做只读取证（可能跨过多个纪元）：只校验旧包裹、旧纪元段 MAC 与本地已钉扎历史，用于核验旧 Outbox/commit，不会回退 pin、不安装旧纪元会话，也不允许旧纪元远端写入。",
        });
        new Setting(contentEl)
          .setName("旧纪元口令（仅旧会话缺失时的只读取证）")
          .addText((t) => {
            t.inputEl.type = "password";
            t.setValue(this.oldPw);
            t.onChange((v) => {
              this.oldPw = v;
            });
          });
        new Setting(contentEl)
          .setName("旧纪元 Secret Key（WGN1-…，可留空则用旧恢复卡）")
          .addText((t) => {
            t.setValue(this.oldSk);
            t.onChange((v) => {
              this.oldSk = v.trim();
            });
          });
        new Setting(contentEl)
          .setName("旧纪元恢复卡 JSON（可选）")
          .addText((t) => {
            t.setValue(this.oldCard);
            t.onChange((v) => {
              this.oldCard = v.trim();
            });
          });
      }
      new Setting(contentEl).addButton((b) =>
        b
          .setButtonText(this.busy ? "对账中…" : "开始 / 继续数据对账")
          .setCta()
          .setDisabled(this.busy)
          .onClick(() => {
            if (!this.pw) {
              new Notice("请输入新密码");
              return;
            }
            void this.runJoin(false);
          })
      );
    }
    if (this.pendingDeletes.length > 0 && !this.completed) {
      contentEl.createEl("p", {
        text: `待确认删除共 ${this.pendingDeletes.length} 项（前 30 项）：`,
      });
      for (const p of this.pendingDeletes.slice(0, 30))
        contentEl.createEl("li", { text: p });
      new Setting(contentEl)
        .setName("我已核对并确认执行上述批量删除")
        .addToggle((tg) => {
          tg.onChange((v) => {
            this.confirmDelChecked = v;
          });
        });
      new Setting(contentEl).addButton((b) =>
        b
          .setButtonText("确认删除并完成对账")
          .setWarning()
          .setDisabled(this.busy)
          .onClick(() => {
            if (!this.confirmDelChecked) {
              new Notice("请先勾选确认批量删除");
              return;
            }
            void this.runJoin(true);
          })
      );
    }
  }
}

export class EpochSweepWizardModal extends Modal {
  private tx: EpochSweepTx | null = null;
  private busy = false;
  private status = "";
  private selectedEpoch = 1;
  private planChecked = false;
  private confirmedIdentity: { sweepId: string; planSha256: string } | null =
    null;
  private showPrepareNew = false;
  private options: {
    retiredEpoch: number;
    retiredEpochId?: string;
    label: string;
  }[] = [];

  constructor(
    app: App,
    private deps: {
      remote: RemoteStore;
      state: StateStore;
      getSession: () => VaultSession | null;
      runTask: RunExclusiveTask;
      onClose?: () => void;
      onStatusChange?: () => void;
    }
  ) {
    super(app);
  }

  onOpen() {
    void this.refresh();
  }
  onClose() {
    this.confirmedIdentity = null;
    this.planChecked = false;
    this.contentEl.empty();
    this.deps.onClose?.();
  }

  private identityOf(tx: EpochSweepTx | null): {
    sweepId: string;
    planSha256: string;
  } | null {
    if (!tx) return null;
    return { sweepId: tx.sweepId ?? "", planSha256: tx.planSha256 };
  }

  private syncConfirmationForTx(next: EpochSweepTx | null) {
    if (
      !next ||
      !this.confirmedIdentity ||
      this.confirmedIdentity.sweepId !== (next.sweepId ?? "") ||
      this.confirmedIdentity.planSha256 !== next.planSha256
    ) {
      this.confirmedIdentity = null;
      this.planChecked = false;
    }
  }

  private setTx(next: EpochSweepTx | null) {
    this.tx = next;
    this.syncConfirmationForTx(next);
  }

  private async refresh() {
    this.setTx(await getEpochSweepTx(this.deps.state));
    const session = this.deps.getSession();
    if (session?.epochId) {
      const st = await readEffectiveV2(this.deps.remote).catch(() => null);
      if (st) {
        const cur = v2EffectiveEpoch(st);
        const opts: {
          retiredEpoch: number;
          retiredEpochId?: string;
          label: string;
        }[] = [];
        for (let k = 1; k < cur; k++) {
          if (k === 1)
            opts.push({
              retiredEpoch: 1,
              label: "第 1 旧纪元（默认 wugan/ 八个前缀）",
            });
          else {
            const row = st.entries.find(
              (e) => e.kind === "epoch-rotate" && e.epoch === k
            );
            const eid =
              row && "epochId" in row && typeof row.epochId === "string"
                ? row.epochId
                : undefined;
            if (eid)
              opts.push({
                retiredEpoch: k,
                retiredEpochId: eid,
                label: `第 ${k} 旧纪元（epochId: ${eid.slice(0, 12)}…）`,
              });
          }
        }
        this.options = opts;
        const last = opts[opts.length - 1];
        if (last && !opts.some((o) => o.retiredEpoch === this.selectedEpoch))
          this.selectedEpoch = last.retiredEpoch;
      }
    }
    if (this.contentEl.isConnected) this.render();
  }

  private copyForCurrent(): string {
    const eff = effectiveSweepStatus(this.tx);
    if (eff === "active" && this.tx && !this.showPrepareNew)
      return epochSweepStatusText({
        kind: "active",
        retiredEpoch: this.tx.retiredEpoch,
        deletedCount: this.tx.deletedCount,
        totalCount: this.tx.candidateKeys.length,
        planSha256: this.tx.planSha256,
      });
    if (eff === "prepared" && this.tx && !this.showPrepareNew)
      return epochSweepStatusText({
        kind: "prepared",
        retiredEpoch: this.tx.retiredEpoch,
        deletedCount: this.tx.deletedCount,
        totalCount: this.tx.candidateKeys.length,
        planSha256: this.tx.planSha256,
      });
    if (eff === "completed" && this.tx && !this.showPrepareNew)
      return epochSweepStatusText({
        kind: "completed",
        retiredEpoch: this.tx.retiredEpoch,
        deletedCount: this.tx.deletedCount,
        planSha256: this.tx.planSha256,
      });
    return epochSweepStatusText({ kind: "preparing" });
  }

  private render() {
    const { contentEl } = this;
    const tx = this.tx;
    const eff = effectiveSweepStatus(tx);
    contentEl.empty();
    this.setTitle("旧纪元数据手动清扫（PreSweepRecheck）");
    contentEl.createEl("p", {
      text: "这是本插件唯一执行远端 DELETE 的功能：仅针对已激活、且已被后续认证纪元取代的退役旧纪元固定前缀。绝不自动后台运行，绝不删除未激活候选前缀。",
      cls: "wugan-log-detail",
    });
    contentEl.createEl("p", { text: this.copyForCurrent() });
    if (this.status)
      contentEl.createEl("p", { text: this.status, cls: "wugan-log-detail" });

    if (eff === "active" && tx && !this.showPrepareNew) {
      new Setting(contentEl)
        .addButton((b) =>
          b
            .setButtonText(
              this.busy
                ? "清扫中…"
                : `恢复/继续删除（已删 ${tx.deletedCount}/${tx.candidateKeys.length} 项）`
            )
            .setCta()
            .setDisabled(this.busy)
            .onClick(() => {
              void this.executePlan(tx.sweepId, tx.planSha256, false);
            })
        )
        .addButton((b) =>
          b
            .setButtonText("生成新计划")
            .setDisabled(this.busy)
            .onClick(() => {
              this.confirmedIdentity = null;
              this.planChecked = false;
              this.showPrepareNew = true;
              this.render();
            })
        );
      return;
    }

    if (eff === "prepared" && tx && !this.showPrepareNew) {
      const legacyPartial = tx.deletedCount > 0;
      const isConfirmed =
        this.planChecked &&
        this.confirmedIdentity?.sweepId === (tx.sweepId ?? "") &&
        this.confirmedIdentity?.planSha256 === tx.planSha256;
      contentEl.createEl("p", {
        text: legacyPartial
          ? `待重新确认原计划：退役第 ${tx.retiredEpoch} 纪元，原候选 ${tx.candidateKeys.length} 个（已删 ${tx.deletedCount} 个，将保留原清单与删除哈希链继续剩余项）。`
          : `待确认计划：退役第 ${tx.retiredEpoch} 纪元，候选对象 ${tx.candidateKeys.length} 个。`,
      });
      contentEl.createEl("p", {
        text: `完整计划指纹（planSha256）：${tx.planSha256}`,
        cls: "wugan-log-detail",
      });
      contentEl.createEl("p", {
        text: `sweepId：${tx.sweepId || "（旧版记录待授权时分配）"}`,
        cls: "wugan-log-detail",
      });
      contentEl.createEl("p", {
        text: `前缀白名单：${Array.isArray(tx.retiredPrefixWhitelist) ? tx.retiredPrefixWhitelist.join("、") : "（缺失）"}`,
        cls: "wugan-log-detail",
      });
      new Setting(contentEl)
        .setName("我已确认不可恢复删除范围与承诺边界")
        .addToggle((tg) => {
          tg.setValue(isConfirmed);
          tg.onChange((v) => {
            this.planChecked = v;
            this.confirmedIdentity = v ? this.identityOf(tx) : null;
          });
        });
      new Setting(contentEl)
        .addButton((b) =>
          b
            .setButtonText(this.busy ? "清扫中…" : "确认 planSha256 并执行删除")
            .setWarning()
            .setDisabled(this.busy)
            .onClick(() => {
              if (
                !this.planChecked ||
                this.confirmedIdentity?.sweepId !== (tx.sweepId ?? "") ||
                this.confirmedIdentity?.planSha256 !== tx.planSha256
              ) {
                new Notice("请先勾选确认当前计划的删除范围");
                return;
              }
              void this.executePlan(tx.sweepId ?? "", tx.planSha256, true);
            })
        )
        .addButton((b) =>
          b
            .setButtonText("生成新计划")
            .setDisabled(this.busy)
            .onClick(() => {
              this.confirmedIdentity = null;
              this.planChecked = false;
              this.showPrepareNew = true;
              this.render();
            })
        );
      return;
    }

    if (eff === "completed" && !this.showPrepareNew) {
      new Setting(contentEl).addButton((b) =>
        b.setButtonText("清扫其他已退役旧纪元").onClick(() => {
          this.showPrepareNew = true;
          this.render();
        })
      );
      return;
    }

    if (!this.options.length) {
      contentEl.createEl("p", {
        text: "当前纪元尚未切到第 2 纪元或更高（或当前会话缺少 epochId），暂无可清扫的已退役旧纪元。",
      });
      return;
    }

    new Setting(contentEl)
      .setName("选择要清扫的已退役旧纪元")
      .addDropdown((d) => {
        for (const o of this.options)
          d.addOption(String(o.retiredEpoch), o.label);
        d.setValue(String(this.selectedEpoch));
        d.onChange((v) => {
          this.selectedEpoch = Number(v);
        });
      });
    new Setting(contentEl).addButton((b) =>
      b
        .setButtonText(
          this.busy ? "全量核验中…" : "生成清扫计划（全量分片/commit 核验）"
        )
        .setDisabled(this.busy)
        .onClick(() => {
          if (this.busy) return;
          const opt = this.options.find(
            (o) => o.retiredEpoch === this.selectedEpoch
          );
          if (!opt) return;
          this.busy = true;
          this.confirmedIdentity = null;
          this.planChecked = false;
          this.status =
            "正在执行全量 PreSweepRecheck（下载校验所有分片与全部现存 commit）…";
          this.render();
          void (async () => {
            try {
              const session = this.deps.getSession();
              if (!session) throw new Error("当前会话已锁定");
              const prepared = await this.deps.runTask((sig) =>
                prepareEpochSweepPlan({
                  remote: this.deps.remote,
                  state: this.deps.state,
                  session,
                  retiredEpoch: opt.retiredEpoch,
                  ...(opt.retiredEpochId
                    ? { retiredEpochId: opt.retiredEpochId }
                    : {}),
                  signal: sig,
                })
              );
              this.setTx(prepared);
              this.showPrepareNew = false;
              this.status =
                "清扫计划已生成（尚未授权删除），请核对完整 planSha256、sweepId 与白名单后显式确认。";
            } catch (err) {
              this.status = `生成计划已中止：${message(err)}`;
              new Notice(this.status, 10000);
            } finally {
              this.busy = false;
              this.deps.onStatusChange?.();
              if (this.contentEl.isConnected) this.render();
            }
          })();
        })
    );
  }

  private async executePlan(
    sweepId: string,
    planSha256: string,
    authorizeFirst: boolean
  ) {
    const session = this.deps.getSession();
    if (!session) {
      new Notice("当前会话已锁定，请解锁后重试");
      return;
    }
    this.busy = true;
    this.status = authorizeFirst
      ? "正在校验授权并分批删除，逐批复查桶版本控制状态…"
      : "正在分批删除并逐批复查桶版本控制状态…";
    this.render();
    try {
      const done = await this.deps.runTask(async (sig) => {
        let activeSweepId = sweepId;
        let activePlanSha256 = planSha256;
        if (authorizeFirst) {
          const authTx = await authorizeEpochSweep({
            state: this.deps.state,
            sweepId,
            planSha256,
          });
          activeSweepId = authTx.sweepId;
          activePlanSha256 = authTx.planSha256;
          this.deps.onStatusChange?.();
        }
        return runEpochSweep({
          remote: this.deps.remote,
          state: this.deps.state,
          session,
          sweepId: activeSweepId,
          planSha256: activePlanSha256,
          onProgress: () => {
            this.deps.onStatusChange?.();
          },
          signal: sig,
        });
      });
      this.setTx(done);
      this.showPrepareNew = false;
      this.status = "清扫已完成最终全量复核。";
    } catch (err) {
      this.confirmedIdentity = null;
      this.planChecked = false;
      if (err instanceof EpochSweepResidualError) {
        this.showPrepareNew = true;
        this.status = `清扫中止：发现 ${err.extraKeys.length} 个计划外新增残留对象，未删除它们。请重新生成新计划确认新 planSha256。`;
      } else {
        this.showPrepareNew = false;
        this.status = authorizeFirst
          ? `清扫未能执行或已暂停：${message(err)}`
          : `清扫已暂停（可恢复）：${message(err)}`;
      }
      new Notice(this.status, 10000);
    } finally {
      this.busy = false;
      this.deps.onStatusChange?.();
      if (this.contentEl.isConnected) {
        this.setTx(await getEpochSweepTx(this.deps.state));
        this.render();
      }
    }
  }
}
