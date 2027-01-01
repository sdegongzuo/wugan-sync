# 认证状态与冲突裁决重构交接

最新交接见 [拉取事务与验收交接](pull-recovery-handoff.md)。

## 从这里恢复

起点为 main 的 2080479db49c963bf9c40378d0f1caf12b0043a4。第 15 轮 Dot 静态审查未通过，CI 53036835786 通过。原报告在本机 D:\dev\wugan-dot-review-round15.txt。本页记录执行进度，协议以 [设计文档第 16.1 节](design.md) 为准。

接手时先看 git status、git log 和本页末尾记录，保留工作区未提交改动。先跑对应回归，再继续首个未完成项。用户已要求修复并交 Dot 复审至通过。仅送审本项目代码及 CI，不发版、不操作真实用户桶。每次记录目标 SHA、CI、Dot 结论及未验证范围。不要因本地全绿或 Dot 尚未回复而标记通过。

## 需要证明的四条路径

| 编号 | 在真实同步引擎中构造                                                                 | 验收观察点                                                                                                   |
| ---- | ------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------ |
| P0-1 | A/B 同步 V1，B 离线改 V2，A 删除，B 拉取跳过删除且无冲突记录，再从单文件菜单采用最新 | 不得写回 V1。未明确授权删除时保留 V2 并拒绝。检查快照及 E1→E2 冻结根不能复活 V1                              |
| P1-1 | a、z 并发写不同二进制，a 时间较晚，形成普通 converged 冲突                           | 采用最新不因本地选择与认证树顺序不同而永久失败。核对磁盘、认证行、冲突和重复拉取                             |
| P1-2 | 跨纪元 retained 保留 C，另两端并发写 D/E，完整确认后采用远端                         | 清记录前核验所有并发版本已收敛。不能安全发布时保留记录并拒绝。单版本不新增提交                               |
| P1-3 | 确认后在 pending、候选冻结、准入回执、本地落账处中断，再编辑或删除本地文件           | 新发布前验证授权时的文件内容。已发送只核验原候选，不能重复发布或覆盖后续编辑。检查远端写入次数和本地恢复状态 |

## 实施顺序与约束

1. 在 tests/dot-review-round14.test.ts 现有多设备夹具上补失败用例，记录基线结果。
2. 对齐 epoch-root、snapshot-manager、epoch-cutover 的认证前沿和基线来源。E1 完整历史从空树重放。证据不足时拒绝，不以本地缓存替代认证结果。
3. 合并 conflicts 的单文件、普通冲突和 retained 采用远端流程。先固定路径、授权种类、前沿、磁盘摘要，再做必要的收敛提交、准入核验、磁盘写入和清账。历史授权保持互斥，保留 held 写保护和编辑器保护。核对 engine、apply、outbox 的调用与恢复入口。
4. 更新设计文档及回归，执行 pnpm typecheck && pnpm check && pnpm test && pnpm build。推送精确提交并核验 GitHub CI。按 dot-review 技能提交对比链接及逐项证据。新反例先复现再修复，直到明确签字。代码签字与真实 OSS、设备验收分别记录。

## 进度

