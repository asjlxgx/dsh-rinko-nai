# dsh-rinko-nai（工作室角色卡 + 提速版 v1.3.3）

> **本仓库是基于 v1.2.4（免费档守卫版）的继续修改**，在保留付费守卫的前提下依次加了：工作室角色卡（v1.2.5）→ 网络层提速（v1.2.6）→ 连接预热/询价落盘/耗时诊断（v1.2.7）→ 可配出图超时与可选代理通道（v1.2.8）→ 修守卫作用域崩溃（v1.2.9）→ 配置写盘不再静默失败 + `/generate` 支持图生图（v1.3.0）→ 修 composePrompt 栈溢出（v1.3.1）→ 手机端也能改配置（v1.3.2）→ 角色专属负面提示词（v1.3.3）。上游版权归原作者所有，见 [LICENSE](LICENSE)。

DSH 插件：在 DSH 里直接用 **YesNAI（公益站 nai.rinko.ai / 主站 ynai.rinko.ai）** 出图 —— 对话里一句话让模型调用
`rinko_nai_image` 工具，图落到本地，设置页还带登录、参数和测试面板。

## 本版新增：角色专属负面提示词（v1.3.3）

多角色图最大的问题是串味：一个人的发色、瞳色、衣服标志跑到另一个人身上。全局负面词压不住这个，得给每张角色卡单独写「她不能长什么样」。

- `rinko_nai_studio` 的 `characters[]` 每张卡新增 `negative`（角色负面）字段；可选 `center: {x,y}` 位置。
- 只要任意一张卡填了 `negative` 或 `center`，插件就切到 **NAI V5 原生 `character_prompts`**：`prompt` 放该角色定妆串，`uc` 放该角色专属负面，`center` 放位置；底层 `input` 只留 scene + prompt，不再把角色串重复塞进主串。
- 没填这些字段时完全保持旧行为（角色串拼成一条 prompt），零回归。
- 设置页「工作室」面板每张角色卡下面加了「角色负面提示词」输入框，直接填即可。
- 写角色负面时只写另一个角色的辨识特征（`blue hair, red eyes, star hairpin`），别写角色名本身，也别把 `worst quality, extra fingers` 这种全局词塞进去。

## 手机端也能改配置（v1.3.2）

### 症状：手机上（DSH Go）根本没有填 Key 的地方

设置页是**桌面 UI 的一个 slots 插槽**：

```js
ctx.slots.inject('settings.section', () => ...)
```

DSH Go / web profile 不渲染这个插槽，所以整个 Rinko NAI 面板在手机上不存在。
不是 Key 没填，也不是插件没加载 —— 插件在服务端跑得好好的，只是没有那个界面。

### 解决：`rinko_nai_config` 工具

在手机上跟助手说一句就行：

```text
把 rinko 的 key 设成 ynai-xxxxxxxx
采样器改 k_dpmpp_2m，步数 28
换成 ynai 站
```

支持字段：`apiKey` / `apiKeys` / `clearKey` / `activeSite` / `baseUrl` / `label` / `apiType` /
`multiPerKey` / `img2img` / `batch` / `model` / `width` / `height` / `steps` / `scale` / `sampler` /
`noise_schedule` / `ucPreset` / `negativePrompt` / `promptSuffix` / `qualityToggle` / `freeGuard` /
`imageFormat` / `proxy` / `keepAliveSec` / `generateTimeoutMs` / `quoteTtlMinutes`

不传参数 = 只读当前配置；**Key 只回掩码**，永不回显完整值。

### 不需要界面的填 Key 路径

`<DSH_HOME>/rinko-nai/config.json` 的 `sites.<站点>.apiKey`，或者直接调工具。
`config.json` 是**热加载**的（按 mtime 重读），改完立刻生效，不用重启。

### 加了 `npm run harness`

`scripts/harness.mjs`：造一个假 ctx、`import` 真插件、跑真 `apply()`，然后直接调工具和路由。
**关键点是它在 import 之前把 `DSH_HOME` 指到临时目录**，所以全程读写的是临时配置，
碰不到你真实的 `config.json`（这个坑我踩过：第一版测试把真实的 proxy 改成了空串）。

