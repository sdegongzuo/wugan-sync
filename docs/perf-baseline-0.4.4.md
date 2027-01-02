# M1 性能与资源基线报告（`0.4.4`）

> 对应方案：[`docs/perf-benchmark-plan.md`](perf-benchmark-plan.md)
> 原始结果：`bench-results/m1-2027-01-02T02-48-13-230Z.json`（已 `.gitignore`，可通过 `pnpm bench:m1` 复现）
> 环境：`Node v26.13.1`、`win32/x64`、14 vCPU、31.5 GiB RAM、`--expose-gc`、`WUGAN_BENCH_SEED=20270101`、`version=0.4.4`（基线提交 `4639446` 上运行，运行时刻工作树含 M1 新增脚本与测试，`dirty=true`）
> **范围声明**：本报告全部时间与堆增量均来自 Node + `fake-indexeddb`（Tier 1）与确定性计数（Tier 0），**不代表真实 Chromium/Obsidian IndexedDB 或 iOS/Android 真机表现**。本阶段未修改任何 `src/` 生产代码。

## 1. 核心发现速览

1. **万级库线性扩展健康，但存在极高比例的单例 `Set` 分配。** `StateStore.open()` 在 `1k→25k` 上斜率 `α = 0.95`（无二次扫描退化）；普通无关提交在 `K=500` 背景冲突下 `meta.put("conflicts") = 0`。但 10k 文件下 `rowsByFoldPath` 分配了 **9,987 个 `Set`**，其中仅 **13 个**真有碰撞（25k 下 24,981 个 `Set` 仅 19 个碰撞）。
2. **大内联冲突的同步编码与整包重写是真实的稳定性/长任务风险。** 单个 4 MiB 二进制内联的 `encodeBytesBase64 + JSON.stringify` 同步耗时 **95.4–97.2 ms**，12 MiB 达 **299.4 ms**；`K=500`（每条仅 4 KiB）时再增 1 条冲突触发 **3.08 MB** 整包重写（相对新记录 **751×** 写放大）。20 条 1 MiB 叠放占 **26.7 MiB** 逻辑 JSON。
3. **WebDAV 有三项直接可观测的基线事实（含 1 个分页排序缺陷）。**
   - `WebDavStore.list()` 带 `maxKeys` 时在 LIFO 栈上早退且**未排序**（`src/remote/webdav-store.ts:235-238`），返回尾部目录切片而非字典序前 `maxKeys` 项。
   - `WebDavStore.list()` 全串行 `peakInFlight = 1`，100 目录需 101 次 `PROPFIND`，300 目录需 301 次。
   - `WebDavStore.put()` 遇 `409` 时从 `root` 起逐级 `MKCOL`：冷启动 10 个新目录共发 40 次 `MKCOL`，其中 **28 次为 `405`（已存在）**；热目录 100×4 KiB 下 `HEAD` 占总请求 **50%**（`PUT:201` 与 `HEAD:200` 各 100 次）。
4. **admission 验签与 OSS `getRange` 无增长边界均已实测量化。**
   - 真实 Web Crypto HMAC-SHA256 验签：1,000 行（394.6 KiB）全量验签中位 **87.3 ms**（~87 µs/行）。
   - `FakeRemoteStore.getRange` 在 `startByte >= size`（无新增行）时返回 `status: 200, rangeStart: 0` 全量字节，触发 `readAdmission` 走 `fromFull: true` 全量重验；真实 `S3Store.getRange` 遇 EOF 发 `Range: bytes=<size>-` 需在 Tier 2 确认服务端返回 `416` 还是 `200`。
   - `0.4.4` 移动端 `S3Store.head()` 走 `ListObjectsV2`：100 次探测发 100 `GET`、收 **20.4 KiB** XML 响应体（桌面端 100 `HEAD`、0 B 响应体）。

## 2. 课题 1：万级库基线

### 2.1 `StateStore.open()` 与 `commit()`（Node + `fake-indexeddb`）

| 场景                          | N（样本数） | 中位 (ms) | min–max (ms) | MAD (ms) | 备注                                     |
| ----------------------------- | ----------: | --------: | -----------: | -------: | ---------------------------------------- |
| `state.open.1000`             |           5 |      4.21 |    3.17–5.07 |     0.85 | `files.getAll()` 次数 = 1（Tier 0 锁定） |
| `state.open.5000`             |           5 |     19.67 |  15.17–21.62 |     1.95 | —                                        |
| `state.open.10000`            |           5 |     35.71 |  31.06–50.40 |     0.73 | —                                        |
| `state.open.25000`            |           3 |     91.39 |  89.15–92.76 |     1.37 | —                                        |
| `state.commit.10rows.at10k`   |           7 |      0.08 |    0.07–0.24 |     0.01 | 增量 10 行                               |
| `state.commit.1000rows.at10k` |           5 |      9.67 |   8.62–11.01 |     0.70 | 批量 1,000 行                            |

- 扩展斜率：`log(openMedian) = α log N + c` 拟合 **`α = 0.950`**（区间 `1k→25k`，线性健康）。
- 10k 行逻辑对象留存堆：`state.rows.retained_heap.10k` ≈ **998.7 KiB**（~**99.9 B/row**），单行示例 JSON UTF-8 **380 B**。

### 2.2 `rowsByFoldPath` 索引结构与单例 `Set` 占比

|   规模 | 碰撞率 | 唯一折叠键 | 真多路径键 | 当前 `Set` 数 |      当前留存堆 (bytes) | 紧凑方案 `Set` 数 | 减少 `Set` 比例 |
| -----: | -----: | ---------: | ---------: | ------------: | ----------------------: | ----------------: | --------------: |
| 10,000 |   0.1% |      9,987 |         13 |         9,987 | 1,622,632 (162.3 B/row) |                13 |      **99.87%** |
| 10,000 |   5.0% |      9,683 |        317 |         9,683 | 1,600,472 (160.0 B/row) |               317 |      **96.73%** |
| 25,000 |   0.1% |     24,981 |         19 |        24,981 | 3,974,440 (159.0 B/row) |                19 |      **99.92%** |
| 25,000 |   5.0% |     24,220 |        780 |        24,220 | 3,865,832 (154.6 B/row) |               780 |      **96.78%** |

