import { type App, Modal, Notice, Platform } from "obsidian";
import {
  type DiagnosticCapabilities,
  type DiagnosticEvent,
  type DiagnosticSummaryExport,
  findDiagnosticLeaks,
  formatDiagnosticText,
} from "../core/diagnostics";
import type { TargetDiagnosticReport } from "../sync/connectivity";
import { copyToClipboard, exportText } from "./export-actions";
import { formatLogTime } from "./messages";

export interface DiagnosticReportModalDeps {
  getReport: () => DiagnosticSummaryExport;
  getLastProbe?: () => TargetDiagnosticReport | undefined;
  runProbe?: () => Promise<TargetDiagnosticReport>;
  clearDiagnostics?: () => Promise<void>;
  mobile?: boolean;
}

const KIND_LABELS: Record<DiagnosticEvent["kind"], string> = {
  "sync-ok": "同步成功",
  "sync-fail": "同步失败",
  probe: "只读预检",
  conflict: "冲突",
};

const STAGE_LABELS: Record<NonNullable<DiagnosticEvent["stage"]>, string> = {
  init: "初始化",
  probe: "预检",
  sync: "同步",
  scan: "扫描",
  push: "推送",
  pull: "拉取",
  apply: "写盘",
  recover: "恢复",
  unlock: "解锁",
  conflict: "冲突",
};

const TARGET_LABELS: Record<string, string> = {
  empty: "远端为空",
  existing: "已有仓库",
  unrelated: "存在无关对象",
};

const VERSIONING_LABELS: Record<string, string> = {
  disabled: "未开启（安全）",
  enabled: "已开启（危险）",
  suspended: "已暂停（危险）",
  unknown: "未知",
};

function capLabel(value: string | undefined): string {
  if (value === "ok") return "可用";
  if (value === "not-needed") return "无需探测";
  if (value === "denied") return "无权限";
  if (value === "error") return "异常";
  if (value === "not-applicable") return "不适用";
  return "未知";
}

function skewLabel(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms)) return "未知";
  const absSec = Math.round(Math.abs(ms) / 1000);
  if (absSec < 2) return "基本一致";
  if (absSec < 60) return `${ms > 0 ? "慢" : "快"}约 ${absSec} 秒`;
  const mins = Math.round(absSec / 60);
  return `${ms > 0 ? "慢" : "快"}约 ${mins} 分钟`;
}

