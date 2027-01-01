import { expect, test, vi } from "vitest";
import { exportDiagnosticSummary } from "../src/core/diagnostics";
import type { TargetDiagnosticReport } from "../src/sync/connectivity";

const hoisted = vi.hoisted(() => {
  const notices: string[] = [];
  class FakeEl {
    tag: string;
    cls = "";
    text = "";
    disabled = false;
    children: FakeEl[] = [];
    listeners = new Map<string, Array<() => void>>();
    constructor(tag: string) {
      this.tag = tag;
    }
    createDiv(opts?: { cls?: string; text?: string }) {
      return this.createEl("div", opts);
    }
    createSpan(opts?: { cls?: string; text?: string }) {
      return this.createEl("span", opts);
    }
    createEl(tag: string, opts?: { cls?: string; text?: string }) {
      const child = new FakeEl(tag);
      if (opts?.cls) child.cls = opts.cls;
      if (opts?.text) child.text = opts.text;
      this.children.push(child);
      return child;
    }
    addClass(name: string) {
      this.cls = `${this.cls} ${name}`.trim();
    }
    setText(text: string) {
      this.text = text;
    }
    empty() {
      this.children = [];
      this.text = "";
    }
    addEventListener(type: string, fn: () => void) {
      const arr = this.listeners.get(type) ?? [];
      arr.push(fn);
      this.listeners.set(type, arr);
    }
    click() {
      for (const fn of this.listeners.get("click") ?? []) fn();
    }
    findAll(pred: (el: FakeEl) => boolean): FakeEl[] {
      const out: FakeEl[] = [];
      if (pred(this)) out.push(this);
      for (const c of this.children) out.push(...c.findAll(pred));
      return out;
    }
  }
  class FakeModal {
    title = "";
    modalEl = new FakeEl("div");
    contentEl = new FakeEl("div");
    constructor(public app: unknown) {}
    setTitle(t: string) {
      this.title = t;
    }
    open() {
      this.onOpen();
    }
    close() {
      this.onClose();
    }
    onOpen() {}
    onClose() {}
  }
  class FakeNotice {
    constructor(public message: string) {
      notices.push(message);
    }
  }
  return { notices, FakeEl, FakeModal, FakeNotice };
});

vi.mock("obsidian", () => ({
  Modal: hoisted.FakeModal,
  Notice: hoisted.FakeNotice,
  Platform: { isMobile: false, isDesktop: true },
}));

import { DiagnosticReportModal } from "../src/ui/diagnostic-report-modal";

const flush = () => new Promise((r) => setTimeout(r, 0));