覆盖：只读、设 Key、Key 掩码不回显、批量改参数、切站点、图生图开关、proxy 空串回直连、
非法 activeSite 不搞坏配置、`GET /state`、写操作缺 `x-rinko-client` 必须 403。

## 本版新增：配置写盘不再静默失败 + `/generate` 支持图生图（v1.3.0）

### 症状一：勾了「启用图生图」，重启后自己变回未勾选

`config.json` 里三个站点的 `img2img` 全是 `false`，但设置页勾选时没有任何报错。

### 原因

`saveConfig()` 原来是「写临时文件 → rename 覆盖」再套一个**裸 catch**：

```js
try { ...renameSync(tmp, CONFIG_PATH)... } catch { /* 写不进不影响本次运行 */ }
```

Windows 上目标文件一旦被杀软扫描、编辑器或另一个实例短暂占用，`renameSync` 就抛 `EPERM`/`EBUSY`。异常被吞掉之后：

- 内存里的 `config` 已经是新值 → 设置页看起来**勾上了**；
- 盘上还是旧值 → 重启 / 任意一次热加载之后**变回 `false`**。

两条路都指向同一个体感：「我明明开了，但它没用」。

### 修复

1. rename 失败时**退化为直写** `CONFIG_PATH`，不再丢修改；
2. 两条路都失败时用 `guardLog` 打出「本次修改只在内存生效」，不再无声无息。

### 症状二：设置页的「测试出图」永远走文生图

`POST /api/rinko-nai/generate` 原来只调 `runGenerate()`，而 `buildPayload()` 把 `action` 写死成 `'generate'`，路由也从不读 `body.image`。所以哪怕 `img2img: true`，走 HTTP 这条路也**永远带不上参考图**——只有 agent 工具 `rinko_nai_img2img` 能真正图生图。

### 修复

`/generate` 现在检测 `body.image`：非空则走 `runImg2Img()`，支持本地路径或 `data:image/...;base64,...`，`strength` 原样透传。

```bash
curl -X POST http://127.0.0.1:6965/api/rinko-nai/generate \
  -H 'content-type: application/json' -H 'x-rinko-client: 1' \
  -d '{"prompt":"same alley, same lamp","image":"D:/ref.png","strength":0.55}'
```

### 站点侧提醒

即使以上两条都修好，YesNAI 的图生图后端自身也有问题：`/v1/nai/generate-image` 带 `parameters.image` 与 `/v1/images/edits` 带 multipart 图，在 1×1 到 1024×1024 的**所有尺寸**上都返回 `HTTP 502`（`/v1/images/edits` 路由本身存在——body 不合法时会返回 OpenAI 风格的 `INVALID_NATIVE_REQUEST`）。这属于上游能力，不是插件能修的；插件现在至少会把真实错误原样抛出来，不再是「勾了没反应」。

## 本版新增：修掉守卫的 ReferenceError 崩溃（v1.2.9）

### 症状

只要本会话的第一次询价没走通，`POST /api/rinko-nai/generate` 就直接返回：

```json
{"ok":false,"error":"log is not defined"}
```

耗时 1–7 秒不等，一张图都出不来，而且**重试也没用** —— 因为每次都在同一行炸。

### 原因

`ensureFreeTier()` 定义在**模块作用域**，`log()` 却是 `apply(ctx)` 里的局部常量：

```js
export function apply(ctx) {
  const log = (m) => ctx.logger?.info?.(`[rinko-nai] ${m}`)   // ← 局部
  ...
}

async function ensureFreeTier(args, payload, trace) {          // ← 模块作用域，看不见它
  ...
  } catch (e) {
    log('免费档守卫：询价失败，放行（' + ... + '）')            // ← ReferenceError
    return 0
  }
}
```

设计意图是"询价失败就放行"（quote 只读，不该把出图搞挂），但那句 `log()` 在放行之前先把整个请求抛死了 —— **兜底路径自己是个洞**。

触发条件不罕见：keep-alive 池复用到对端已关闭的隧道时，会话第一条请求固定吃 `ECONNRESET`（本机实测：同一套参数首次 `ECONNRESET`，重连后 3095ms 正常返回 `total_gems: 0`）。

