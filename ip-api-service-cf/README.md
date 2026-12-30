# rituxip

小程序通过 `https://dyna.qzz.io` 校时、查机型。IN 通过 `https://rituxi.dpdns.org` 查 IP 归属地。两个域名指向同一个 Cloudflare Worker。

## 接口

### IP 归属地

[`GET /api/lookup?ip=113.118.113.77`](https://rituxi.dpdns.org/api/lookup?ip=113.118.113.77) 支持 IPv4 和 IPv6。

```json
{
  "ip": "113.118.113.77",
  "版本": 4,
  "国家": "中国",
  "省份": "广东省",
  "城市": "深圳市",
  "运营商": "电信",
  "国家代码": "CN",
  "位置": "广东 深圳",
  "原始数据": "中国|广东省|深圳市|电信|CN"
}
```

IN 优先读取 `位置`，该字段会去掉重复的省市名和占位符 `0`。IPv4 映射地址（如 `::ffff:113.118.113.77`）查 IPv4 库，响应保留原地址和版本 6。

地址缺失或无效返回 `400`，对应的库不可用返回 `503`。公开查询成功可缓存 1 小时，错误和鉴权响应均为 `no-store`。

IN 当前不带凭据。启用 `AUTH_TOKEN` 前，先让调用方传入 `Authorization: Bearer <token>` 或 `token` 参数。鉴权失败返回 `401`。

### 健康检查

监控用 [`GET /api/health`](https://rituxi.dpdns.org/api/health)。任一 IP 库加载失败时，健康检查返回 `503`，首页 `GET /` 仍返回 `200`，已就绪的库仍可查询。两个入口均加载 IPv4 和 IPv6 库，显示当前实例的就绪状态和文件上传时间，响应不缓存。

### 台北日期与时间戳

[`GET /api/time`](https://dyna.qzz.io/api/time) 返回 `{"ok":true,"unixMs":1794499200000,"date":"2026-11-13"}`。`date` 是 `unixMs` 对应的台北日期（`Asia/Taipei`），响应不缓存。

### 手机商品名

[`GET /api/device-model?brand=Apple&model=iPhone17%2C1`](https://dyna.qzz.io/api/device-model?brand=Apple&model=iPhone17%2C1)。品牌和型号各传一次，去除首尾空白、忽略大小写后完整匹配。

| HTTP | 场景 | 响应 | 缓存 |
| --- | --- | --- | --- |
| 200 | 唯一命中 | `{"ok":true,"matched":true,"displayName":"iPhone 16 Pro"}` | R2 模式最多 5 分钟，内置模式 24 小时 |
| 200 | 未收录或有歧义 | `{"ok":true,"matched":false,"displayName":null}` | 最多 5 分钟 |
| 400 | 缺参、空值或重复参数 | `{"ok":false,"matched":false,"displayName":null,"error":"invalid_parameters"}` | `no-store` |
| 503 | R2 字典不可用，且当前实例无可用缓存 | `{"ok":false,"matched":false,"displayName":null,"error":"catalog_unavailable"}` | `no-store` |

校时和机型接口公开，仅接受 `GET`。其他方法到达 Worker 时返回 `405` 和 `Allow: GET`。

## Cloudflare WAF（2026-12-27）

新增路由时检查两个站点各自的 `rituxip_routes_v1`。规则放行上述接口的 GET、HEAD、OPTIONS，以及证书和 Cloudflare 保留路径。

`dyna.qzz.io` 的 `rituxip_public_v1` 合并统计校时和机型 GET。同一边缘节点上，同一 IP 在 10 秒内超过 120 次则拦截 10 秒。IN 的 IP 查询不计入。回退时只暂停目标站点的对应规则。

## 本地检查与发布

以下命令在 `ip-api-service-cf` 执行，使用 Node.js 22.19 或更高版本。

```powershell
npm ci
npm test
npx wrangler deploy --dry-run
```

Git 自动发布根目录为 `ip-api-service-cf`。自定义域名由 Cloudflare 管理，`workers.dev` 和预览入口已关闭。手动发布前用 `npx wrangler whoami` 确认账号，再运行 `npx wrangler deploy`。发布后用上方接口链接验证两个域名。

[Cloudflare 缓存规则](https://developers.cloudflare.com/cache/how-to/cache-rules/settings/) 应保留 `no-store`，机型查询的缓存键须包含 `brand` 和 `model`。

## 数据维护

两个任务只在默认分支运行，支持手动触发。共用 R2 桶 `ip2region-db` 和仓库密钥 `CLOUDFLARE_ACCOUNT_ID`、`CLOUDFLARE_API_TOKEN`（R2 读写）。

| 任务与日志 | 计划时间（台北） | Worker 何时读取新数据 |
| --- | --- | --- |
| [Update IP Database](https://github.com/Rituxi/IP2/actions/workflows/update-data.yml) | 每周一 11:00 | 每个实例首次加载对应库时，已加载的库不自动刷新 |
| [Update Device Models](https://github.com/Rituxi/IP2/actions/workflows/update-device-models.yml) | 每天 10:17 | 首次查询时加载，缓存 5 分钟，到期后下次查询再检查更新 |

### IP 数据

上游提交变化时，任务下载同一版本的两份 xdb。校验、试查和接口测试通过后依次上传，两份都成功才更新 [`.last-commit`](../.last-commit)。若第二份上传失败，重跑任务后核对新实例的两项上传时间。

手动上传时，将同一版本的 [ip2region 数据](https://github.com/lionsoul2014/ip2region/tree/master/data) 放入当前目录的 `data/`，确认账号后用 PowerShell 7 执行。

```powershell
node scripts/validate-ip-data.js data &&
npx wrangler r2 object put ip2region-db/ip2region_v4.xdb --file data/ip2region_v4.xdb --remote &&
npx wrangler r2 object put ip2region-db/ip2region_v6.xdb --file data/ip2region_v6.xdb --remote
```

### 手机型号字典

仓库变量 `MOBILEMODELS_PRODUCTION_ENABLED=true` 开启同步，Worker 变量 `MOBILEMODELS_ENABLED="true"` 开启 R2 读取。

- `models.csv` 版本未变时日志显示 `Unchanged`。手动勾选 `rebuild` 可强制重建。
- 字典测试、许可、格式和覆盖量校验通过后才发布 `device-models/mobilemodels.json`，日志显示 `Published`。
- 只读 `GITHUB_TOKEN` 仅发给 GitHub API。遇到明确限流，每个请求最多等待 90 秒、重试一次。超限或重试失败则保留原字典。
- 同一实例的并发查询共用一次读取。读取失败时沿用旧字典，响应不缓存，30 秒后有请求再试。无旧字典时返回 `503`。

本地用 `npm run sync:device-models -- --validate` 校验上游，不写 R2。末尾可追加输出文件路径。

只导入手机，合并已确认等价的中英文名。`V2408A` 可用 `vivo` 或 `iQOO` 查询。R2 标记为歧义的型号保持未命中。参考[小米智利监管列表](https://www.mi.com/cl/regulatoryinfo/subtel/)和 [Motorola 合规声明](https://en-emea.support.motorola.com/app/answers/detail/a_id/167829/p/11132)。

内置字典补充缺失型号。iPhone 数据来自 [AppleDB（MIT）](src/device-models/LICENSE-AppleDB.txt)，用 `npm run update:device-models` 重建。安卓来源与许可见 [android.json](src/device-models/android.json) 和 [LineageOS Wiki](https://github.com/LineageOS/lineage_wiki/blob/f33424ecc81eb1125a433419cb88ef4a5fa7f8ca/_includes/layout/footer.html)。

#### 数据许可

KHwang9883 的 [MobileModels-csv](https://github.com/KHwang9883/MobileModels-csv/blob/main/LICENSE) 及其上游采用 [CC BY-NC-SA 4.0](https://creativecommons.org/licenses/by-nc-sa/4.0/legalcode.en)。使用该字典时，响应头 `Link` 提供来源和许可链接。界面须保留署名、来源和许可链接，注明改编。分享改编字典须沿用相同许可，商用需另获授权。上游主分支或目标 CSV 版本的许可变更时，任务停止更新。

## 微信小程序接入

将 `https://dyna.qzz.io` 加入微信 `request` 合法域名。校时需核对 `date` 与 `unixMs` 对应的台北日期一致。

云备份页只查询手机品牌和型号，兼容 `device.brand`、`device.model` 和旧字段 `device_brand`、`device_model`。参数按 URL 编码，不发送账号或备份内容。

仅当 `matched: true` 且账号、快照和型号仍一致时更新显示，保留系统标签和原始设备标识。失败或未命中时保留原显示。

真机验收时检查校时和不同设备的历史备份，确认机型查询失败时仍能备份和恢复。
