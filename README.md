# dsh-rinko-nai（工作室角色卡 + 提速版 v1.2.6）

> **本仓库是基于 v1.2.4（免费档守卫版）的继续修改**，在保留付费守卫的前提下新增「工作室角色卡」能力（v1.2.5）与「网络层提速」（v1.2.6）：对齐 `xmfu.cc/app#studio` 的多角色卡标准，并把出图耗时压到接近网站。上游版权归原作者所有，见 [LICENSE](LICENSE)。

DSH 插件：在 DSH 里直接用 **YesNAI（公益站 nai.rinko.ai / 主站 ynai.rinko.ai）** 出图 —— 对话里一句话让模型调用
`rinko_nai_image` 工具，图落到本地，设置页还带登录、参数和测试面板。

## 本版新增：网络层提速（v1.2.6）

插件出图比网页慢，实测拆开是三段浪费，逐段掐掉：

| 环节 | 改前 | 改后 | 做法 |
|---|---|---|---|
| 连接建立 | 冷连接最多 **10.7s**（撞 IPv6 空等） | 0（不再撞） | `dns.setDefaultResultOrder('ipv4first')`：站点在 Cloudflare 后面，DNS 先回两条 AAAA，本机 IPv6 不通时 undici 会一路等到自己 10s 连接超时 |
| 每次调用握手 | 1.3–3.8s | 0.5s 左右 | JSON 接口改用 `node:https` + 长连接 Agent（`keepAlive` 30s / `family: 4`），不再每张图重做 TCP+TLS |
| 免费档询价 | 每张都问一次 **0.5–3.8s** | 命中缓存 **0ms** | 判定结果按「站点+模型+尺寸+步数+采样器+CFG」缓存 `quoteTtlMinutes`（默认 30 分钟）。守卫强度不变：第一次仍真询价、付费仍需确认码 |
| 传输体积 | png 1.5–1.8MB | 可选 webp ≈ 1.05MB | `imageFormat: 'webp'`（默认仍是 png，预览兼容性最稳） |

**实测（832×1216 · 23 步 · nai-diffusion-4-5-full）**：改前 15.2s/张 → 改后首张 11.1s、第二张起 9.9s；剩余时间几乎全是站点自己算图（7–10s，取决于队列），已到网页同一水平。

工具返回里多了一行耗时拆解，慢在哪一眼可见：

```
⏱ 询价缓存命中 0ms · 站点出图 9.9s · 落盘 2ms · 合计 9.9s
```

新增两个设置项（设置页 / `config.json` 都可以改）：

- `quoteTtlMinutes`（默认 30）：免费档判定缓存时长，`0` = 每次重新询价。
- `imageFormat`（默认 `png`）：`webp` 体积小约 30%，传输更快；预览兼容性要求高就保持 `png`。

自测脚本：

```bash
node scripts/bench-live.mjs   # 走插件真实路径出两张，打印每段耗时
node scripts/bench.mjs 2      # 对照：裸 fetch（改前基线）
```

## 本版新增：免费档付费守卫（v1.2.4）

出于「尽量不花钱、要付费必须先问过本人」的需求，加了硬门槛：

- **默认一律免费档**：出图前先用 `/ai/generate-image/quote`（0 Gems）询价；`total_gems === 0` 直接放行，用户无感。
- **付费必须先问用户**：一旦本次要扣 Gems，工具**不生成图片**，而是返回一个 6 位「付费确认码」。模型必须把提示原样展示给用户，等用户本人同意并给出码后，带 `paid_code` 重试才放行。
- **码是一次性的、5 分钟过期**，模型猜不到、无法自己完成付费闭环。
- **系统提示钉死付费铁律**：未经用户明确同意禁止付费或猜码；用户不同意则改用免费档参数重试。
- 三条出图路径全覆盖：`rinko_nai_image` / `rinko_nai_parallel` / `rinko_nai_img2img`。
- 设置页新增「免费档守卫」开关（`freeGuard`，默认开）；关掉即退回上游行为。