### 修法

两个补丁，缺一不可：

1. **`guardLog`** —— 照 `warmLog` 的成例加一个模块级日志出口，`apply()` 里 `guardLog = log` 接上宿主 logger，守卫内三处 `log(` 全换成 `guardLog(`。
2. **询价重连一次** —— 首轮抛错时重发一次 `sendQuote()`，而不是直接认输。既保住了守卫强度（拿不到价格就不放行付费），也不再让一次隧道抖动吃掉整张图。

```js
let guardLog = () => {}          // 模块级，apply() 之前是 no-op

const sendQuote = () => request('/ai/generate-image/quote', { ... })
try {
  r = await sendQuote()
} catch (e1) {
  guardLog('免费档守卫：询价首轮失败，重连重试（' + e1.message + '）')
  r = await sendQuote()        // 重连一次
}
```

### 顺带

`guardLog` 在 `apply()` 之前是 no-op，所以模块顶层任何路径都不可能再因为日志炸掉。

## 本版新增：可配出图超时 + 真代理通道（v1.2.8）

### 120 秒是个陷阱

站点是**同步协议** —— 请求一直挂着直到图算完。所以超时设短了不是"及时止损"，而是把一次本来会成功的请求掐断：用户白等两分钟、一张图没有，模型再重跑一遍又是两分钟。

实测单张渲染（832×1216 · 23 步 · 4-5-full）：

| 情形 | 耗时 |
|---|---|
| 常态 | 15s |
| 高峰排队 | **47s** |
| 极端排队 | 破 120s |

旧的写死 `timeoutMs: 120000` 正好落在这个区间的边缘 —— 高峰没事、极端就被掐。改成可配：

- `generateTimeoutMs`（默认 `180000`，范围 30s–600s）

超时报文也重写了，不再只说"站点较慢"，而是明确给模型指令：

```
/v1/nai/generate-image 等待站点响应超时（已等 180s）—— 站点在排队，不是本地网络问题。
**不要立刻重跑** —— 先把「站点排队超时，已等 N 秒」这件事告诉用户，隔 30 秒以上再决定要不要重试；
直接重跑只会把同样的等待再烧一遍。也可在设置里调大 generateTimeoutMs（当前 180s）。
```

### 系统代理对 Node 无效 —— 现在有真通道了

最容易踩的坑：在 v2rayN 点「系统代理」，那只是写进 WinINET，浏览器吃这套，**Node 的 `node:https` 完全不吃**。所以此前无论开不开代理，插件一直是直连。

新增 `proxy` 配置：

| 值 | 含义 |
|---|---|
| `''`（默认） | 直连 |
| `'env'` | 读 `HTTPS_PROXY` / `HTTP_PROXY` 环境变量 |
| `'http://127.0.0.1:10808'` | 走本地 HTTP 代理（可带账号密码 `http://u:p@host:port`） |

实现是 CONNECT 隧道 + 其上 `tls.connect({ servername })`，主机名交给代理解析。三个必踩的坑记在这里：

1. 隧道回来的 TLS socket 必须用**自定义 `http.Agent` 覆盖 `createConnection`** 喂给 http 栈；`agent:false` 和 `socket:` 两条路都会 `ECONNRESET socket hang up`。
2. CONNECT 回调必须 **variadic**（`(...args) => cb(...args)`），写成 `once(fn, arg)` 会把 `cb(null, socket)` 的 socket 吞掉，报 `ERR_MISSING_ARGS`。
3. **代理挂了要自动回落**：只对 "代理本身不可用"（ECONNREFUSED / 代理拒绝隧道 / 连不上代理）静默重试一次直连；站点侧超时**不**回落 —— 否则排队问题会被伪装成"两条路都慢"。

实测对比（同一目标、交替采样、各自新连接）：

| | TLS 握手中位 | TLS 最差 | 首字节中位 | 首字节最差 |
|---|---|---|---|---|
| 直连 | 609ms | 1.76s | 1.42s | 3.14s |
| 代理 10808 | **337ms** | 517ms | 1.96s | **8.72s** |

结论：代理让握手更稳，但站点首字节更抖。**默认仍是直连**；只有在你这条线出现十几秒级握手尖峰时才值得切过去。