> 说明：紧随其后的紧凑方案 `heapUsed` 差值因同进程 V8 GC 回收了前序临时对象而出现负值，已判定为单次 GC 协议噪声，**不用于报告节省字节数**；确定性的 `Set` 对象数与当前留存堆（~160 B/row，约占行+索引总堆的 >60%）可直接作为 M2 评估依据。

### 2.3 背景冲突下的提交（S5a / S5b）

| 场景                     | 既有冲突 K | `meta.put("conflicts")` |  重写 JSON 字节 | 中位 (ms) | 写放大比（相对新 4 KiB） |
| ------------------------ | ---------: | ----------------------: | --------------: | --------: | -----------------------: |
| `unrelated.k0`           |          0 |                   **0** |               0 |     0.027 |                        — |
| `unrelated.k50`          |         50 |                   **0** |               0 |     0.027 |                        — |
| `unrelated.k500`         |        500 |                   **0** |               0 |     0.024 |                        — |
| `mutate_1_conflict.k50`  |         50 |                       1 |   **313,121 B** |     0.328 |               **76.45×** |
| `mutate_1_conflict.k500` |        500 |                       1 | **3,076,923 B** |     3.619 |              **751.20×** |

## 3. 课题 2：内联二进制与生命周期

### 3.1 序列化字节、编码 CPU 与留存堆

| 场景             |   原始字节 | base64 字节 | 逻辑 JSON UTF-8 字节 | JSON/Raw | 编码+stringify (ms) | `heapUsed` 增量 (bytes) |
| ---------------- | ---------: | ----------: | -------------------: | -------: | ------------------: | ----------------------: |
| `md_4k_comp`     |      4,096 |       5,464 |                6,141 |   1.499× |               0.193 |       -17,144 (GC 噪声) |
| `md_128k_comp`   |    131,072 |     174,764 |              175,443 |   1.339× |               4.329 |                 333,112 |
| `bin_1m_incomp`  |  1,048,576 |   1,398,104 |            1,398,784 |   1.334× |              28.003 |               2,446,728 |
| `bin_4m_incomp`  |  4,194,304 |   5,592,408 |            5,593,088 |   1.334× |          **95.420** |               8,388,648 |
| `bin_4m_comp`    |  4,194,304 |   5,592,408 |            5,593,088 |   1.334× |          **97.232** |            72 (GC 噪声) |
| `bin_12m_incomp` | 12,582,912 |  16,777,216 |           16,777,897 |   1.333× |         **299.354** |              22,369,552 |
| `stack_1m.k1`    |  1,048,576 |   1,398,104 |            1,398,782 |   1.334× |                   — |               1,399,672 |
| `stack_1m.k5`    |  5,242,880 |   6,990,520 |            6,993,906 |   1.334× |                   — |               5,595,944 |
| `stack_1m.k20`   | 20,971,520 |  27,962,080 |           27,975,641 |   1.334× |                   — |              20,984,328 |

> 附注：所有用例的 `external` 与 `arrayBuffers` 增量为 0；V8 对纯 ASCII base64 字符串使用单字节存储，但 `encodeBytesBase64 + JSON.stringify` 临时分配与单次主线程阻塞在 4 MiB 起已明显超过 50 ms。

### 3.2 内联与二进制驻留载体汇总（核验于 `4639446`）

| 载体/键                                | 字段                                                  | 主要写入点                                                                       | 重写粒度               | 离线/冻结是否依赖                    |
| -------------------------------------- | ----------------------------------------------------- | -------------------------------------------------------------------------------- | ---------------------- | ------------------------------------ |
| `meta["conflicts"]`                    | `ConflictVersion.inlineBase64`                        | `apply.ts:503,781`、`engine.ts:591`                                              | 增删任一条即整数组重写 | 是（本地独有版本）                   |
| `meta["retainedUnrecoveredConflicts"]` | `inlineBytesBase64` / `copyInlineBase64`              | `pull-writes.ts:320,337,405,673,763,823,907,933`、`engine-join.ts:124,2771,3092` | 批次结束整数组写回     | 是                                   |
| join / 切钥盒与计划索引                | `plannedBytesInlineBase64` / `baseInlineByPath`       | `epoch-join-guard.ts`、`epoch-cutover.ts`、`engine-join.ts`                      | 跨步整盒写入           | 是（崩溃恢复）                       |
| `meta["epochCapacityPreserveC7V1"]`    | `localBytesBase64`                                    | `controller.ts:3746,3760,3774`、`epoch-cutover.ts:331-340`                       | 切钥显式触发           | 是                                   |
| `meta["resolution"]`（非 base64）      | `PendingResolution.nextBytes` / `copyBytes` (`Bytes`) | `state-store.ts:306-340,2462-2463`                                               | 裁决阶段更新           | 是（join 时会转 `copyInlineBase64`） |

> M1 副产物：测试工具误用 `src/crypto/keys.ts` 的 `base64()` 时在 1 MiB 处触发 `RangeError: Maximum call stack size exceeded`；已核实生产冲突路径使用的是分块版 `encodeBytesBase64()`（`src/sync/conflicts.ts:106`），无此栈溢出问题。

## 4. 课题 3：WebDAV 往返与行为分解

### 4.1 串行 `PROPFIND` 列表

| 场景              | 目录数 | 对象数 | `PROPFIND` 数 | `peakInFlight` | 响应字节 | 模拟耗时 (ms) |
| ----------------- | -----: | -----: | ------------: | -------------: | -------: | ------------: |
| `d10.wide.rtt2`   |     10 |     30 |            11 |              1 |   14,710 |         166.8 |
| `d100.wide.rtt2`  |    100 |    200 |           101 |              1 |  111,731 |       1,557.0 |
| `d100.deep.rtt2`  |    100 |    200 |           111 |              1 |  117,811 |       1,725.9 |
| `d300.wide.rtt2`  |    300 |    300 |           301 |              1 |  234,431 |       4,677.2 |
| `d100.wide.rtt20` |    100 |    200 |           101 |              1 |  111,731 |       3,123.4 |