免费档参数参考：`nai-diffusion-4-5-full` / 832×1216 / ≤28 步 / 单张 → 0 Gems。注意**多张（count>1）属于付费档**。

## 本版新增：工作室角色卡（v1.2.5）

对齐 `https://www.xmfu.cc/app#studio` 的出图方式，**整体和每个角色分开填**，不再把多角色塞进一个 prompt：

- 新工具 **`rinko_nai_studio`**：传 `scene`（整体/构图/光影）+ `characters[]`（角色卡数组，每张卡 `name` + `tags`）+ `negative`，工具按 `scene → 角色卡1 → 角色卡2 → … → prompt` 自动拼串。多角色图优先用这个工具。
- `characters[]` 可任意添加/删除，顺序即拼串顺序；每张卡的 `name` 会作为该角色第一个 tag（如 `girl` / `frieren`）。
- `rinko_nai_image` 同时升级：`scene` / `character_1` / `character_2` / `characters[]` 也接受对象卡 `{ name, tags }`，旧的字符串写法继续兼容。
- 设置页把原来的「测试」卡换成 **「工作室（多角色角色卡）」**：整体栏、多张角色卡（名称+定妆串）、负面词都在网页界面里分别粘贴，带「+ 添加角色」「删除」「工作室出图」「预估（不扣费）」按钮，出图后直接出缩略图。
- 系统提示已更新：多角色出图时模型会优先调用 `rinko_nai_studio` 并分开填角色卡，避免漏栏或角色串味。
- 免费档付费守卫保持不变：付费仍需用户本人给确认码。
- 图片预览修复：`/api/rinko-nai/file` 对文件名里的 `-` / `_` 差异做宽松匹配；Markdown 链接优先用当前 DSH 实际 host，避免落到旧的 `127.0.0.1:43129` 导致 502。

> **本版下载**：使用本文件夹 `dsh-rinko-nai-v1.2.6`。原版仍在上游仓库。

## 截图

| | |
|---|---|
| ![登录与账户](docs/shot1-login.png) | ![活动·图包·充值](docs/shot2-activity.png) |
| ![站内画廊](docs/shot3-gallery.png) | ![从图片导入参数](docs/shot4-params.png) |

## 一键安装（把仓库地址丢给你的 AI）

最省事：把下面这句话（连同仓库地址）发给你正在用的 AI，它能读写文件、跑命令，会帮你装好：

> 帮我把这个 DSH 插件装进本机：`https://github.com/holosama212/dsh-rinko-nai`
> ——解压/放到 `<DSH_HOME>\plugins\dsh-rinko-nai`；在 `<DSH_HOME>\profiles\web\package.json` 的 `dependencies` 加 `"dsh-rinko-nai": "link:../../plugins/dsh-rinko-nai"`、`dsh.profile.bundles` 加 `"dsh-rinko-nai"`；在 `node_modules` 建 Junction 指向插件目录；最后提示我重启 DSH。

## 它做什么

- **双站支持**：公益站 `nai.rinko.ai` 与主站 `ynai.rinko.ai`（同一套接口，账号与 Gems 各自独立）。
  设置页顶部有两个站点标签，点一下切换；每个站点各自保存账号、Key、余额与画廊，互不干扰。
- **`rinko_nai_image`**：出图（1–4 张/次）或询价（`quote:true`，**0 Gems，但仍需有效 Key**）。走「当前激活站点」。图片存
  `<DSH_HOME>/media/rinko-nai/`，返回绝对路径，直接交给 `present` / `dsh_im_return_file` 发出去。