test("DiagnosticReportModal renders summary, capabilities, advice, probe and two-click clear", async () => {
  hoisted.notices.length = 0;
  let cleared = false;
  let probed = 0;
  const now = Date.parse("2026-06-01T12:00:00Z");
  const probe: TargetDiagnosticReport = {
    status: "error",
    durationMs: 42,
    target: "existing",
    versioning: "unknown",
    clockSkewMs: 8 * 60_000,
    clockSkewWarning: true,
    capabilities: {
      list: "ok",
      head: "denied",
      putIfMatch: false,
      appendObject: true,
      versioning: "denied",
    },
    errorCode: "remote-auth",
    httpStatus: 403,
    warnings: [
      "本机时间与服务器偏差约 8 分钟，可能影响 S3 签名与冲突排序，请校准系统时间。",
    ],
    advice: ["请授予 oss:GetBucketVersioning 或在控制台核实未开启。"],
  };
  let currentProbe: TargetDiagnosticReport | undefined = probe;
  const makeReport = () =>
    exportDiagnosticSummary(
      cleared
        ? []
        : [
            {
              atMs: now - 5000,
              kind: "sync-ok",
              stage: "sync",
              provider: "oss",
              platform: "desktop",
              durationMs: 120,
              pushed: 2,
              pulled: 1,
            },
            {
              atMs: now - 1000,
              kind: "sync-fail",
              stage: "push",
              provider: "oss",
              platform: "desktop",
              errorCode: "network",
              httpStatus: 503,
            },
          ],
      {
        platform: "desktop",
        provider: "oss",
        appVersion: "0.4.0",
        vaultMode: "v2",
        nowMs: now,
      }
    );

  const modal = new DiagnosticReportModal({} as never, {
    getReport: makeReport,
    getLastProbe: () => currentProbe,
    runProbe: async () => {
      probed++;
      currentProbe = { ...probe, status: "ok" };
      return currentProbe;
    },
    clearDiagnostics: async () => {
      cleared = true;
      currentProbe = undefined;
    },
    mobile: true,
  });
  modal.onOpen();
  const root = modal.contentEl as unknown as InstanceType<
    typeof hoisted.FakeEl
  >;
  const allText = root
    .findAll(() => true)
    .map((el) => el.text)
    .join("\n");
  expect(allText).toContain("零遥测承诺");
  expect(allText).toContain("oss:GetBucketVersioning");
  expect(allText).toContain("network × 1");
  expect(allText).toContain("导出/分享报告");
  expect(allText).toContain("0.4.0");

  // Run read-only probe button refreshes state
  const probeBtn = root.findAll(
    (el) => el.tag === "button" && el.text === "重新只读预检"
  )[0];
  expect(probeBtn).toBeTruthy();
  probeBtn.click();
  await flush();
  expect(probed).toBe(1);
  expect(hoisted.notices.some((n) => n.includes("未执行任何写入或删除"))).toBe(
    true
  );

  // Clear requires two clicks
  const firstClear = root.findAll(
    (el) => el.tag === "button" && el.text === "清空诊断记录"
  )[0];
  firstClear.click();
  expect(cleared).toBe(false);
  const confirmClear = root.findAll(
    (el) => el.tag === "button" && el.text === "再次点击确认清空"
  )[0];
  expect(confirmClear).toBeTruthy();
  confirmClear.click();
  await flush();
  expect(cleared).toBe(true);
  const afterClearText = root
    .findAll(() => true)
    .map((el) => el.text)
    .join("\n");
  expect(afterClearText).toContain("暂无诊断事件");
});

test("DiagnosticReportModal derives persisted advice without in-memory probe and skips render after close", async () => {
  const now = Date.parse("2026-06-01T12:00:00Z");
  let resolveProbe!: (r: TargetDiagnosticReport) => void;
  const persistedReport = () =>
    exportDiagnosticSummary(
      [
        {
          atMs: now - 1000,
          kind: "probe",
          stage: "probe",
          provider: "oss",
          remoteState: "existing",
          versioning: "unknown",
          clockSkewMs: 9 * 60_000,
          capabilities: {
            list: "ok",
            head: "denied",
            putIfMatch: false,
            appendObject: true,
            versioning: "denied",
          },
          errorCode: "remote-auth",
          httpStatus: 403,
        },
      ],
      { platform: "desktop", provider: "oss", nowMs: now }
    );

  const modal = new DiagnosticReportModal({} as never, {
    getReport: persistedReport,
    getLastProbe: () => undefined,
    runProbe: () =>
      new Promise<TargetDiagnosticReport>((resolve) => {
        resolveProbe = resolve;
      }),
    mobile: false,
  });
  modal.onOpen();
  const root = modal.contentEl as unknown as InstanceType<
    typeof hoisted.FakeEl
  >;
  const text = root
    .findAll(() => true)
    .map((el) => el.text)
    .join("\n");
  expect(text).toContain("预检结果");
  expect(text).toContain("异常");
  expect(text).toContain("系统时间");
  expect(text).toContain("HeadObject");
  expect(text).toContain("oss:GetBucketVersioning");

  // Trigger probe and close modal before it resolves
  root
    .findAll((el) => el.tag === "button" && el.text === "重新只读预检")[0]
    .click();
  modal.onClose();
  resolveProbe({
    status: "ok",
    durationMs: 10,
    clockSkewWarning: false,
    capabilities: {
      list: "ok",
      head: "ok",
      putIfMatch: true,
      appendObject: false,
    },
    warnings: [],
    advice: [],
  });
  await flush();
  // Closed modal stays empty (not re-rendered)
  expect(root.children).toHaveLength(0);
});