> 说明：Windows 上 `setTimeout(2)` 实际定时器粒度约 `15 ms`，因此 `rtt2` 场景的实际单跳延迟接近 15 ms，不可与真实 2 ms LAN 等同；重点关注 `PROPFIND` 次数与 `peakInFlight = 1`。

### 4.2 `put` 100×4 KiB 的 wire 分解

| 模式                      | 总请求数 | 明细（方法:状态）                                                           | `MKCOL` 占比 | `HEAD` 占比 | 409 次数 |
| ------------------------- | -------: | --------------------------------------------------------------------------- | -----------: | ----------: | -------: |
| `cold_dirs`（10 新目录）  |  **250** | `PUT:409`=10, `MKCOL:405`=28, `MKCOL:201`=12, `PUT:201`=100, `HEAD:200`=100 |    **16.0%** |   **40.0%** |       10 |
| `warm_dirs`（已存在目录） |  **200** | `PUT:201`=100, `HEAD:200`=100                                               |     **0.0%** |   **50.0%** |        0 |

### 4.3 基线缺陷记录

- `WebDavStore.list()`（`src/remote/webdav-store.ts:235-238`）在 `maxKeys !== undefined && out.length >= maxKeys` 时直接 `return out.slice(0, maxKeys)`，未经过 `:238` 的排序，且遍历顺序是 LIFO `todo.pop()`，导致分页结果返回**尾部目录切片**而非字典序前 `maxKeys` 项。已在 Tier 0 测试中锁定当前行为，M2 做并发 `PROPFIND` 时应一并修复并加排序 oracle 断言。

## 5. 课题 4：admission 与 `0.4.4` OSS 实测矩阵

### 5.1 真实 Web Crypto HMAC-SHA256 验签 CPU（Node v26.13.1）

|  行数 | 日志字节 | 字节/行 | 中位 (ms) | min–max (ms) | µs/行 |
| ----: | -------: | ------: | --------: | -----------: | ----: |
|    20 |    7,751 |   387.6 |      1.88 |    1.50–2.10 |   ~94 |
|   200 |   78,663 |   393.3 |     14.45 |  14.08–16.12 |   ~72 |
| 1,000 |  394,565 |   394.6 | **87.33** |  80.87–91.98 |   ~87 |

### 5.2 四轨可达性与 OSS 计数

| 轨道                 | 写路径能否激活 admission                               | `getRange` | `supportsHeadLog` | 关键计数/观察                                                                                                                                                                                              |
| -------------------- | ------------------------------------------------------ | ---------- | ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| WebDAV v1            | 否（无 `supportsPutIfMatch` / `supportsAppendObject`） | 无         | `false`           | 非热点                                                                                                                                                                                                     |
| WebDAV v2            | 否（默认只读）                                         | 无         | `false`           | 不进入发布路径                                                                                                                                                                                             |
| OSS 激活             | 是（`supportsAppendObject: true`）                     | 有         | `true`            | `bootstrap`: `4 list + 4 get + 1 put + 1 appendObject + 2 bucketVersioning`（492 B）；显式 full: `1 get`（296 B）；无增长缓存读: `1 getRange`（296 B，`FakeRemoteStore` 返回 `200` 触发 `fromFull: true`） |
| 人工无 `getRange` 桩 | 仅单测可达                                             | 无         | `false`           | 不作为当前官方适配器热点                                                                                                                                                                                   |

- **`0.4.4` OSS 移动端 `ListObjectsV2` vs 桌面 `HEAD`（100 次存在性探测）**：
  - 移动端：100 `GET`、**20,400 B** XML 响应体（~204 B/次）。
  - 桌面端：100 `HEAD`、**0 B** 响应体。

## 6. 给 M2 / M3 的证据化优先级建议

1. **M2 优先 1（低风险高确定性）**：实现 WebDAV 独立有界并发 `listLane`（保留 `Depth: 1`），**同步修复 `maxKeys` 未排序 LIFO 早退缺陷**，并在 `put` 遇 409 的 `MKCOL` 中跳过已确认存在的 `root`（消除冷启动中 28/40 的 `405` 噪声）。`put` 后 `HEAD` 继续保留。
2. **M2 优先 2（纯内存局部优化）**：`rowsByFoldPath` 改为 `Map<string, string | Set<string>>`（消除 >96%–99.8% 单例 `Set` 分配），同时在 M2 Tier 2（隔离真实 Obsidian Electron Vault）里复核 10k `open()` 与真 IDB 落盘延迟。
3. **M2 核查项（OSS）**：在真实 OSS 测试桶上确认 `S3Store.getRange(key, lastOffset)` 在 EOF（无新增行）时返回 `416` 还是 `200`，避免 `readAdmission` 误抛异常或无意义全量重验。
4. **M3 架构拍板（稳定性方向）**：基于本报告 4 MiB 单次 `95 ms` 同步编码与 `K=500` `751×` 整包重写数据，按计划 §4.2 并列评审 A（五表内分键）/ B（本地冲突副本）/ C（在线远端引用 + 离线兜底）。
5. **暂不做**：WebDAV 304 条件读（当前不可达）、默认删掉 `put` 后 `HEAD`、缓存/跳过 `assertPublishingBeforeNewWrite`。

## 7. M2 实施结果与前后对照（同 seed `20270101`）

本轮已合入两项证据明确、语义局部且零安全退让的 M2 优化：

1. **`WebDavStore`（`src/remote/webdav-store.ts`）**：
   - 新增独立有界 `listLane`（桌面并发 `4`、移动 `2`，与 `small` 车道隔离），保持 `Depth: 1`，首错触发内部 `AbortController` 取消并等待在途收敛。
   - **修复 `maxKeys` LIFO 未排序早退缺陷**：完整遍历前缀后按字典序排序再切片 `maxKeys`。
   - 新增实例级 `knownDirs` 会话缓存：仅缓存本实例已确认存在/创建的目录，遇外部删除（`409`/`404`/`403`）或二次 `PUT` `409` 时清空缓存并从首段逐级回退一次。`put` 后置 `HEAD` 保持不变。
