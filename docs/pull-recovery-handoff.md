# 拉取事务与验收交接

更新于 2027-01-01。只在 main 继续，不开分支。设计依据见 [设计文档](design.md)，前序逐轮证据见 [重构记录](resolution-refactor.md)。

## 接手先查

1. 用下方命令定位最新主干。首次统一拉取事务的代码提交为 3b35a2f，CI 53073717832 因本文档的表格格式失败，后续复核以修正提交为准。核对远端 SHA、CI 和同一 Dot 会话的结论。验收针对精确提交，不能沿用上一版结果。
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

| 入口                                                                   | 应核验的行为                                                                                                                             |
| ---------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| src/sync/engine.ts 的 pullFromAdmission                                | 恢复未完成计划后再处理新前沿。收集每个提交的最终落账批次，普通拉取和存活版本共用同一临时盘面。                                           |
| src/sync/fold.ts、logical-reduce.ts、epoch-root.ts                     | 删除必须覆盖版本且匹配基线。即使摘要相同，新写入也是独立因果版本。                                                                       |
| src/sync/admission-effects.ts                                          | 按固定认证前沿确定存活集，避免失效删除和出现顺序改变结果。保留 local-held、retained、未完成授权。                                        |
| src/sync/pull-writes.ts                                                | 收集写入、删除、改名双端和冲突副本；记录实际合并输出。落盘前保存原计划、游标和保全记录。恢复核对原前像、目标和进度，未知盘面转人工裁决。 |
| src/local/state-store.ts、src/sync/cycle.ts、outbox.ts、engine-join.ts | 检查重置、先恢复再发布、跨纪元继承保全及旧计划停用。无新增 IDB 表。                                                                      |

## 可重复验证

从仓库根目录用 PowerShell 7、Node 22+ 和 pnpm 执行。测试使用 fake-indexeddb 和模拟远端。

```powershell
pnpm exec vitest run tests/admission-partitions.test.ts
pnpm exec vitest run tests/dot-review-round14.test.ts -t 第24轮
pnpm typecheck && pnpm check && pnpm test && pnpm build
pnpm build:export
pnpm audit --prod --audit-level=high --registry=https://registry.npmjs.org
```

- 分批矩阵包含 4 组五事件历史，每组全部 16 种分批边界，分别在普通和已释放设备运行，共 128 条路径。每个消费点对照预期存活身份与认证树，检查冲突、实际内容、附件状态、seen。
- 普通恢复矩阵包含写入、删除、重命名和 Markdown 合并，每类覆盖写前、写后、IDB 落账前后四个时点，分别保留盘面、写入第三内容、删除文件，共 48 个组合。重新打开数据库后重复拉取，核验保全与误推。
- 第 24 轮七例覆盖并发恢复、删除意图和显式裁决。删除意图保全后，选择保留本地才可发布一次删除；采用远端不应产生额外提交。
- 本机日志位于 D:\Temp\wugan-resolve-16。review24.txt 为上轮审查意见，gate17.log 为首轮 779/779，gate18.log 为补齐恢复入口保护后的全量结果，90 个文件 779/779。写入交接文档后须重跑整仓格式检查。临时路径不可作为其他机器的唯一证据。
- Dot 复审按 dot-review 技能使用原会话 wugan-main-16，传递 compare、精确 SHA、CI 链接和实测边界。若 CI 失败，用 gh run view 加运行编号和 --log-failed 定位。原测试夹具初始向量已修复，不应降低断言。

## 边界和优先复核

新事务的范围是已启用 admission 的普通拉取。fresh、join 和人工裁决仍有各自的持久化恢复入口。旧版非 admission 的裸 Head 流程未切换。IDB 与实际文件系统无法共享数据库事务，必须保留写前计划和写后核验。额外关注重名产生的多步冲突副本、计划中途前沿继续推进、跨纪元和实际移动设备突然退出。上述 48 项不代表穷尽所有操作和故障的笛卡尔积。
