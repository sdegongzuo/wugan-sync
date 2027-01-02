# 拉取事务与验收交接

更新于 2027-01-01。只在 main 继续，不开分支。设计依据见 [设计文档](design.md)，前序逐轮证据见 [重构记录](resolution-refactor.md)。

## 接手先查

1. 用下方命令定位最新主干。首次统一拉取事务的代码提交为 3b35a2f，CI 53073717832 因本文档表格格式失败；修正提交 3474742 的 CI [53074000793](https://github.com/sdegongzuo/wugan-sync/actions/runs/53074000793) 成功。第 25 轮 Dot（review25.txt）报 `rename-target` 唯一未上传 L 在旧 `PULL_PLAN` 随安装新纪元被删除；第 26 轮 7964596 本地 91 文件 802/802 通过、CI [53075818931](https://github.com/sdegongzuo/wugan-sync/actions/runs/53075818931) 成功并关闭该 P0，但 Dot（review26.txt）抓出 `M == R` 且未开始写盘时的空壳 `held`（临时 `held` 在完成后消失导致冷启动 `Cycle` 反向推送旧 `L` 覆盖 `M`）。第 27 轮建立「逐路径终态不变量」（顺带抓出并修复 `effectiveOldPending` `rename` 副路径 `op.from` 缺少独立持久保全及双端字节读取覆盖缺陷）并补齐 10 组 `M == R` / `M != R` 终态矩阵（含连续 E3→E4 切钥、冷启动 `Cycle` 与显式 `resolveRetainedHeld`），验收以最新推送精确提交、CI 与原 Dot 会话结论为准。
2. 上次明确未通过的是 223bafc。第 24 轮关闭了并发存活行的删除恢复问题，唯一遗留 P1 是普通因果写入在写盘后、seen 落账前断电。用户随后删除文件，旧版重拉会静默重建。此前各轮未通过的共同原因是局部测试只核验了当次输出，未证明分批、恢复和完整历史一致。
3. 本次已把普通 admission 拉取和存活行恢复移到同一写盘边界。交接时不要重置索引或手动删除保全记录来消除错误。真实设备和独立非生产 OSS 冒烟另行验收，未发布版本、未替换用户正在运行的插件。

```powershell
git status -sb
git fetch origin main
git rev-list --count origin/main..fix/audit-findings
$review = git rev-parse origin/main
git show -s --format="%H %s" $review
git rev-parse HEAD origin/main
gh run list --commit $review --json databaseId,headSha,status,conclusion,url
```

主干合并提交为 0b2ead8。上面计数应为 0。旧 detached 合并 33df93c 的基线是 da4bb02，不能替代当前主干。不要删除旧 worktree。codex/resolution16 是早期遗留的本地分支，没有独有提交，未推送，删除曾被自动审批拒绝，不需要用它接续。

## 从哪里读代码

| 入口                                                                   | 应核验的行为                                                                                                                                                                                                                                                                  |
| ---------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| src/sync/engine.ts 的 pullFromAdmission                                | 恢复未完成计划后再处理新前沿。收集每个提交的最终落账批次，普通拉取和存活版本共用同一临时盘面。                                                                                                                                                                                |
| src/sync/fold.ts、logical-reduce.ts、epoch-root.ts                     | 删除必须覆盖版本且匹配基线。即使摘要相同，新写入也是独立因果版本。                                                                                                                                                                                                            |
| src/sync/pull-writes.ts                                                | 收集写入、删除、改名双端和冲突副本；记录实际合并输出。落盘前保存原计划、游标和保全记录。恢复核对原前像、目标和进度，未知盘面转人工裁决（同时保全 `step.merged` 与被过滤 `pending`）。`takeoverPullPlanForJoin` 在跨纪元清除旧计划前校验配对/来源/摘要并完整接管全部唯一材料。 |
| src/sync/admission-effects.ts                                          | 按固定认证前沿确定存活集，避免失效删除和出现顺序改变结果。保留 local-held、retained、未完成授权；存活核验支持以摘要匹配的待办大小写碰撞 `pending rename` 目标副本证明已物化。                                                                                                 |
| src/local/state-store.ts、src/sync/cycle.ts、outbox.ts、engine-join.ts | 检查重置与解绑均阻断未完成 `PULL_PLAN`/`PULL_CURSOR`、先恢复再发布、跨纪元原子接管并替换空壳 `pull-write-v1`、`completeEpochJoin` 按原始条目不丢弃 `unresolvedConflictsRaw`。无新增 IDB 表。                                                                                  |

## 可重复验证

从仓库根目录用 PowerShell 7、Node 22+ 和 pnpm 执行。测试使用 fake-indexeddb 和模拟远端。

```powershell
pnpm exec vitest run tests/admission-partitions.test.ts
pnpm exec vitest run tests/pull-plan-cross-epoch.test.ts
pnpm exec vitest run tests/epoch-auth-convergence.test.ts -t 第24轮
pnpm typecheck && pnpm check && pnpm check:tests && pnpm test && pnpm build
pnpm build:export
pnpm audit --prod --audit-level=high --registry=https://registry.npmjs.org
```

- 终态不变量与固定种子状态机（`tests/sync-terminal-invariants.test.ts`，共 20 例）：含 `assertDurableHeldPaths` 负面单测（含拒收仅 `converged` 冲突充数的空壳 `held`）、3 条关键锚点（同纪元大小写碰撞 `pending` 写后第三编辑、跨纪元重命名双端+E3→E4+裁决、`M == R` + `started-before-disk`+E3→E4+裁决）、8 条固定种子随机轨迹（Mulberry32）、6 组第 28 轮无内联 `converged` 并发冲突接管矩阵（`before-write`×`A/B/C`、`started-before-disk`×`A`+E3→E4+裁决、`after-disk`×`A/B`），以及 2 组第 29 轮去重 `local-held` + 同批 `q.dat` 写前断电跨 E3/E4 回归（`same-identity` 与 `newer-seq`）。全部轨迹均按原始 `affectedPaths` 验证材料逐字节守恒（SHA-256）、无遗留计划与无空壳 `held`（`isDurableHeldConflict` + `assertDurableHeldPaths` 收拢至 `src/sync/epoch-join-guard.ts` 同时被 `Cycle`、同纪元 `pull-writes.ts` 与跨纪元 `engine-join.ts` 共享；去重复用旧记录保留所有权证明）、冷启动连续 `Cycle` 幂等不回退（第二轮严格 0 提交）与显式 `resolveRetainedHeld` 可裁决闭环。
- 跨纪元接管矩阵（`tests/pull-plan-cross-epoch.test.ts`，共 33 例）覆盖：`rename-target` 唯一未上传 L 在 4 个断电窗口 × `none`/`third`/`remove` × 有无 `priorSession`（含 `commitEpochJoin` 后断电 `resumeEpochJoin`）、held 源重命名碰撞、重命名双端未上传（源 A + 目标 L）、文本合并输出 M（5 组合）、写盘后删除不复活、大小写碰撞待办 `pending rename`、干净 `put`/`delete`/`rename` 无空壳 `pull-write-v1` 残留、同纪元合并后编辑保留 M、损坏内联字节/缺游标 fail-closed，以及第 27 轮 `M == R` / `M != R` 终态归属矩阵（10 组合：写前/中途编辑/已物化/新编辑/删除/`started` 仍原前像、冷启动 `Cycle` 零误推、连续 E3→E4 与显式 `resolveRetainedHeld`）。全部断言实际可恢复字节（sha256 + 逐字节相等），不只断言路径或 held 标记。

- 分批矩阵包含 4 组五事件历史，每组全部 16 种分批边界，分别在普通和已释放设备运行，共 128 条路径。每个消费点对照预期存活身份与认证树，检查冲突、实际内容、附件状态、seen。
- 普通恢复矩阵包含写入、删除、重命名和 Markdown 合并，每类覆盖写前、写后、IDB 落账前后四个时点，分别保留盘面、写入第三内容、删除文件，共 48 个组合。重新打开数据库后重复拉取，核验保全与误推。
- 第 24 轮七例覆盖并发恢复、删除意图和显式裁决。删除意图保全后，选择保留本地才可发布一次删除；采用远端不应产生额外提交。
- 本机日志位于 D:\Temp\wugan-resolve-16。review24.txt 为上轮审查意见，gate17.log 为首轮 779/779，gate18.log 为补齐恢复入口保护后的全量结果，90 个文件 779/779。写入交接文档后须重跑整仓格式检查。临时路径不可作为其他机器的唯一证据。
- Dot 复审按 dot-review 技能使用原会话 wugan-main-16，传递 compare、精确 SHA、CI 链接和实测边界。若 CI 失败，用 gh run view 加运行编号和 --log-failed 定位。原测试夹具初始向量已修复，不应降低断言。

## 边界和优先复核

新事务的范围是已启用 admission 的普通拉取。fresh、join 和人工裁决仍有各自的持久化恢复入口。旧版非 admission 的裸 Head 流程未切换。IDB 与实际文件系统无法共享数据库事务，必须保留写前计划和写后核验。额外关注重名产生的多步冲突副本、计划中途前沿继续推进、跨纪元和实际移动设备突然退出。上述 48 项不代表穷尽所有操作和故障的笛卡尔积。