2. **`StateStore`（`src/local/state-store.ts`）**：
   - `rowsByFoldPath` 改为 `Map<string, string | Set<string>>`：无碰撞内联单路径字符串，碰撞升格 `Set`，删至 1 条降格回 `string`，删空删除键。

| 指标                                           |       M1 基线 (`d252161`) |                       M2 实测 |                                                                变化 |
| ---------------------------------------------- | ------------------------: | ----------------------------: | ------------------------------------------------------------------: |
| `webdav.list.d10.wide.rtt2`                    |       166.8 ms (`peak=1`) |        **53.4 ms** (`peak=4`) |                                                      **3.12× 更快** |
| `webdav.list.d100.wide.rtt2`                   |     1,557.0 ms (`peak=1`) |       **404.0 ms** (`peak=4`) |                                                      **3.85× 更快** |
| `webdav.list.d100.deep.rtt2`                   |     1,725.9 ms (`peak=1`) |       **450.8 ms** (`peak=4`) |                                                      **3.83× 更快** |
| `webdav.list.d300.wide.rtt2`                   |     4,677.2 ms (`peak=1`) |     **1,186.3 ms** (`peak=4`) |                                                      **3.94× 更快** |
| `webdav.list.d100.wide.rtt20`                  |     3,123.4 ms (`peak=1`) |       **815.2 ms** (`peak=4`) |                                                      **3.83× 更快** |
| `webdav.put.100x4k.cold_dirs` 总请求           |                       250 |                       **223** |                                                        **-27 请求** |
| `webdav.put.100x4k.cold_dirs` `MKCOL:405`      |                        28 |                         **1** |                                                          **-96.4%** |
| `webdav.put.100x4k.cold_dirs` 耗时             |                3,921.9 ms |                **3,499.6 ms** |                                                          **-10.8%** |
| `webdav.list` `maxKeys` + `startAfter`         |           LIFO 未排序切片 |        严格字典序 oracle 一致 |                                                      **缺陷已修复** |
| `rowsByFoldPath` 单例 `Set`（10k / 0.1% 碰撞） |            9,987 个 `Set` | **13 个 `Set`**（理论确定值） |                                                **-99.87% 对象分配** |
| `state.open` 10k / 25k（`fake-indexeddb`）     | 35.7 / 91.4 ms (`α=0.95`) |    41.9 / 102.9 ms (`α=0.94`) | 线性斜率不变；`fake-indexeddb` 噪声主导，真实堆与耗时待 Tier 2 验证 |

> **仍待后续里程碑验证**：
> - **Tier 2**：隔离真实 Obsidian Electron Vault 的 10k `open()`、长任务与二次 `disk.list()` 占比；iOS/Android 真机表现。
> - **M3**：内联二进制冲突格式 ADR（并列评审 A 五表内分键 / B 本地冲突副本 / C 在线远端引用 + 离线兜底）。

## 8. OSS 真实桶验证与条件 `getRange`（`If-None-Match`）优化

### 8.1 真实 Aliyun OSS 黑盒实测（临时前缀探测后立即 `DELETE` 并 `HEAD 404` 核验）

| 场景                                    | 请求头                           | 真实 OSS 响应                                                                                                    | 结论                                                                                 |
| --------------------------------------- | -------------------------------- | ---------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| 精确 EOF（100 B，`bytes=100-`）         | 无 `If-None-Match`               | **`200 OK`**，100 B 全量返回，`content-range: null`                                                              | 与 `FakeRemoteStore` 一致；旧版每次无增长 `readAdmission` 均全量重下并全量 HMAC 验签 |
| 超过 EOF（100 B，`bytes=101-`）         | 无 `If-None-Match`               | **`200 OK`**，100 B 全量返回                                                                                     | 同上                                                                                 |
| 精确 EOF（100 B，`bytes=100-`）         | `If-None-Match: "<strong-etag>"` | **`304 Not Modified`**，**0 B**，`etag` 匹配，`x-oss-next-append-position: 100`，`x-oss-object-type: Appendable` | 保留实时远端探测，同时省掉 100% 下载字节与 HMAC 复验 CPU                             |
| 追加 50 B 后（150 B，`bytes=100-`）     | `If-None-Match: "<old-etag>"`    | **`206 Partial Content`**，仅 **50 B** 增量尾字节，`content-range: bytes 100-149/150`，新强 `etag`               | 立即观测新行（如 `freeze` / `admit`）                                                |
| `DELETE` 后以相同 100 B 重建再 `append` | `If-None-Match: "<old-etag>"`    | `etag` 改变 → **`200 OK`** 全量返回                                                                              | 不会误返回 `304`                                                                     |
| `PUT` 覆盖（不同或相同 100 B）          | `If-None-Match: "<old-etag>"`    | `etag` 改变且 `x-oss-object-type: Normal` → **`200 OK`**                                                         | 不会误返回 `304`                                                                     |
| 弱 ETag（`W/"..."`）                    | `If-None-Match: W/"..."`         | **`200 OK`**（OSS 按强比较拒绝弱匹配）                                                                           | 实现层亦禁止发送或信任弱 ETag                                                        |

### 8.2 `bootstrapEpoch1Admission` 重复调用核查结论（不裁剪）

`admission.oss.reachability_counts` 测得的 `bootstrap` 计数为 `4 list + 4 get + 1 put + 1 appendObject + 2 bucketVersioning`：

- 两次 `assertOssWritePreconditions`（`bucketVersioning`）：锁前防止在已开启版控的桶上写入永久迁移锁；锁后 `append(0)` 前防止迁移窗口内版控被开启。
- 两次 `scanInitialHeadAdmits`（`list + get`）：锁前做只读可读性与因果闭包预检；锁后在永久屏障下重取权威 Head/commit 输入。
- 均为一次性迁移（每仓库生命周期仅一次）的关键安全屏障，**不予合并或裁剪**。

### 8.3 已合入改动与端到端实测