### 顺手修掉 v1.2.7 的一个漏

`migrateConfig` 里那份 `shared` 白名单没跟 `SHARED_WRITABLE` 同步，导致 `keepAliveSec` 写进 `config.json` 也读不回来（等于白配，只是靠默认值碰巧生效）。现在补上 `keepAliveSec` / `generateTimeoutMs` / `proxy` 三项。

## 本版新增：连接预热 + 询价落盘 + 耗时诊断（v1.2.7）

v1.2.6 把「每次调用的握手」和「每次询价」压掉了，但漏了两件事：**冷启动的第一次**、以及**重启后缓存清零**。v1.2.7 补的就是这两刀，另外加了一个能把「慢在哪」量出来的诊断脚本。

### 先看结论：出图本身不慢

`scripts/diagnose.mjs` 从 `media/rinko-nai` 的真实文件时间戳反推（832×1216 · 23 步 · 4-5-full）：

```
相邻两张的中位间隔 = 15.2s   ← 含网络 + 排队 + 渲染 + 落盘
```

15 秒一张是这条链路 + 这个模型档位的正常值。**用户感知的「慢」几乎都花在渲染之外。**

同一台机器、同一个接口、同一小时内测到的握手成本：

| 阶段 | 最好 | 最差 |
|---|---|---|
| TCP 建连 | 236ms | 1.39s |
| **TLS 握手** | **459ms** | **12.74s** |
| 冷连接合计 | 1.91s | **39.77s** |
| 热连接合计 | 0.5s | 4.0s |
| 询价往返（冷） | 0.5s | **97.22s** |
| 询价往返（热） | 2.7s | 3.8s |

也就是说：**冷连接不是「慢 3 秒」，是「0.5 秒到 40 秒的赌博」。** DSH 一重启，第一张图就要赌一次；赌输就是几十秒白等，再叠加一次冷询价，单张能拖到两分钟以上。

### 三处改动

| 改动 | 解决什么 | 做法 |
|---|---|---|
| **连接预热** | DSH 启动后第一张图的冷握手 | 挂载 1.2s 后主动打一次免鉴权 `GET /v1/models`，把 TCP+TLS 提前建好；失败按 5s / 15s / 45s 退避重试 3 次 |
| **连接保活** | 隔几分钟再出图又要重赌握手 | `keepAliveSec`（默认 90s）周期性轻打一次 `GET /v1/models`（免鉴权、0 Gems）；出图成功后自动跳过这一拍 |
| **询价落盘** | 重启后缓存清零，首图又要白等一趟询价 | 询价结果落到 `$DSH_HOME/rinko-nai/quote-cache.json`，启动时加载并按 TTL 丢弃过期项；`quote=true` 的主动询价也写进去（v1.2.6 只写守卫那一条路径，导致「先问价再出图」重复询两次） |

新增设置项：

- `keepAliveSec`（默认 `90`，`0` = 关闭）：连接保活间隔。
- 与 v1.2.6 的 `quoteTtlMinutes` / `imageFormat` 共用同一套读写。

### 耗时拆解多了一行

单 Key 出多张时，工具会把「为什么慢」直接说破：

```
⏱ 询价缓存命中 0ms · 站点出图 15.1s · 落盘 4ms · 合计 15.1s · 均 15.1s/张 · 单 Key 串行（建多 Key 可并行）
```

`keys` / `concurrency` 两个字段也进了 `timings`，`rinko_nai_status` 额外回 `warm`（预热状态、耗时、距今秒数）与 `quoteCache`（条目数、TTL、是否已落盘）。

### 诊断脚本

```bash
node scripts/diagnose.mjs          # ①配置 ②历史出图节奏 ③DNS/连接 ④询价 —— 只读，0 Gems
node scripts/diagnose.mjs --full   # 追加 ⑤单张真实出图（免费档参数，正常情况下 0 Gems）
```

输出自带结论段，会直接告诉你：出图中位数是多少、握手成本多少、单 Key 串行亏多少、步数/尺寸/格式还能省多少。
脚本对 Key 打码，除 `--full` 外不产生任何 Gems 消耗。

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

