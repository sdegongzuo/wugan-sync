# 阿里云 OSS 配置引导

本文档说明如何为 Wugan Sync（无感同步）准备阿里云 OSS 存储并完成插件配置。建议先在独立测试库中验证，并保留一份离线备份。

## 1. 准备工作

- 一个阿里云账号，以及开通对象存储 OSS 的权限。
- Obsidian 已安装并启用 Wugan Sync。
- 每台设备各自准备 AccessKey，插件不会在设备之间同步凭据。

## 2. 创建 Bucket

在 [OSS 控制台](https://oss.console.aliyun.com/) 选择 **Bucket 列表 → 创建 Bucket**：

| 项目         | 建议                                                                             |
| ------------ | -------------------------------------------------------------------------------- |
| Bucket 名称  | 全局唯一，仅小写字母、数字、短横线和点，且以字母或数字开头。例如 `my-wugan-sync` |
| 地域         | 选择离你常用设备近的地域，例如华东1（杭州），并记下地域 ID `cn-hangzhou`         |
| 存储类型     | 标准存储                                                                         |
| 读写权限     | 私有                                                                             |
| 阻止公共访问 | 开启                                                                             |
| 版本控制     | 必须保持未开启，已暂停也不符合要求                                               |

> **请在 OSS 控制台核对版本控制状态。** [阿里云 PutObject 文档](https://help.aliyun.com/zh/oss/developer-reference/putobject)说明，已开启或已暂停版本控制的桶会忽略 `x-oss-forbid-overwrite`，多设备同时初始化时可能互相覆盖。测试连接会尝试检测，查询失败时需手动核实。新建仓库请使用从未开启版本控制的桶。已有仓库请先备份，避免多端同时初始化，勿直接删除原桶或切换到空桶。

创建完成后记录两项信息：

- **Bucket 名称**：`my-wugan-sync`
- **外网访问 Endpoint**：形如 `https://oss-cn-hangzhou.aliyuncs.com`，**不要**包含 Bucket 名称或路径。

> 建议为新插件使用单独的 Bucket，或至少使用独立的目录前缀。首次连接要求目标位置为空，旧 remotely-save 等插件的数据不要混用同一前缀。

常见地域对应关系：

| 地域          | region           | Endpoint                                  |
| ------------- | ---------------- | ----------------------------------------- |
| 华东1（杭州） | `cn-hangzhou`    | `https://oss-cn-hangzhou.aliyuncs.com`    |
| 华东2（上海） | `cn-shanghai`    | `https://oss-cn-shanghai.aliyuncs.com`    |
| 华北2（北京） | `cn-beijing`     | `https://oss-cn-beijing.aliyuncs.com`     |
| 华南1（深圳） | `cn-shenzhen`    | `https://oss-cn-shenzhen.aliyuncs.com`    |
| 西南1（成都） | `cn-chengdu`     | `https://oss-cn-chengdu.aliyuncs.com`     |
| 中国香港      | `cn-hongkong`    | `https://oss-cn-hongkong.aliyuncs.com`    |
| 新加坡        | `ap-southeast-1` | `https://oss-ap-southeast-1.aliyuncs.com` |

以控制台显示的 **外网 Endpoint** 为准。

## 3. 创建 RAM 用户与最小权限

不要使用主账号的 AccessKey。进入 **RAM 访问控制 → 用户 → 创建用户**：

1. 勾选 **OpenAPI 调用访问**，创建 AccessKey，并立即保存 Secret（只显示一次）。
2. 为用户创建自定义权限策略，例如：

```json
{
  "Version": "1",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": ["oss:ListObjects"],
      "Resource": ["acs:oss:*:*:my-wugan-sync"]
    },
    {
      "Effect": "Allow",
      "Action": ["oss:GetObject", "oss:PutObject"],
      "Resource": ["acs:oss:*:*:my-wugan-sync/*"]
    }
  ]
}
```

3. 将该策略授权给 RAM 用户。

说明：

- `oss:ListObjects` 用于列出远端对象，`oss:GetObject` 用于读取与 HEAD，`oss:PutObject` 用于上传与创建初始化文件。
- 日常同步和当前版本的只读清理预览都不需要 `oss:DeleteObject`。
- 如果把授权限定到某个目录前缀，需要同时覆盖该前缀下的对象路径。
- 插件不使用 S3 Multipart Upload，无需额外授权分片相关接口。

## 4. 填写插件设置

打开 Obsidian **设置 → Wugan Sync**，按下表填写：

| 设置项                            | 填写内容                               | 说明                                                          |
| --------------------------------- | -------------------------------------- | ------------------------------------------------------------- |
| 服务商                            | 阿里云 OSS                             | 使用阿里云 OSS V4 签名                                        |
| 服务地址（含 https://，不含桶名） | `https://oss-cn-hangzhou.aliyuncs.com` | 必须是 `https://`，不能带 Bucket 名、路径、查询参数           |
| 区域（OSS 示例 cn-hangzhou）      | `cn-hangzhou`                          | 填地域 ID，不是「华东1（杭州）」这样的显示名                  |
| 存储桶                            | `my-wugan-sync`                        | 只填 Bucket 名称                                              |
| 远端目录前缀（可选）              | 留空，或如 `wugan-sync`                | 留空时对象写到 `wugan/...`；填写后写到 `wugan-sync/wugan/...` |
| Access Key ID                     | RAM 用户的 AccessKey ID                | 仅保存在当前设备                                              |
| Secret Access Key                 | RAM 用户的 AccessKey Secret            | 仅保存在当前设备                                              |
| 定时检查远端                      | 按需开启                               | 关闭后仅手动或事件触发同步                                    |

填写后可以先点 **连接检查 → 测试连接**。插件会尝试列出一项对象，必要时再读取仓库元数据的响应头。整个检查只读，不验证上传权限。

测试连接还会调用 [GetBucketVersioning](https://help.aliyun.com/zh/oss/developer-reference/getbucketversioning) 查询版本控制。已开启或已暂停时，测试会提示防覆盖保护无效。没有 `oss:GetBucketVersioning` 权限时，插件会提示尚未核实，请在 OSS 控制台确认。日常同步不会发起这项查询，也无需为此增加权限。

确认无误后点击 **保存并解锁**，输入同步口令：

- 首次连接空 Bucket 或空前缀时，插件会创建加密仓库 `wugan/vault.json`，并把当前库作为基线开始上传。
- 口令用于端到端加密，**遗失后无法恢复**，请妥善保存。
- 目标前缀下已有其它数据时，插件不会强行覆盖已有仓库；请核对 Bucket、区域与前缀是否填错。

## 5. 连接其他设备

在其他设备上安装插件后，填写**相同的服务地址、区域、存储桶与前缀**，输入各自的 AccessKey，再使用**相同的同步口令**解锁。

- 建议从空的本地库开始，让新设备从远端拉取整库，避免旧同步插件留下的本地文件被当成新改动。
- 多台设备不要同时使用同一个 App 的旧同步插件写入同一 Vault。

## 6. 凭据与安全说明

- AccessKey 与同步口令的派生子密钥只保存在当前设备的 IndexedDB（按 Vault 隔离），不会写入 `.obsidian/plugins/wugan-sync/data.json`。
- `data.json` 只保存服务商、Endpoint、区域、Bucket、前缀等非敏感配置。
- Bucket 保持私有并开启阻止公共访问；建议为每台设备或每位成员使用独立的 RAM 用户，便于单独吊销。
- 更换同步口令需要输入旧口令与新口令，不会重新上传历史数据，也不会让已解锁的设备自动失效。

## 7. 远端对象布局与费用

同步对象都位于前缀下的 `wugan/` 目录：

- `wugan/vault.json`：仓库元数据与加密后的主密钥。
- `wugan/heads/`：各设备的最新游标。
- `wugan/commits/`：提交历史。
- `wugan/blobs/`：加密文件对象，超过 4 MiB 的文件拆分为独立分片。
- `wugan/snapshots/`：因果快照。

每次同步会产生 List、HEAD、PUT 等请求；大文件按 4 MiB 分片上传。费用按 OSS 的存储量、请求次数和流量计费，具体以阿里云账单为准。

## 8. 常见问题

| 现象                              | 可能原因与处理                                                                                                     |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| 「Invalid storage configuration」 | Endpoint 不是 `https://`、包含 Bucket 名或路径、有查询参数或多余尾部路径；或区域、Bucket、AccessKey、Secret 为空。 |
| 403 `SignatureDoesNotMatch`       | 区域与 Endpoint 不匹配、Secret 填错、系统时间偏差过大。核对 region 是否为地域 ID。                                 |
| 403 `InvalidAccessKeyId`          | AccessKey ID 填错或已被禁用/删除，重新创建并保存。                                                                 |
| 403 `AccessDenied`                | RAM 用户缺少 `oss:ListObjects`、`oss:GetObject` 或 `oss:PutObject` 权限。                                          |
| 404 `NoSuchBucket`                | Bucket 名称填错，或 Endpoint 与 Bucket 所在地域不一致。                                                            |
| 409 `FileAlreadyExists` / 412     | 目标位置已有同名仓库对象。确认 Bucket 与前缀是否填错；如果就是已有仓库，请使用原同步口令解锁。                     |
| 解锁提示口令错误                  | 口令不正确。请确认大小写与输入法；口令无法找回，只能使用正确口令。                                                 |
| 手机端无法连接                    | Endpoint 使用了内网地址。移动端请使用外网 Endpoint。                                                               |
| 上传大文件失败                    | 检查网络与 OSS 账户状态；插件按 4 MiB 分片上传并自动重试，无需开启 S3 分片上传。                                   |

插件通过 Obsidian 的 `requestUrl` 访问 OSS，不需要为 Bucket 配置 CORS 规则。