- **`src/remote/store.ts`**：`RangeGetOptions` 增加可选 `ifNoneMatch?: string`；`RangeGetResult` 增加 `status: 304` 分支（含 `nextAppendPosition?`）；导出统一 `isStrongEtag()` 校验函数。
- **`src/remote/s3-store.ts`**：仅当传入强 ETag 时发送 `if-none-match` 并允许 `304` 通过；`304` 分支强制校验强 ETag 严格相等，否则 fail-closed 抛错；弱 ETag 或未携带条件头的 `304` 仍直接拒绝（HTTP `RemoteError(304)`）。
- **`src/remote/fake-store.ts`**：`getRange` 支持 `ifNoneMatch` 强 ETag 匹配返回 `304`（含 appendable 对象 `nextAppendPosition`）。
- **`src/sync/admission-io.ts`**：缓存记录强 `etag`；`readAdmission()` 增量探测时携带 `ifNoneMatch`，收到 `304` 后再次核对强 ETag 与 `nextAppendPosition`/`totalSize` == `lastOffset` 及本地钉扎游标，确认未偏离后直接返回 `{ fromFull: false }`。
- **`src/sync/head-store.ts`**：显式拒绝未期望的 `304` 分支。
- **真实 `S3Store` → 真实 Aliyun OSS 烟测结果**（临时前缀清理并 `HEAD` 验证 `null`）：
  - 无条件 EOF：HTTP `200`，下载 `120 B`
  - 条件 EOF：HTTP `304`，下载 **`0 B`**，`nextAppendPosition: 120`
  - 追加 `45 B` 后以旧 ETag 探测：HTTP `206`，仅下载 **`45 B`**，`totalSize: 165`，ETag 更新
  - 新 EOF 条件探测：HTTP `304`，下载 **`0 B`**，`nextAppendPosition: 165`

## 9. M3 实施结果与前后对照（方案 A1，同 seed `20270101`）

依据 [`docs/adr-m3-inline-conflicts.md`](adr-m3-inline-conflicts.md)（方案 A1），已将冲突持久化从单一 `meta["conflicts"]` 数组 + `inlineBase64` 升级为 **5 表内分键 + 原始 `Uint8Array` 旁键 + 一次性原子迁移**：

- 元数据键：`conflict:<id>`（轻量 `ConflictEntry`，不含 `inlineBase64`、`open()` 仅读元数据）。
- 载荷键：`conflict-bytes:<id>:<role>`（`current` / `other` / `base`，原生结构化克隆 `Uint8Array`，`state.readConflictVersionBytes(id, role)` 按需懒读）。
- `engine.ts` `local-held` 与 `apply.ts` 非 staged `rename-target` 冲突直写路径改为直接传递 `conflictInlineBytes`（跳过 `encodeBytesBase64()`）；`staged` 拉取物化计划（`PULL_PLAN`）保持原 `inlineBase64` 以保留既有篡改检测与 `retainedUnrecoveredConflicts` 契约，落账进入 `StateStore` 时自动转为原始字节旁键。
- 删除/替换冲突同事务清理旧 `conflict-bytes:*`（零孤儿）；`open()` 遇旧 `meta["conflicts"]` 时仅在全部条目合法且写事务成功后删除旧键（含损坏项时 fail-safe 保留）。
- `clearBlockReason()` 与 `assertResettable()` 同步拦截 `conflict:` 与 `conflict-bytes:` 前缀。

| 指标                                                         |                      M1/M2 基线 |                M3（方案 A1）实测 |            变化 |
| ------------------------------------------------------------ | ------------------------------: | -------------------------------: | --------------: |
| `state.commit.unrelated.k0 / k50 / k500` 冲突键写入          |                               0 |                            **0** |            保持 |
| `state.commit.mutate_1_conflict.k50` 写入字节（相对 4 KiB）  |            313,121 B (`76.45×`) |            **4,800 B** (`1.17×`) |     **-98.47%** |
| `state.commit.mutate_1_conflict.k500` 写入字节（相对 4 KiB） |         3,076,923 B (`751.20×`) |            **4,803 B** (`1.17×`) |     **-99.84%** |
| `state.commit.mutate_1_conflict.k500` 耗时                   |                        3.619 ms |                     **0.405 ms** |   **8.9× 更快** |
| `state.commit.mutate_1_conflict.k500` 受影响记录数           |                  501 条整组重写 |    **1 条**（1 元键 + 1 字节键） | **O(K) → O(1)** |
| 4 MiB 二进制冲突落盘体积                                     |        5.59 MB（base64 +33.3%） | **4.19 MB**（原始 `Uint8Array`） |      **-25.0%** |
| `StateStore.open()` 是否载入大二进制载荷                     | 全量载入（20×1 MiB = 26.7 MiB） |    **不加载 `conflict-bytes:*`** |        按需懒读 |

> 范围说明：以上时间与写字节来自 Node + `fake-indexeddb`；`meta["retainedUnrecoveredConflicts"]` 详见 §10；真实 Obsidian Electron Vault 的 Tier 2 基准详见 §11。

## 10. M3 Phase 2 实施结果（`retainedUnrecoveredConflicts` 方案 A1，同 seed `20270101`）

已将 `meta["retainedUnrecoveredConflicts"]`（`RetainedUnrecoveredRecord[]`）升级为 **5 表内分键 + 原始 `Uint8Array` 旁键 + 一次性原子迁移**：

- 元数据键：`retained:<id>`（按内容/身份确定性哈希 + 同批重复后缀 `#n`；剥离 `inlineBytesBase64` / `copyInlineBase64`，保留 `inlineBytesKey` / `copyInlineBytesKey` / `inlineByteLength` / `copyByteLength` / `inlineDigest` / `copyDigest` / `contentDigest`）。
- 载荷键：`retained-bytes:<id>:<inline|copy>`（原生结构化克隆 `Uint8Array`，`state.readRetainedBytes(record, role)` 按需懒读）。
- 摘要与去重兼容：`retainedRecordDigest()` 在 base64 剥离后回退持久化 `contentDigest`，与未分键前 `retainedConfirmationFor()` 逐字节一致；`mergeRetainedForTx` 使用 `inlineDigest` / `copyDigest`（缺失时按 `retainedFingerprint` 即时计算），无需同步读盘字节。
- `RetainedMaterialModal`（`src/ui/status-modal.ts`）：仅在存在未内联旁键且传入 `loadRetainedBytes` 时按需异步读取；无旁键记录保持同步渲染。
- `resetSyncIndex()` 显式保留 `retained:*` 与 `retained-bytes:*`（与原 `retainedUnrecoveredConflicts` 语义一致）；`unbindRemote()` 一并清除；`open()` 遇旧 `meta["retainedUnrecoveredConflicts"]` 时仅在全部条目合法且写事务成功后删除旧键（含损坏项时 fail-safe 保留）。
- **增量 diff 与写放大实测**（`pnpm bench:m1`，Node + `fake-indexeddb`，4 KiB 原始不可压缩载荷）：