- 新工具 **`rinko_nai_studio`**：传 `scene`（整体/构图/光影）+ `characters[]`（角色卡数组，每张卡 `name` + `tags` + 可选 `negative`）+ 全局 `negative`。填了角色 `negative` 时走 V5 原生 `character_prompts`，否则按 `scene → 角色卡1 → 角色卡2 → … → prompt` 自动拼串。多角色图优先用这个工具。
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
- **`rinko_nai_studio`（v1.2.5，v1.3.3 加角色负面）**：工作室角色卡出图。`scene` + `characters: [{name, tags, negative?}]` + `negative` 分开填；填了角色 `negative` 时用 V5 原生 `character_prompts[].uc` 压串味；多角色优先用它。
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

### 「没超 1024×1024 就免费」是错的 —— 免费与否看档位，不看像素数

询价接口 `POST /ai/generate-image/quote` 会回一个 `pricing_mode` 字段，这是唯一可靠的判据：

- `pricing_mode: "gems_flat"` + `total_gems: 0` → 命中免费档，不扣 Gems
- `pricing_mode: "anlas_formula"` + `total_gems: N` → 按 Anlas 公式折成 Gems，扣钱

而这个 `gems_flat` 只落在**官方分辨率档**上，跟像素总数无关。实测（2026-12-02，`nai.rinko.ai`，
`nai-diffusion-4-5-full`，23 步，CFG 5）：

| 尺寸 | 像素 | 比例 | Gems | pricing_mode |
|---|---|---|---|---|
| **1216×832** | 1,011,712 | 1.462 | **0** | gems_flat |
| **832×1216** | 1,011,712 | 0.684 | **0** | gems_flat |
| **1024×1024** | 1,048,576 | 1.000 | **0** | gems_flat |
| 1024×640 | 655,360 | 1.600 | 55 | anlas_formula |
| 1024×768 | 786,432 | 1.333 | 65 | anlas_formula |
| 768×1024 | 786,432 | 0.750 | 65 | anlas_formula |
| 1280×768 | 983,040 | 1.667 | 80 | anlas_formula |
| 1536×640 | 983,040 | 2.400 | 80 | anlas_formula |
| 1152×896 | 1,032,192 | 1.286 | 85 | anlas_formula |
| 896×1152 | 1,032,192 | 0.778 | 85 | anlas_formula |
| 1344×768 | 1,032,192 | 1.750 | 85 | anlas_formula |
| 1280×896 | 1,146,880 | 1.429 | 95 | anlas_formula |
| 1472×832 | 1,224,704 | 1.769 | 100 | anlas_formula |

**免费档只有三个：1216×832（横）、832×1216（竖）、1024×1024（方）。**

看 1024×640 —— 只有 0.66MP，连 1MP 的一半都不到，照样 55 Gems。所以想改尺寸省钱，
别按像素估算，直接跑扫描脚本。

### 顺手查一下：`scripts/quote-buckets.mjs`

只读询价，0 Gems，不出图，不进图库。默认扫一批常见档位；也可以指定尺寸：

```bash
node scripts/quote-buckets.mjs                 # 扫内置常见档位，把免费的挑出来
node scripts/quote-buckets.mjs 1216 832        # 只问一个尺寸
node scripts/quote-buckets.mjs 1024 1024 768 1024   # 问多个
```

退出码 `0` = 全部免费，`2` = 有付费档位，`1` = 参数或网络错误 —— 可以塞进 shell 脚本里当闸门用。

两个实测细节：脚本**故意不发** `Accept-Encoding: gzip`（不接 decompress 的话响应体是二进制，
`JSON.parse` 会静默失败，字段全变 `undefined`，看上去像站点没返回 Gems）；
每个请求网络类失败会重连一次（keep-alive 可能复用到对端已关闭的隧道，实测 13 个请求里第一次就吃过一次 `ECONNRESET`）。

### 改尺寸不会增删 Gems

「竖图转横图」是把 `832×1216` 和 `1216×832` 互换 —— 像素数完全相同，都在免费档内，
是一次纯旋转，Gems 一分不动。`width` / `height` 改完不需要重启 DSH，插件按 `config.json` 的 mtime 热加载。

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