- **`rinko_nai_studio`（v1.2.5）**：工作室角色卡出图。`scene` + `characters: [{name, tags}]` + `negative` 分开填，按 xmfu studio 标准自动拼串；多角色优先用它。
- **`rinko_nai_parallel`**：**多 Key 并行出图**。传 `prompts: [...]`（每项一张，最多 10），每一条用一把独立 Key **同时**跑，一次返回多张；可传 `keys: [...]` 临时指定 Key，不传则用设置里的多 Key 池。返回 `concurrency` = 实际并发路数（`>=1.0.6`）。
- **`rinko_nai_img2img`**：**图生图 / 参考图改图**。传 `image`（本地路径或 data URI）+ `prompt` + `strength(0–1)`，改画风/换装/保角色一致。YesNAI 站照常按出图计费（免费额度内 0 Gems），OpenAI 兼容站走 `/images/edits`。**需先在设置里按站点勾选「启用图生图」**（很多站点暂无编辑端点，等站点支持后再开；`>=1.1.2`）。
- **`rinko_nai_batch`**：**网站「批次任务」**（`/api/ynai/batches`）。`action` 支持 `policy`（看是否开放/限额/折扣）/`validate`/`submit`（传 `prompts:[...]` 批量提交，离线排队、非高峰跑、可能更便宜）/`list`/`cancel`/`resume`/`output`（下载产物 zip）。需账号登录态；**两个站现在都 `enabled=false`（未开放）**，等站点开启即可用（`>=1.2.0`）。
- 出图结果附 **同源可内联渲染** 的 Markdown 链接（`http://<本机>/api/rinko-nai/file?path=...`），对话里直接显示，比纯本地路径稳（`>=1.1.1`）。
- **`rinko_nai_status`**：通道体检 —— 模型列表、Key 有效性、Gems 余额、图包张数、
  自动 Key 的今日用量、最近一次生成记录。出图报错先跑它。
- **设置页「Rinko NAI」**：
  - 登录卡（账号密码登录 / 自动建 Key / 重新获取 Key / 退出登录）
  - **账户总览**：Gems 余额、图包剩余张数、免费额度规则（每 10 分钟 N 张）、累计请求与累计消耗、自动 Key 的今日用量
  - **站内画廊**：全站公开作品网格（缩略图走宿主代理，不暴露 token）、按 rating 筛选（全部/全年龄/擦边/R18）、翻页、点开看大图
  - **Gems 流水**：出图扣费 / 退款 / 买图包逐条记录与余额
  - **站内活动**：公益活动列表，点卡片在浏览器打开详情页
  - **图包购买** / **充值**：按站点开关自适应（买图包扣 Gems、充值走浏览器支付页）
  - 默认参数（模型 / 尺寸 / 步数 / CFG / 采样器 / 噪声调度 / 负面词 / 附加串 / 输出格式 / 询价缓存分钟）
  - **工作室角色卡面板（v1.2.5）**：整体栏 / 可增减的角色卡 / 负面词分别填写，直接出图并看缩略图
  - 测试连接、**预估（不扣费，走 `/ai/generate-image/quote`）**
  - 出图结果带耗时拆解（`⏱ 询价 / 站点出图 / 落盘 / 合计`），慢在哪一看就知道（`>=1.2.6`）
  - 控制台/登录/API 文档按钮已适配新版前端路径（`/keys`、`/sign-in`、`/api-reference`，`>=1.1.3`）
- **对话页悬浮球**：右下角一个小头像球，点一下弹出插件设置面板，不用去设置页找。
- **兼容 headless / tui**：`webServer`、`systemPrompt` 是**可选依赖**——没有它们时只跳过设置页路由与内嵌提示，`rinko_nai_image` 工具照常可用（`>=1.0.2`）。
- **多 Key 并发**：站点对单个 Key 有并发限制。设置页登录卡「多 Key」里可填多把 `ynai-` Key，`count>1` 时**每把 Key 同时跑一张**并行出图（`>=1.0.3`）。登录状态下点「一键建 Key（自动加 N 把）」会自动为当前账号新建 N 把 Key 并存入（`>=1.0.4`）。
  ⚠️ 实测提醒：如果站点是**按账号**限并发（而非按 Key），同一账号的多把 Key 并不会提速——那种情况需要**不同账号**的 Key 才可能真并行。

## 怎么用（三步）