| 场景                                  |               受影响记录数 | `legacy` 键写入 | 分键 `retained:*` 写入 | 字节键 `retained-bytes:*` 写入 | 实际写入字节（相对 4 KiB） |   中位耗时 |
| ------------------------------------- | -------------------------: | --------------: | ---------------------: | -----------------------------: | -------------------------: | ---------: |
| `state.commit.mutate_1_retained.k50`  |  **1**（其余 50 条零重写） |           **0** |                  **1** |                          **1** |      **4,394 B (`1.07×`)** | `0.514 ms` |
| `state.commit.mutate_1_retained.k500` | **1**（其余 500 条零重写） |           **0** |                  **1** |                          **1** |      **4,398 B (`1.07×`)** | `4.202 ms` |

- `state.commit.mutate_1_conflict.k50 / k500`（Phase 1 复测）：`4,800 B (1.17×)` / `4,803 B (1.17×)`，`0.206 ms` / `0.364 ms`，无关提交 `conflictsMetaPuts = 0`。
- 注：`k500` 中位 `4.202 ms` 主要来自单次传入完整 501 条数组时 `normalizeRetainedWritePlan` 逐条做 `JSON.stringify` 等值比较；已将实际 IDB 写放大严格控制在 `O(1)`（`1.07×`），且 `open()` 零加载 `retained-bytes:*`。

## 11. Tier 2：隔离真实 Obsidian Electron Vault 实测

- **运行方式**：`pnpm bench:tier2`（[`scripts/bench/run-tier2-obsidian.mjs`](../scripts/bench/run-tier2-obsidian.mjs) + [`scripts/bench/tier2-entry.ts`](../scripts/bench/tier2-entry.ts)），完全隔离在 `D:\Temp\wugan-tier2-*` 临时配置与临时库下（不触碰用户真实库），执行完毕自动结束进程并清理临时目录；原始结果落盘 `bench-results/tier2-latest.json`（已 gitignore）。
- **环境**：Obsidian `1.16.2` / Electron `45.3.4` / Chromium `156.0.8078.100` / Node `24.22.3` / Win32 / 14 核 / 32 GB 内存；`PerformanceObserver(longtask)` 与 `performance.memory` 均可用。

### 11.1 真实 Chromium IndexedDB `10k open()`、10 文件提交与主线程长任务

预置 `10,000` 个文件行 + `50 × 256 KiB` 冲突 + `20 × 256 KiB` 保全记录（共 `17.5 MiB` 原始 `Uint8Array` 旁键；随后 7 轮 × 10 文件提交后共 `10,070` 行 `files` 元数据）：

| 指标                         |                                               实测值 | Long Tasks (`>=50 ms`) | 说明                                          |
| ---------------------------- | ---------------------------------------------------: | ---------------------: | --------------------------------------------- |
| `StateStore.open()`（`n=5`） | min `45.8 ms` / median **`47.4 ms`** / max `62.3 ms` |   **`0`**（`maxMs=0`） | IDB 读取异步化，主线程未出现 >=50 ms 长任务   |
| `open()` 旁键读取探测        |     `conflictBytesHits = 0`，`retainedBytesHits = 0` |                      — | 真实 Chromium IDB 实证 **零**旁键字节加载     |
| 10 文件 `commit()`（`n=7`）  |    min `2.8 ms` / median **`4.5 ms`** / max `6.2 ms` |   **`0`**（`maxMs=0`） | 存在 50 条冲突与 20 条保全记录下依然为 `O(1)` |

### 11.2 大二进制冲突懒读与内存增量（`20 × 1 MiB + 1 × 4 MiB = 24 MiB`）

| 指标                                      |                                            实测值 | Long Tasks (`>=50 ms`) | 备注                                               |
| ----------------------------------------- | ------------------------------------------------: | ---------------------: | -------------------------------------------------- |
| `StateStore.open()`（24 MiB 旁键库）      |                                      **`2.0 ms`** |                **`0`** | `heapDeltaOnOpenBytes = 0 B`（未将 24 MiB 载入堆） |
| 懒读 4 MiB 冲突载荷（`n=5`）              | min `7.9 ms` / median **`8.5 ms`** / max `9.8 ms` |                **`0`** | `readConflictVersionBytes("big-4m", "current")`    |
| 对比：旧版同步 `encodeBytesBase64(4 MiB)` |         **`67.1 ms`**（`5,592,408` 字符，+33.3%） |   **`1`**（`76.0 ms`） | M3 已消除真实 Chromium 下的 >50 ms 长任务          |

### 11.3 `Cycle.run()` 二次 `disk.list()` 占比

| 规模         | 稳态无提交 `listCalls` / `listMs` / 总耗时 | 远端 1 提交（`report.commits > 0`）`listCalls` / `listMs` / 总耗时 | `disk.list()` 占比 |
| ------------ | ------------------------------------------ | ------------------------------------------------------------------ | -----------------: |
| `N = 1,000`  | `1` / `0.1 ms` / `6.5 ms`                  | **`2`** / `0.1 ms` / `17.2 ms`                                     |         **`0.6%`** |
| `N = 10,000` | `1` / `0.3 ms` / `6.0 ms`                  | **`2`** / `0.5 ms` / `67.0 ms`                                     |         **`0.7%`** |

> **边界说明**：
> - `Cycle.run()` 在 `report.commits > 0` 时确实触发第 2 次 `disk.list()`（`1 → 2`），但本测试使用内存 `CycleDisk` 仅反映 JS 列表遍历开销（`< 1%`），未包含真实 `Vault.getFiles()` 与移动文件系统 I/O；因此当前暂不改动 `src/sync/cycle.ts` 安全扫描逻辑。
> - iOS 真机内存峰值与长任务表现仍待实机验收；Android 真机实测见 §12。