export class DiagnosticReportModal extends Modal {
  private probing = false;
  private clearArmed = false;
  private closed = false;
  constructor(
    app: App,
    private deps: DiagnosticReportModalDeps
  ) {
    super(app);
  }
  onOpen() {
    this.closed = false;
    this.setTitle("匿名诊断与只读预检");
    this.modalEl.addClass("wugan-diag-modal");
    this.render();
  }
  onClose() {
    this.closed = true;
    this.contentEl.empty();
  }
  private render() {
    const el = this.contentEl;
    el.empty();
    const report = this.deps.getReport();
    const probe = this.deps.getLastProbe?.();
    const jsonText = JSON.stringify(report, null, 2);
    const plainText = formatDiagnosticText(report);
    const isMobile = this.deps.mobile ?? Platform.isMobile;
    const leaks = findDiagnosticLeaks(jsonText);

    const privacy = el.createDiv({ cls: "wugan-diag-privacy" });
    privacy.setText(
      "零遥测承诺：以下数据仅保存在本机，不会自动上报；不包含文件名、路径、路径哈希、凭据、服务地址或设备/仓库 ID。"
    );
    if (leaks.length) {
      const warn = el.createDiv({ cls: "wugan-diag-warning" });
      warn.setText(`安全自检检测到可疑字段（${leaks.join(", ")}），请勿外发。`);
    }

    const actions = el.createDiv({ cls: "wugan-diag-actions" });
    if (this.deps.runProbe) {
      const runProbe = this.deps.runProbe;
      const probeBtn = actions.createEl("button", {
        text: this.probing ? "正在只读预检…" : "重新只读预检",
      });
      probeBtn.disabled = this.probing;
      probeBtn.addEventListener("click", () => {
        void (async () => {
          this.probing = true;
          this.clearArmed = false;
          this.render();
          try {
            const res = await runProbe();
            new Notice(
              res.status === "ok"
                ? "只读预检完成（未执行任何写入或删除探测）"
                : "只读预检发现问题，请查看下方建议"
            );
          } catch {
            new Notice("只读预检失败，请检查配置与网络");
          } finally {
            this.probing = false;
            if (!this.closed) this.render();
          }
        })();
      });
    }

    const copyJsonBtn = actions.createEl("button", { text: "复制 JSON 摘要" });
    copyJsonBtn.addEventListener("click", () => {
      void (async () => {
        const ok = await copyToClipboard(jsonText);
        new Notice(
          ok ? "已复制脱敏 JSON 诊断摘要" : "剪贴板不可用，请展开预览手动复制"
        );
      })();
    });

    const copyTextBtn = actions.createEl("button", { text: "复制文字摘要" });
    copyTextBtn.addEventListener("click", () => {
      void (async () => {
        const ok = await copyToClipboard(plainText);
        new Notice(
          ok ? "已复制脱敏文字摘要" : "剪贴板不可用，请检查权限后重试"
        );
      })();
    });

    const downloadBtn = actions.createEl("button", {
      text: isMobile ? "导出/分享报告" : "下载脱敏报告 (.json)",
    });
    downloadBtn.addEventListener("click", () => {
      void (async () => {
        const result = await exportText(
          jsonText,
          "wugan-diagnostics.json",
          isMobile
        );
        if (result === "downloaded")
          new Notice("已下载 wugan-diagnostics.json");
        else if (result === "shared") new Notice("已调起系统分享");
        else if (result === "copied")
          new Notice("已复制 JSON 到剪贴板（可粘贴保存）");
        else if (result === "manual")
          new Notice("当前环境不支持直接导出，请展开预览手动复制");
      })();
    });

    if (this.deps.clearDiagnostics) {
      const clearFn = this.deps.clearDiagnostics;
      const clearBtn = actions.createEl("button", {
        text: this.clearArmed ? "再次点击确认清空" : "清空诊断记录",
      });
      if (this.clearArmed) clearBtn.addClass("mod-warning");
      clearBtn.addEventListener("click", () => {
        if (!this.clearArmed) {
          this.clearArmed = true;
          this.render();
          return;
        }
        void (async () => {
          this.clearArmed = false;
          await clearFn();
          new Notice("已清空本机诊断记录");
          if (!this.closed) this.render();
        })();
      });
    }

    el.createEl("h4", { text: "健康概览" });
    const grid = el.createDiv({ cls: "wugan-diag-grid" });
    const card = (label: string, value: string, tone?: "warn" | "ok") => {
      const box = grid.createDiv({ cls: "wugan-diag-card" });
      box.createDiv({ cls: "wugan-diag-card-label", text: label });
      const val = box.createDiv({ cls: "wugan-diag-card-value", text: value });
      if (tone === "warn") val.addClass("wugan-tone-warn");
      if (tone === "ok") val.addClass("wugan-tone-ok");
    };
    card(
      "环境 / 协议",
      `${report.platform === "mobile" ? "移动端" : "桌面端"}${report.provider ? ` · ${report.provider}` : ""}${report.vaultMode && report.vaultMode !== "unknown" ? ` · ${report.vaultMode}` : ""}${report.appVersion ? ` · v${report.appVersion}` : ""}`
    );
    card(
      "连续失败",
      `${report.summary.consecutiveFailures} 次`,
      report.summary.consecutiveFailures > 0 ? "warn" : "ok"
    );
    card(
      "最近同步成功",
      report.summary.lastOkAtMs
        ? formatLogTime(report.summary.lastOkAtMs)
        : "暂无记录"
    );
    card(
      "最近同步失败",
      report.summary.lastFailAtMs
        ? formatLogTime(report.summary.lastFailAtMs)
        : "暂无记录",
      report.summary.lastFailAtMs ? "warn" : undefined
    );
    card(
      "累计记录",
      `成功 ${report.counts.syncOk} / 失败 ${report.counts.syncFail} / 冲突 ${report.counts.conflict}`
    );
    card(
      "平均同步耗时",
      report.summary.avgDurationMs !== undefined
        ? `${report.summary.avgDurationMs} ms`
        : "暂无"
    );

    const caps: DiagnosticCapabilities | undefined =
      probe?.capabilities ?? report.summary.latestCapabilities;
    const probeStatus = probe?.status ?? report.summary.latestProbeStatus;
    const targetState = probe?.target ?? report.summary.latestRemoteState;
    const versioning = probe?.versioning ?? report.summary.latestVersioning;
    const skewMs = probe?.clockSkewMs ?? report.summary.latestClockSkewMs;
    const warnings = probe ? [...probe.warnings] : [];
    const advice = probe ? [...probe.advice] : [];
    if (!probe) {
      if (skewMs !== undefined && Math.abs(skewMs) > 5 * 60_000) {
        advice.push("请校准本机系统时间与时区（开启自动对时）后再重试。");
      }
      if (caps?.list === "denied") {
        advice.push("需要为当前凭据授予列表权限（ListBucket / PROPFIND）。");
      }
      if (caps?.head === "denied") {
        advice.push(
          "列表成功但读取对象元数据被拒绝，请授予读取/HEAD 权限（GetObject / HeadObject）。"
        );
      }
      if (caps?.versioning === "denied") {
        advice.push(
          "未能读取 OSS 版本控制状态（权限不足），请授予 oss:GetBucketVersioning 或在控制台核实未开启。"
        );
      } else if (versioning === "enabled" || versioning === "suspended") {
        warnings.push(
          `OSS 桶版本控制${versioning === "enabled" ? "已开启" : "已暂停"}，防覆盖保护无效。`
        );
      }
    }

    el.createEl("h4", { text: "最近只读预检与能力矩阵" });
    if (
      !caps &&
      targetState === undefined &&
      versioning === undefined &&
      skewMs === undefined
    ) {
      el.createEl("p", {
        cls: "wugan-diag-empty",
        text: "暂无预检记录，可点击上方「重新只读预检」（不执行 PUT / AppendObject / DELETE 探测）。",
      });
    } else {
      const capList = el.createDiv({ cls: "wugan-diag-caps" });
      const pill = (name: string, val: string, warn = false) => {
        const item = capList.createDiv({ cls: "wugan-diag-cap" });
        item.createSpan({ cls: "wugan-diag-cap-name", text: name });
        const v = item.createSpan({ cls: "wugan-diag-cap-val", text: val });
        if (warn) v.addClass("wugan-tone-warn");
      };
      if (probeStatus)
        pill(
          "预检结果",
          probeStatus === "ok" ? "通过" : "异常",
          probeStatus === "error"
        );
      if (targetState)
        pill("远端状态", TARGET_LABELS[targetState] ?? targetState);
      if (skewMs !== undefined)
        pill("时钟偏差", skewLabel(skewMs), Math.abs(skewMs) > 5 * 60_000);
      if (versioning !== undefined)
        pill(
          "OSS 版本控制",
          VERSIONING_LABELS[versioning] ?? versioning,
          versioning !== "disabled"
        );
      if (caps) {
        pill("列表 (list)", capLabel(caps.list), caps.list !== "ok");
        pill(
          "元数据 (head)",
          capLabel(caps.head),
          caps.head === "denied" || caps.head === "error"
        );
        pill("条件写 (If-Match)", caps.putIfMatch ? "支持" : "不支持");
        pill("AppendObject", caps.appendObject ? "支持" : "不使用");
        if (caps.versioning && caps.versioning !== "not-applicable")
          pill(
            "版控查询权限",
            capLabel(caps.versioning),
            caps.versioning !== "ok"
          );
      }
      if (warnings.length || advice.length) {
        const box = el.createDiv({ cls: "wugan-diag-advice" });
        for (const w of warnings) box.createEl("p", { text: `注意：${w}` });
        for (const a of advice) box.createEl("p", { text: `建议：${a}` });
      }
    }

    const errorEntries = Object.entries(report.counts.errorCodes).sort(
      (a, b) => b[1] - a[1]
    );
    if (errorEntries.length) {
      el.createEl("h4", { text: "错误码分布" });
      const errWrap = el.createDiv({ cls: "wugan-diag-errors" });
      for (const [code, count] of errorEntries) {
        errWrap.createSpan({
          cls: "wugan-diag-error-pill",
          text: `${code} × ${count}`,
        });
      }
    }

    el.createEl("h4", {
      text: `最近事件（${report.recent.length} 条，最多保留 100 条）`,
    });
    const recent = [...report.recent].reverse().slice(0, 25);
    if (!recent.length) {
      el.createEl("p", {
        cls: "wugan-diag-empty",
        text: "暂无诊断事件。",
      });
    } else {
      const list = el.createDiv({ cls: "wugan-diag-events" });
      for (const item of recent) {
        const row = list.createDiv({ cls: "wugan-diag-event" });
        const parts: string[] = [
          formatLogTime(item.atMs),
          KIND_LABELS[item.kind] ?? item.kind,
        ];
        if (item.stage) parts.push(STAGE_LABELS[item.stage] ?? item.stage);
        if (item.provider) parts.push(item.provider);
        if (item.durationMs !== undefined) parts.push(`${item.durationMs}ms`);
        if (item.pushed !== undefined || item.pulled !== undefined)
          parts.push(`推${item.pushed ?? 0}/拉${item.pulled ?? 0}`);
        if (item.conflictCount) parts.push(`冲突${item.conflictCount}`);
        if (item.errorCode) parts.push(item.errorCode);
        if (item.httpStatus) parts.push(`${item.httpStatus}`);
        if (item.remoteState) parts.push(item.remoteState);
        row.setText(parts.join(" · "));
      }
    }

    const preview = el.createEl("details", { cls: "wugan-diag-preview-wrap" });
    preview.createEl("summary", { text: "展开查看完整脱敏 JSON 预览" });
    const pre = preview.createEl("pre", { cls: "wugan-diag-preview" });
    pre.setText(jsonText);
  }
}