- 已将 fix/audit-findings 三个提交合并到 main（0b2ead8），保留保全、附件和进度逻辑。只在 main 继续。旧临时合并 33df93c 未作为基线。
- 第 16 轮新增 7 个用例，原代码失败 5 个，覆盖全部四个反例。修复后两组专项 17 个用例通过。又加入陈旧快照跨纪元和附件入口检查。首轮全量 733/734，唯一失败为导出测试复用旧 dist，改为临时构建后该文件 3/3。
- 交接检查点为第 16 轮合并后完整门禁与 Dot 对应 SHA 复审。日志目录 D:\Temp\wugan-resolve-16。未收到明确通过前继续处理，真实 OSS 和设备未验收。
- 第 16 轮审查目标 5eedc79（生产代码 afa2d2d）。本地 736/736，CI 53064675157 在调度测试失败，已改为明确等待 replay 进入。Dot 未签字，报告见 D:\Temp\wugan-resolve-16\review16b.txt。
- 第 17 轮已复现并修复旧快照导入、释放前云端副本损坏、冻结后授权丢失、移动端超限附件和扫码关闭回调。验收包含空库拉取与 restoreFiles、E1→E2→E3、四种附件故障、CommitUploaded 断电后冻结与重新开放、扫码解密中关闭再打开。未提交的复审结果请在同一 Dot 会话按 git rev-parse HEAD 匹配，CI 用 gh run list --branch main 核对。
- 第 17 轮 61aa910 本地 743/743。Dot 关闭两项 P0，尚有两个附件 P1，见 D:\Temp\wugan-resolve-16\review17.txt。第 18 轮统一缺盘判定并区分释放意图和结果。新增六例专项覆盖超限和忽略目标真实 rename、落账断电、按需下载、释放后重建跨纪元 join，以及正常周期内重建、删除前后中断与守卫拒绝。旧版五例失败，修复后六例通过。全量结果见 gate6.log，按当前 main 的 SHA 查 CI 和 Dot 结论。
- 第 18 轮 e10f4f1 本地 749/749，Dot 确认原反例关闭，另报并发删除 P0 和策略变化 P1（review18.txt）。第 19 轮三台 E2 设备复现冷启动多一次 admit。统一删除生效条件和认证树唯一修改判断，放宽范围后复用 fresh 日志物化。两种设备排序、分批拉取及双断电专项从 0/4 到 4/4，检查 gate7.log 和本次 SHA 的 CI、Dot 结论。
- 第 19 轮 972c53e 本地 753/753，原 P0 和 P1 已关闭。第 20 轮处理 review19.txt 的同摘要重新发布并发删除，两个设备排序从 0/2 到 2/2。统一 versionCovered 与摘要判定。真实 pushResolution 后并发删除，验证一次与分批拉取、已释放与盘面存在、双方写者回拉、冷启动、零额外提交、快照、E3 切钥和新设备读回。全量见 gate8.log，按 main 精确 SHA 查 CI 和 Dot。
- 第 20 轮 1ac41ba 同摘要单写反例关闭。本地 754/755，批量删除测试夹具仅设置 seed:1 行未设置对应 seen，第 21 轮补齐初始向量，保留 256+4 分批和清空逻辑行断言。review20.txt 报部分删除遗漏其他并发写入。新增 admission-effects 在增量存在并发时读取固定前沿的完整认证树，保留存活行和多版本冲突。六设备两种排序 × 同/异内容，旧版 3/4 失败，修复后 4/4 通过，覆盖中间冲突、冷启动、已释放、恢复、快照与新根。最后一版全量见 gate10.log，按 main SHA 查 CI 和 Dot。
- 第 21 轮 1036319 本地 759/759，Dot 确认双写入部分删除已关闭。review21.txt 所列三写两删旧版残留 1 或 2 条冲突；另复现纯删除无存活行仍有冲突。第 22 轮用完整存活身份对账，覆盖同批、分批、逆序、同异内容、seen 落账前后断电、重开、快照及切钥，三例均通过。完整门禁见 gate11.log，签字按当前 SHA 核验。
- 第 22 轮 8b338dc 本地 762/762，CI 53070298753 成功。review22.txt 的混合前缀反例两种顺序均复现。第 23 轮以认证存活版本制定物化计划并核验结果，覆盖正常设备、提交前后断电、已释放、写入前及写入后新编辑、后续编辑和 fresh 对照。新增 tests/admission-partitions.test.ts，四组五事件历史各跑全部 16 种分批 × 普通或已释放。每次消费同时比较手工推导存活集、完整认证树、行、盘面、冲突身份与数量、seen。额外抓出两组反向重复冲突后修复，128 条组合通过。最终门禁见 gate13.log，签字按 main 精确 SHA 核验。
- 第 23 轮 0140bb8 本地 768/768，Dot 关闭混合前缀 P0，review23.txt 报写后删除被重试撤销。第 24 轮引入存活行写前计划。旧版四例均复活文件；修后七种状态通过，真实关闭重开 fake-indexeddb、重复拉取与冷启动，显式 keep-local 删除和 take-remote 读回分别核验，连同混合前缀共 9/9。最终全量见 gate15.log，按 main 的 SHA 核对 CI 与复审结论。
- 第 24 轮 223bafc 本地 775/775，[CI 53072507610](https://github.com/sdegongzuo/wugan-sync/actions/runs/53072507610) 成功。Dot 关闭并发存活行删除恢复反例，普通因果快进仍缺保护。第 25 轮将专用写入计划替换为普通 admission 拉取与并发存活行共用的 PullWrites，增加 48 个普通恢复组合，见交接文档。
- 第 25 轮 3b35a2f（文档修正 3474742，[CI 53074000793](https://github.com/sdegongzuo/wugan-sync/actions/runs/53074000793) 成功）关闭上轮 P1；review25.txt 报跨纪元接管 P0（`PULL_PLAN` 内唯一未上传冲突字节在 `commitEpochJoin` 中随旧计划删除丢失）。第 26 轮 7964596 本地 91/91 文件、802/802 通过，[CI 53075818931](https://github.com/sdegongzuo/wugan-sync/actions/runs/53075818931) 成功（`pnpm build` 与 `pnpm build:export` 均通过），在 `src/sync/pull-writes.ts` 新增 `takeoverPullPlanForJoin` 并在 `engine-join.ts` 单事务原子接管全部唯一材料、修复 `completeEpochJoin` 按 `rawEntries` 覆盖不丢弃 `unresolvedConflictsRaw`、补齐 `state-store.ts` 阻断 `PULL_PLAN`/`PULL_CURSOR`、同纪元恢复保留 `step.merged`/`pending`，并修复 `reconcileLiveVersions` 大小写碰撞 `pending rename` 误报。
- 第 26 轮 7964596 关闭 `rename-target` P0；Dot 指出同一接管契约的剩余 P0（`M == R` 且未开始写盘时临时 `held` 缺乏持久记录，join 完成后冷启动 `Cycle` 将旧 `L` 误推覆盖 `M`）。第 27 轮建立「逐路径终态不变量」并收拢单一守卫：`assertDurableHeldPaths` 上移到 `src/sync/epoch-join-guard.ts`，同时守卫同纪元 `pull-writes.ts` 清除 `PULL_PLAN`/`PULL_CURSOR`（修复多路径 `batch.pending` 只记 `touched[0]` 漏保全）与跨纪元 `engine-join.ts` 的 `commitEpochJoin`/`completeEpochJoin`（顺带抓出并修复 `effectiveOldPending` `rename` 副路径 `op.from` 缺少独立持久保全及主路径优先读自身字节）；`takeoverPullPlanForJoin` 在 `M == R` 时按盘面分流收敛 / 受守卫 `clean-align` / 持久保全。补齐 10 组 `M == R` / `M != R` 终态矩阵（`tests/pull-plan-cross-epoch.test.ts` 共 33 例）与 `tests/sync-terminal-invariants.test.ts`（12 例固定种子终态不变量模型套件，验证材料守恒、无空壳 `held`、冷启动双轮 `Cycle` 幂等不回退、E3→E4 切钥及显式裁决闭环），见交接文档。