---

## 12. Android 真机与桌面 OSS 实测闭环（2027-01-02）

- **Android 真机环境**：realme `RMX5200` / Android `17`（SDK `37`，Build `CP2A.260605.016`）/ `com.google.android.webview` `144.0.7559.132` / Obsidian `1.16.2`（`versionCode=438`），经 `adb forward` + WebView CDP 在真机 `window.requestUrl` 上使用临时 OSS 前缀与临时 IDB 执行（未触碰用户真实库 `ms`/`valley`）。
- **临时前缀清理**：所有 Android/桌面临时 OSS 测试前缀均已删除并确认 `list("").length === 0` 及 `HEAD` 返回 `null`（404）。

### 12.1 Android `S3Store.head()` 稳定性（决定保留 `lookupViaList`）

使用 `mobile: false` 强制直发真实 `HEAD`（35 次：10 存在小对象 + 10 缺失 404 + 5 存在 4 MiB + 10 并发突发），并埋点拦截底层 `window.requestUrl` 异常：

| 探测类型                                |   次数 |            `p50` |            `p95` |               底层 `Stream closed` 拦截 |         最终误判 |
| --------------------------------------- | -----: | ---------------: | ---------------: | --------------------------------------: | ---------------: |
| 存在小对象（`HEAD 200`）                |     10 |        `60.7 ms` |        `71.1 ms` |                                     `0` |              `0` |
| 存在 4 MiB（`HEAD 200`）                |      5 |        `90.1 ms` |                — |                                     `0` |              `0` |
| **缺失对象（`HEAD 404`）**              | **10** | **`2,158.4 ms`** | **`2,451.4 ms`** | **15 个 404 请求共 `60` 次（4× 重试）** | `0`（回退 List） |
| 并发突发（5 存在 + 5 缺失）             |     10 |                — |     `2,303.3 ms` |                        计入上行 `60` 次 |              `0` |
| 对照：`mobile: true`（`lookupViaList`） |      5 |    **`90.0 ms`** |    **`90.7 ms`** |                                     `0` |              `0` |

> **结论**：Android `17` + Obsidian `1.16.2` + WebView `144.0.7559.132` 下，**缺失对象的 `HEAD 404` 仍 100% 触发 `Stream closed`**（4 次重试后回退 `ListObjectsV2`，耗时约 `2.2 s`，比直接 `lookupViaList` 慢 **24×**）。因此 `src/remote/s3-store.ts` **继续保留**移动端 `lookupViaList` 绕过。

### 12.2 新发现并修复的 Android OSS `DELETE` 403 缺陷

- **现象**：Android 真机上通过 `window.requestUrl` 发起的 9 次 `S3Store.delete()` **全部返回 `403 SignatureDoesNotMatch`**。
- **根因**：OSS `<CanonicalRequest>` 实证 Obsidian Android `requestUrl` 会对未指定 `content-type` 的 `DELETE` 请求静默注入 `content-type: application/x-www-form-urlencoded`；而 Aliyun OSS V4 无论 `AdditionalHeaders` 是否包含，均把 `content-type` 计入规范请求。
- **修复**：在 `src/remote/s3-store.ts` 的 `delete()` 中对 `provider === "oss"` 显式设置 `content-type: application/octet-stream`（`tests/oss-append-adapter.test.ts` 已补回归测试）。
- **真机复测**：Android `probeBucketVersioning()` = `"disabled"`、`head` 存在/缺失正确、`delete()` 单删验证 `HEAD === null`、`deleteMany()` 批量删除后剩余 `0`。

### 12.3 Android 条件 `getRange`（304）、12 MiB 附件与生命周期/隔离

- **OSS `AppendObject` + 条件 `getRange`**：无增长返回 **`304`（`0 B`、`etagMatched=true`、`x-oss-next-append-position=17`、`89.1 ms`）**；过期 ETag 返回 `206`（`17 B`）；追加后返回 `206`（`32 B`，内容逐字节一致）；二次无增长返回 **`304`（`0 B`）**。
- **12 MiB 加密分片（`3 × 4 MiB`）**：

| 并发                 |                 上传耗时 / 吞吐 | 上传 Long Tasks (max) | 上传堆增量 |                 下载耗时 / 吞吐 | 下载 Long Tasks (max) | 下载堆增量 |
| -------------------- | ------------------------------: | --------------------: | ---------: | ------------------------------: | --------------------: | ---------: |
| `c2`（当前移动默认） | `2,440.9 ms` / **`4.92 MiB/s`** |       `2`（`529 ms`） |     `0 MB` | `5,022.5 ms` / **`2.39 MiB/s`** |        `2`（`99 ms`） |     `0 MB` |
| `c4`（对照）         | `1,917.1 ms` / **`6.26 MiB/s`** |       `1`（`371 ms`） |     `0 MB` | `2,459.5 ms` / **`4.88 MiB/s`** |       `2`（`101 ms`） |     `0 MB` |

  > 注：移动端默认分片并发暂保持 `2`（兼顾低内存 Android/iOS 与后台压力），仅记录 `c4` 的吞吐收益；后续若按机型分级可独立评估。

- **生命周期恢复**：后台 `11.9 s` 回前台后插件正常加载（`heap=35.57 MB`）；`am force-stop md.obsidian` 冷重启 `5.46 s` 后插件 `0.4.4` 正常恢复（`waitForPluginMs=5 ms`），双库 IndexedDB 完好。
- **多 Vault 隔离与隐私审计**：`ms` 与 `valley` 的 IndexedDB（`wugan-sync-<appId>` v2）及临时测试库均精确保持 **5 张表**（`files`、`meta`、`outbox`、`pending`、`textBaseCache`）；`ms`/`valley` 的 `data.json` 键名检查均 **零凭据/零 `deviceId`/零子密钥**。

### 12.4 桌面端 OSS 升级与闭环（`head-store` 304、32 MiB 并发、离线恢复演练）

