import { describe, expect, test } from "vitest";
import {
  CLOUD_PRESETS,
  currentMonthKey,
  emptySyncCostStats,
  formatCostStatsSummary,
  isDataSaverActive,
  normalizeSyncCostStats,
  presentIdleStatus,
} from "../src/ui/sync-status-presenter";

const fmt = () => "12:00";

describe("SyncStatusPresenter 诚实状态栏与成本预设", () => {
  test("按 冲突+held > 待同步 > 核验 > 已跳过 > 仅云端 > 完全已同步 派生", () => {
    expect(
      presentIdleStatus({
        conflictCount: 1,
        heldCount: 2,
        skippedCount: 3,
        cloudOnlyCount: 4,
        pendingCount: 5,
        sweepRemaining: 6,
        formatClock: fmt,
      })
    ).toMatchObject({ text: "⚠ 3 个冲突", tone: "warn" });

    expect(
      presentIdleStatus({
        conflictCount: 0,
        heldCount: 0,
        skippedCount: 2,
        cloudOnlyCount: 4,
        pendingCount: 1,
        formatClock: fmt,
      })
    ).toMatchObject({ text: "☁ 待同步 1", tone: "pending" });

    expect(
      presentIdleStatus({
        conflictCount: 0,
        heldCount: 0,
        skippedCount: 2,
        cloudOnlyCount: 4,
        pendingCount: 0,
        sweepRemaining: 3,
        formatClock: fmt,
      })
    ).toMatchObject({ text: "⟳ 核验本地（剩余 3）", tone: "syncing" });

    expect(
      presentIdleStatus({
        conflictCount: 0,
        heldCount: 0,
        skippedCount: 2,
        cloudOnlyCount: 4,
        pendingCount: 0,
        formatClock: fmt,
      })
    ).toMatchObject({ text: "✓ 已同步 · 跳过 2", tone: "ok" });

    expect(
      presentIdleStatus({
        conflictCount: 0,
        heldCount: 0,
        skippedCount: 0,
        cloudOnlyCount: 4,
        pendingCount: 0,
        formatClock: fmt,
      })
    ).toMatchObject({ text: "✓ 已同步 · 仅云端 4", tone: "ok" });

    expect(
      presentIdleStatus({
        conflictCount: 0,
        heldCount: 0,
        skippedCount: 0,
        cloudOnlyCount: 0,
        pendingCount: 0,
        formatClock: fmt,
      })
    ).toMatchObject({ text: "✓ 已同步", tone: "ok" });
  });

  test("云存储预设首推 Cloudflare R2 零流量费，且本月开销统计按自然月滚动", () => {
    expect(CLOUD_PRESETS[0].id).toBe("r2");
    expect(CLOUD_PRESETS[0].hint).toContain("免费");

    const now = new Date("2027-01-02T00:00:00Z");
    expect(currentMonthKey(now)).toBe("2027-01");
    expect(
      normalizeSyncCostStats(
        {
          month: "2026-12",
          reads: 100,
          writes: 20,
          notModified304: 50,
          bytesUp: 1024,
          bytesDown: 2048,
        },
        now
      )
    ).toEqual(emptySyncCostStats(now));

    const cur = normalizeSyncCostStats(
      {
        month: "2027-01",
        reads: 10,
        writes: 2,
        notModified304: 8,
        bytesUp: 1024 * 1024,
        bytesDown: 2 * 1024 * 1024,
      },
      now
    );
    expect(formatCostStatsSummary(cur)).toContain("304 省流 8 次");
    expect(formatCostStatsSummary(cur)).toContain("1.00 MB");
  });

  test("移动端省流模式默认关闭，并安全兼容无 navigator.connection 的环境（iOS）", () => {
    expect(isDataSaverActive({ connection: { type: "cellular" } })).toBe(false);
    expect(isDataSaverActive({ manualEnabled: true, connection: null })).toBe(
      true
    );
    expect(
      isDataSaverActive({
        autoOnCellular: true,
        connection: { type: "cellular" },
      })
    ).toBe(true);
    expect(
      isDataSaverActive({
        autoOnCellular: true,
        connection: { saveData: true },
      })
    ).toBe(true);
    expect(
      isDataSaverActive({
        autoOnCellular: true,
        connection: { type: "wifi", saveData: false },
      })
    ).toBe(false);
    expect(isDataSaverActive({ autoOnCellular: true, connection: null })).toBe(
      false
    );
  });
});