1. 装好插件，重启 DSH。
2. 打开 **设置 → Rinko NAI**，输入 YesNAI 的**账号密码**，点「登录并自动建 Key」。
   - 插件会登录网站、在控制台「API 密钥」里自动创建一把名叫 `dsh-rinko-nai` 的 Key 并存到本机。
   - 没有账号就去 nai.rinko.ai 注册一个。
3. 多角色图：对话里说「用 rinko_nai_studio 画两人，整体栏……角色 1……角色 2……」，或打开设置页「工作室」面板分别粘贴整体栏和每张角色卡后点「工作室出图」。
   单角色整串写法仍可直接说「画一张 1girl, silver hair, fox ears …」。

不想登录的也可以自己在网站控制台建一把 `ynai-` Key，粘进设置页「高级：手动填 API Key」。

## 凭据与安全

- 出图端点只认 `ynai-` API Key（登录 token 无生成权限），所以「登录」本质是帮你把 Key 自动建好。
- Key / 密码**明文存在本机** `<DSH_HOME>/rinko-nai/config.json`，不经过任何第三方；
  设置页只回显掩码（`ynai-xwPVs…tclk`），重新登录才需要再输一次密码。
- 自动 Key 失效（被停用/删除）时，下次出图会自动重新登录并取/建新 Key；「重新获取 Key」按钮可手动触发。
- 「退出登录」只清本机凭据；要彻底停用 Key 请去网站控制台。
- **发布时不要把 `<DSH_HOME>/rinko-nai/config.json` 打进包里**：那是使用者自己的凭据文件，
  插件代码本身不含任何账号密码。

## 默认参数

默认 `nai-diffusion-4-5-full` · 832×1216 · 28 步 · CFG 5 · `k_euler_ancestral` · karras，
全部可在设置页改。「默认附加串」会自动拼在每次 prompt 最前面（放画师串 / 质量串）。

## 可用模型

文生图下拉列出网站提供的文生图模型（已去掉需要底图的 inpainting）：
`nai-diffusion-5-full` / `-5-curated` / `-4-5-full` / `-4-5-curated` / `-4-full` / `-4-curated` / `-3` / `-3-furry`。
（自定义站则手填服务商模型 ID，如 `gpt-image-1`。）

## 计费

免费档位（如 4-5-full 832×1216 ≤ 28 步）报价 **0 Gems（但仍需有效 Key，无 Key 会 401）**；超出免费档按 Gems 计费，
出图前可传 `quote:true` 询价。错误码对照：`INVALID_API_TOKEN`（Key 失效）、
`MODEL_NOT_ALLOWED`（Key 模型白名单）、`API_TOKEN_DAILY_GEMS_LIMIT_EXCEEDED`（Key 日限）、
`TOKEN_FREE_ONLY`（Key 只许免费）、`INSUFFICIENT_GEMS`（余额不足）。

## 支持其它站点（自定义站 / 适配器）

设置页顶部站点标签里多了 **「自定义站」**：可填任意站点的 **Base URL + 协议 + Key**，出图按协议走不同适配器：

- **YesNAI 兼容**（`POST /v1/nai/generate-image`）：换 Base URL 即接同样后端的站点。
- **OpenAI 兼容**（`POST /v1/images/generations`，`Authorization: Bearer <key>`，`response_format=b64_json`）：覆盖大量官方/中转站。
- 每种站点都能配 **多 Key 并行**（「多 Key」+「一键建 Key」只对 YesNAI 站有效；自定义站把 Key 填进「多 Key」即可）。
- 自定义站可勾选 **「单 Key 多并行」**：同一把 Key 也并发多张（有的站不按 Key 排队，单 Key 就能并行提速）。

配置文件里对应结构（`config.json` 的 `sites.custom`）：
```json
"sites": { "custom": { "label": "我的站", "baseUrl": "https://example.com", "apiType": "openai", "apiKey": "sk-xxx", "apiKeys": ["sk-yyy"] } }
```

> 说明：ComfyUI / SD WebUI 这类"工作流式"接口协议差异很大，暂未内置；需要的话可再扩适配器。