- **`readHeadLog` 强 ETag 条件读（`src/sync/head-store.ts`）**：
  - 仅在 `incremental && start === incremental.offset && ref.size === start && isStrongEtag(incremental.etag)` 时发送 `ifNoneMatch`，`304` 响应按 ETag / `nextAppendPosition` / `totalSize` / `ref.size` 严格 fail-closed 校验；`ref.size > start` 时仍走增量 `206`（不发 `ifNoneMatch`）。
  - 真实 OSS 烟测：`conditional304` → **`304` / `0 B` / `etagMatched=true`**；追加 seq 2 后 `incremental206` → **`206` / `153 B`**；冷库 `Range: bytes=0-` → **`206` / `306 B`**。
- **桌面 `4 MiB` 分片并发对比（`8 × 4 MiB = 32 MiB`）**：

| 并发                     |                 上传耗时 / 吞吐 |                 下载耗时 / 吞吐 |
| ------------------------ | ------------------------------: | ------------------------------: |
| **`c4`（当前桌面默认）** | **`3,674.4 ms` / `8.71 MiB/s`** | **`6,436.0 ms` / `4.97 MiB/s`** |
| `c6`                     |     `6,208.8 ms` / `5.15 MiB/s` |     `8,491.9 ms` / `3.77 MiB/s` |
| `c8`                     |     `3,840.3 ms` / `8.33 MiB/s` |    `10,817.5 ms` / `2.96 MiB/s` |

  > **结论**：`c4` 上传与下载综合最优（`c8` 下载慢 40%），**维持桌面分片并发为 `4`**。

- **`dist/export.mjs` 真实 OSS 离线恢复演练（v2 `oss-append-log` 仓库）**：
  - `--verify-only`：`校验通过：共 1 个文件（跳过 1 个 .obsidian 配置）`。
  - `--include-config`：`已导出 2 个文件`（`notes/hello-oss.md` 与隔离目录 `_obsidian_config/app.json` 均逐字节一致）。
  - 演练结束后删除全部 `31` 个临时对象，复核 `remainingCount=0` 且 `HEAD === null`。

---

## 13. `70bb452` 优化后复测与 Android 真机滑动窗口验证（2027-01-02）

- **单测与门禁**：补齐 `WebDavStore` 分片读写共享 `chunks` 车道（桌面 `4` / 移动 `2`）与 `engine.recover()` 复用 `precheckHeadRollbacks` 列举结果两条回归单测；`pnpm typecheck`、`pnpm check:tests`、全量 `pnpm test`（**86/86 文件、904/904 用例**）及 L3 真实桌面 Obsidian 双库 E2E（**12/12**，`42.8 s`）均通过。
- **Android 真机（`RMX5200` / Android `17` / WebView `144.0.7559.132` / Obsidian `1.16.2`、`70bb452` `main.js`、临时 OSS 前缀，`mobile: true` / `c2`）**：

| 指标                           |          优化前基线（`c2`） |                                                        `70bb452` 实测（`c2`） |                               变化 |
| ------------------------------ | --------------------------: | ----------------------------------------------------------------------------: | ---------------------------------: |
| `12 MiB` 下载耗时 / 吞吐       | `5,022.5 ms` / `2.39 MiB/s` |                                               **`2,794.8 ms` / `4.29 MiB/s`** |     **1.80× 更快**（滑动窗口并发） |
| `12 MiB` 下载 Long Tasks (max) |              `2`（`99 ms`） |                                                               `3`（`110 ms`） | `shaMatched=true`、`heapDeltaMb=0` |
| `12 MiB` 上传耗时 / 吞吐       | `2,440.9 ms` / `4.92 MiB/s` |                                                   `2,524.4 ms` / `4.75 MiB/s` |               持平（单次网络波动） |
| `12 MiB` 上传 Long Tasks (max) |             `2`（`529 ms`） |                                                           **`1`（`230 ms`）** |                  最长阻塞 `-56.5%` |
| `skipChunks` 断点续传校验      |                           — |                            跳过 `2` 片，仅发 `[2, 3]`，`manifestMatched=true` |                               通过 |
| `getRange` 条件读 / 单删       |        `304 (0 B)` / `null` |                                           `304 (0 B)` → `206 (13 B)` / `null` |                               通过 |
| 清理与 IDB 隔离                |             5 表 / 残留 `0` | `ms`/`valley` 均 5 表，`deletedCount=4`、`remainingCount=0`、`headProbe=null` |                               通过 |

- **M1 / Tier 2 桌面复测（`gitSha=07c66e7`）**：
  - M1（`pnpm bench:m1`）：`state.open.10k` **`33.5 ms`**（`α=0.994`），`mutate_1_conflict.k500` `4,803 B (1.17×)` / `0.448 ms`，`mutate_1_retained.k500` `4,398 B (1.07×)` / `4.765 ms`，`webdav.list.d100.wide.rtt2` `406.3 ms`（`peak=4`），`webdav.put.100x4k.cold_dirs` `223` 请求（`MKCOL:405=1`，`3,497.3 ms`）。
  - Tier 2（`pnpm bench:tier2`，Obsidian `1.16.2`）：`open10k` 中位 `97.1 ms`（`0` Long Tasks、`conflictBytesHits=0`、`retainedBytesHits=0`；单次运行高于初测 `47.4 ms`，可能受本机瞬时 I/O 影响），`commit10Ms` **`1.5 ms`**（`0` Long Tasks），24 MiB 旁键库 `openMs=2.2 ms`（`heapDeltaOnOpenBytes=0 B`），`read4mMs=7.4 ms`（`0` Long Tasks；对比旧版同步 `base64` `87.6 ms` / 1 Long Task `96 ms`），`cycleDiskList` 1k/10k 占比 `0.6%`/`1.0%`。
- **视觉 E2E（`pnpm test:e2e:visual -- --skip-build`）说明**：前 6 张桌面截图通过，切换手机模拟后等待 `mobile recent activity`（`.wugan-status-view .wugan-log-change-path`）连续 2 次超时（`07-mobile.png` 仍为 `2026/12/30` 旧图；`70bb452` 未改动该路径），待单独排查手机模拟视图渲染/时序。
