import { describe, expect, it, vi } from "vitest";

vi.mock("obsidian", () => ({ Notice: class {} }));

import { EpochFrozenError } from "../src/sync/admission";
import { EpochJoinInProgressError } from "../src/sync/engine-join";
import {
  classifyError,
  EPOCH_SWEEP_KEPT_SUMMARY,
  EPOCH_SWEEP_TRUST_BOUNDARY,
  epochSweepStatusText,
} from "../src/ui/messages";

describe("纪元撤销 / join / 清扫 UI 文案与错误分类", () => {
  it("EpochFrozenError 区分 FROZEN 与 COMMITTING 且不弹后台打扰", () => {
    const c1 = classifyError(new EpochFrozenError("FROZEN"));
    expect(c1.code).toBe("epoch-frozen");
    expect(c1.kind).toBe("busy");
    expect(c1.notifyInBackground).toBe(false);
    expect(c1.action).toBe("open-settings");
    const c2 = classifyError(new EpochFrozenError("COMMITTING"));
    expect(c2.userMessage).toContain("COMMITTING");
    expect(c2.userMessage).not.toBe(c1.userMessage);
  });

  it("EpochJoinInProgressError 引导至纪元加入对账而非普通报错", () => {
    const c = classifyError(new EpochJoinInProgressError());
    expect(c.code).toBe("epoch-join-in-progress");
    expect(c.userMessage).toContain("对账");
    expect(c.notifyInBackground).toBe(false);
  });

  it("手动清扫三态文案精确包含保留项、桶 disabled 限定与泄露/外拷承诺边界", () => {
    const prep = epochSweepStatusText({ kind: "preparing" });
    expect(prep).toContain("准备中");
    expect(prep).toContain("绝不删除任何未激活候选前缀");
    expect(prep).toContain("disabled");

    const act = epochSweepStatusText({
      kind: "active",
      retiredEpoch: 2,
      deletedCount: 12,
      totalCount: 50,
      planSha256: `abcdef0123456789${"0".repeat(48)}`,
    });
    expect(act).toContain("已激活");
    expect(act).toContain("12/50");
    expect(act).toContain("abcdef0123456789");

    const done = epochSweepStatusText({
      kind: "completed",
      retiredEpoch: 1,
      deletedCount: 88,
      planSha256: "f".repeat(64),
    });
    expect(done).toContain(
      "已完成本次计划对第 1 旧纪元固定前缀的清扫：已删除本计划核验的 88 个对象"
    );
    expect(done).toContain("须重新生成并确认新的 planSha256");
    expect(done).toContain(EPOCH_SWEEP_KEPT_SUMMARY);
    expect(done).toContain(EPOCH_SWEEP_TRUST_BOUNDARY);
    expect(done).toContain("root.json");
    expect(done).toContain("vault-v2.json");
    expect(done).toContain("key-wrap");
    expect(done).toContain("轮换桶");
  });
});