## 安装

1. 把本目录放到 `<DSH_HOME>/plugins/dsh-rinko-nai`。
2. `<DSH_HOME>/profiles/web/package.json`：
   - `dependencies` 加 `"dsh-rinko-nai": "link:../../plugins/dsh-rinko-nai"`
   - `dsh.profile.bundles` 加 `"dsh-rinko-nai"`
3. `node_modules/dsh-rinko-nai` 建 Junction 指向插件目录（或跑一次 pnpm install）。
4. 重启 DSH。

## 更新日志（历史）

1. **`params_version: 3` 删掉了** —— 网站出图端点收到这个字段会直接崩，回 Cloudflare 502
   （请求体 `error code: 502`，17s 左右后才回，失败自动退款）。这是「一直 500」的主因；
   同一把 Key、同一套其余参数，去掉这一个字段立刻 200 出图。
2. **成功判定放宽** —— 出图成功时网站回的 `job.status` 是 `"charged"`，不是 `"succeeded"`。
   原版死等 `"succeeded"`，于是 HTTP 200 也被判失败。现在有图片数据就算成功。
3. **count>1 改成循环单张** —— 免费档 `n_samples>1` 会被限流（429），改成 N 次单张请求。
4. 429 增加可读提示（限流/Key 今日额度用尽）。

## 排障

- 先跑 `rinko_nai_status`：`modelsOk` 看连通、`keyValid` 看凭据、`account` 看账户。
- **报错 `SyntaxError: Unexpected token '﻿'` / 插件被跳过、加载不了**：`package.json` 开头混进了 **UTF-8 BOM**（旧包问题，≥1.0.1 已修）。手动救：把文件另存为「UTF-8 无 BOM」；或运行
  `node -e "const fs=require('fs'),f='package.json',b=fs.readFileSync(f);if(b[0]===0xEF&&b[1]===0xBB&&b[2]===0xBF)fs.writeFileSync(f,b.subarray(3))"`。
- **网络慢/连不上 → 建议开代理**：插件走系统网络（不读插件内代理设置）。若出图或查账户经常「连接超时 / 连不上站点」，多半是到 `*.rinko.ai` 的直连不稳，**开启代理（如 Clash，建议“全局”或“TUN”模式）后再试**即可。插件每次请求分两段计时：**连接 20 秒**连不上就快速报错（不会干吊几百秒），连上后最多等 **120 秒**出图。
- HTTP 502/504：网站上游抖了，稍后再试（设置页「测试连接」会如实报告）。
  实测 2026-11-20 晚：直连与 Clash 代理（127.0.0.1:7897）**同样 502**，且失败请求会自动退款
  （`wallet/ledger` 里是 `generation_debit` + `generation_refund` 成对出现），说明是站点自己的出图上游故障，与本地网络无关。
- `请求失败 / fetch failed`：本机到 `*.rinko.ai` 的网络问题——**先试开代理**，再查防火墙。
- 日志：宿主控制台里 `[rinko-nai]` 前缀。

## 用到的端点（宿主转发）

| 用途 | 端点 |
|---|---|
| 登录 | `POST /api/ynai/auth/login` |
| 账户 | `GET /api/ynai/user/self`、`GET /api/ynai/user/balance` |
| 图包额度 | `GET /api/ynai/image-packs` |
| Key 管理 | `GET/POST /api/ynai/tokens`、`POST /api/ynai/tokens/{id}/key`、`DELETE /api/ynai/tokens/{id}` |
| 画廊 | `GET /api/ynai/gallery/artworks?limit&offset&rating`、`GET /api/ynai/gallery/media/{id}/thumbnail` |
| 流水 | `GET /api/ynai/wallet/ledger?limit` |
| 出图 | `POST /v1/nai/generate-image`、`POST /ai/generate-image/quote`、`GET /v1/models` |

插件自己的同源路由：`/api/rinko-nai/{state,config,login,logout,rekey,account,gallery,ledger,thumb,media,test,generate,file}`。
