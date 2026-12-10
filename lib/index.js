/**
 * dsh-rinko-nai —— YesNAI（nai.rinko.ai）出图插件 · 宿主半
 *
 * 三件事：
 *   1. 工具：`rinko_nai_image`（出图 / 询价）、`rinko_nai_status`（通道状态）
 *   2. 同源 API：`/api/rinko-nai/*`（state / config / login / logout / test / generate / file）
 *   3. 登录即用：账号密码 → 登录换 token → 自动建一把名为 dsh-rinko-nai 的 API Key →
 *      出图全走这把 Key（网站生成端点只认 ynai- Key，不认登录 token，实测 401）。
 *
 * 接口依据（网站 /docs + 控制台 JS 实测）：
 *   · POST {base}/api/ynai/auth/login            {username,password} → {message,data:{access_token}}（7 天有效）
 *   · GET  {base}/api/ynai/user/self             账户信息（余额/图包/积分都这里）
 *   · GET  {base}/api/ynai/user/balance          {data:{balance_gems}}
 *   · GET  {base}/api/ynai/tokens                Key 列表（登录 token）
 *   · POST {base}/api/ynai/tokens                新建 Key {name} → {data:{token:"ynai-…",record}}
 *   · POST {base}/api/ynai/tokens/{id}/key       重新取某把 Key 的明文（= 控制台「Show key」）
 *   · POST {base}/v1/nai/generate-image          出图（Bearer ynai- Key）→ {job, images[b64], image_format}
 *   · POST {base}/ai/generate-image/quote        免费询价
 *   · GET  {base}/v1/models                      模型表（无需鉴权）
 *
 * 本文件只 import node: 内置模块；`@deepseek-ai/dsh-tools` 从宿主树解析（link: 包裸名解析不到）。
 */

import { createRequire } from 'node:module'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync, readdirSync, statSync, unlinkSync, chmodSync } from 'node:fs'
import { inflateSync, inflateRawSync, gunzipSync, brotliDecompressSync } from 'node:zlib'
import { homedir } from 'node:os'
import { join, resolve as pathResolve, sep, dirname, basename } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import http from 'node:http'
import https from 'node:https'
import tls from 'node:tls'
import dns from 'node:dns'

/**
 * ── 网络层：IPv4 优先 + 长连接复用（v1.2.6 提速核心）────────────────────────
 *
 * 站点在 Cloudflare 后面，DNS 会先回两条 AAAA 再回 A。本机 IPv6 不通（国内常见），
 * undici 会挑第一个地址一路等到自己的 10s 连接超时，然后才退回 IPv4 ——
 * 实测单次冷连接因此白等 10.7s。把解析顺序改成 IPv4 优先即可完全绕开。
 *
 * 另外每次调用都重新握手（TCP + TLS）也要 1.3–2.7s；DSH 里两次出图间隔通常几十秒，
 * undici 默认 4s keepAliveTimeout 早就把连接放了。本文件对 JSON 接口改用
 * node:https + 长连接 Agent，热连接只剩 0.5s 左右。
 */
try { dns.setDefaultResultOrder('ipv4first') } catch { /* 老 node 无此 API，忽略 */ }

const AGENT_OPTS = { keepAlive: true, keepAliveMsecs: 30000, maxSockets: 16, family: 4 }
const httpAgent = new http.Agent(AGENT_OPTS)
const httpsAgent = new https.Agent(AGENT_OPTS)

// ---------- 可选代理通道（v1.2.8） ----------------------------------------
/**
 * 为什么需要它：Node 不读 Windows 的系统代理（那套只写给 WinINET/浏览器）。
 * 用户在 v2rayN 里点「系统代理」对 Node 发出的 node:https 请求毫无影响 ——
 * 插件一直是直连。这条通道就是把「你想让它走代理」变成真的能走。
 *
 * 只在 config.proxy 非空时启用；留空则完全走原直连路径，行为一字不变。
 */
function parseProxy(raw) {
  const s = String(raw || '').trim()
  if (!s) return null
  if (s === 'env' || s === 'system') {
    const e = process.env.HTTPS_PROXY || process.env.https_proxy
      || process.env.HTTP_PROXY || process.env.http_proxy || ''
    return e ? parseProxy(e) : null
  }
  let u
  try { u = new URL(s.includes('://') ? s : 'http://' + s) } catch { return null }
  if (!u.hostname) return null
  const secure = u.protocol === 'https:'
  const port = Number(u.port || (secure ? 443 : 80)) || (secure ? 443 : 80)
  let auth = ''
  if (u.username) {
    const cred = decodeURIComponent(u.username) + ':' + decodeURIComponent(u.password || '')
    auth = 'Basic ' + Buffer.from(cred, 'utf8').toString('base64')
  }
  return { secure, host: u.hostname, port, auth, label: `${secure ? 'https' : 'http'}://${u.hostname}:${port}` }
}

/** CONNECT 打隧道，回一个裸 socket。cb 必须 variadic —— 只传一个参数会把 socket 吞掉。 */
function openTunnel(proxy, target, cb) {
  const mod = proxy.secure ? https : http
  const authority = `${target.hostname}:${target.port || 443}`
  const headers = { Host: authority }
  if (proxy.auth) headers['Proxy-Authorization'] = proxy.auth
  let called = false
  const once = (...args) => { if (called) return; called = true; cb(...args) }
  const creq = mod.request({
    host: proxy.host, port: proxy.port, method: 'CONNECT', path: authority,
    headers, agent: false, timeout: 20000,
  })
  creq.on('connect', (res, socket) => {
    if (res.statusCode !== 200) {
      try { socket.destroy() } catch { /* ignore */ }
      return once(new Error(`代理拒绝隧道 ${res.statusCode}（${proxy.label}）—— 代理没开、端口不对，或需要账号密码`))
    }
    once(null, socket)
  })
  creq.on('timeout', () => creq.destroy(new Error('proxy connect timeout')))
  creq.on('error', (e) => once(new Error(`连不上代理 ${proxy.label}：${e.message}`)))
  creq.end()
}

/** 经代理发请求；返回形状与 httpRaw 一致。 */
function proxyRaw(url, { proxy, method, headers, payloadBuf, timeoutMs }) {
  const isTls = url.protocol === 'https:'
  const targetPort = Number(url.port || (isTls ? 443 : 80))
  const reqPath = url.pathname + url.search
  return new Promise((resolve, reject) => {
    let settled = false
    let bodyTimer = null
    const done = (fn, arg) => {
      if (settled) return
      settled = true
      if (bodyTimer) clearTimeout(bodyTimer)
      fn(arg)
    }
    const fail = (error) => done(reject, new Error(`${reqPath} 经代理 ${proxy.label} 请求失败：${String((error && error.message) || error)}`))
    const onResponse = (res) => {
      if (bodyTimer) clearTimeout(bodyTimer)
      bodyTimer = setTimeout(() => done(reject, new Error(
        `${reqPath} 经代理等待站点响应超时（${Math.round(timeoutMs / 1000)}s）—— 代理通了，但站点没在期限内返回（多半在排队）`,
      )), timeoutMs)
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('aborted', fail)
      res.on('error', fail)
      res.on('end', () => {
        let raw = Buffer.concat(chunks)
        const enc = String(res.headers['content-encoding'] || '').toLowerCase()
        try {
          if (enc.includes('br')) raw = brotliDecompressSync(raw)
          else if (enc.includes('gzip')) raw = gunzipSync(raw)
          else if (enc.includes('deflate')) raw = inflateSync(raw)
        } catch { /* 没压缩或已解压：原样用 */ }
        done(resolve, { ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, headers: res.headers, buffer: raw })
      })
    }

    const dispatch = (socketOrNull) => {
      let req
      try {
        if (!isTls) {
          // 明文目标：把完整 URL 交给代理，走绝对 URI 转发
          const h = { ...headers, Host: url.host }
          if (proxy.auth) h['Proxy-Authorization'] = proxy.auth
          req = http.request({
            host: proxy.host, port: proxy.port, method,
            path: url.href, headers: h, agent: false, family: 4,
          }, onResponse)
        } else {
          // 隧道已建好，socket 是 TLS 套接字。必须用自定义 Agent 喂给 http 栈
          // （agent:false + createConnection 那条路会 ECONNRESET，实测坑）
          const agent = new http.Agent({ keepAlive: false, maxSockets: 1 })
          agent.createConnection = () => socketOrNull
          req = http.request({ host: url.hostname, port: targetPort, method, path: reqPath, headers, agent }, onResponse)
        }
      } catch (e) { return fail(e) }
      req.on('error', fail)
      if (payloadBuf) req.write(payloadBuf)
      req.end()
    }

    if (!isTls) return dispatch(null)
    openTunnel(proxy, { hostname: url.hostname, port: targetPort }, (err, socket) => {
      if (err) return done(reject, err)
      const t = tls.connect({ socket, servername: url.hostname, ALPNProtocols: ['http/1.1'] }, () => dispatch(t))
      t.on('error', (e) => done(reject, new Error(`经代理 TLS 握手失败（${url.hostname}）：${e.message}`)))
    })
  })
}

/** 复用的请求核心：JSON 与二进制共用，返回 { ok, status, headers, buffer }。 */
function httpRaw(path, options = {}) {
  const { method = 'GET', body, token, timeoutMs = 120000, connectTimeoutMs = 20000, headers: extraHeaders } = options
  const headers = { ...(extraHeaders || {}) }
  if (token) headers.Authorization = `Bearer ${token}`
  let payloadBuf = null
  if (body !== undefined) {
    payloadBuf = Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body), 'utf8')
    if (!headers['Content-Type']) headers['Content-Type'] = 'application/json'
    headers['Content-Length'] = payloadBuf.length
  }
  // 图片是 base64 文本，压缩率≈0；要 identity 省掉解压 CPU（站点会照办）。
  if (!headers['Accept-Encoding']) headers['Accept-Encoding'] = 'identity'
  const proxyTip = '（若反复超时，可以在设置里配代理，例如 http://127.0.0.1:10808）'
  let target
  try { target = new URL(baseUrl() + path) } catch {
    return Promise.reject(new Error(`${path} 请求失败：站点地址无效（${baseUrl()}）`))
  }
  // v1.2.8：配了代理才走隧道；没配就完全走原来的直连路径
  const px = parseProxy(config && config.proxy)
  if (px && options.noProxy !== true) {
    return proxyRaw(target, { proxy: px, method, headers, payloadBuf, timeoutMs }).catch((error) => {
      const msg = String((error && error.message) || '')
      // 代理没开/端口变了不该把整个插件搞挂 —— 识别出「代理本身不可用」就静默回落直连一次。
      // 注意：站点侧的慢/超时不算代理故障，不回落，免得把排队问题掩盖成两条路都慢。
      const proxyDown = /ECONNREFUSED|ECONNRESET.*proxy|连不上代理|代理拒绝隧道|ECONNRESET 127\.0\.0\.1/i.test(msg)
      if (!proxyDown) throw error
      try { console.warn('[rinko-nai] 代理不可用，本次回落直连：' + msg) } catch { /* ignore */ }
      return httpRaw(path, { ...options, noProxy: true })
    })
  }
  return new Promise((resolve, reject) => {
    const url = target
    const isTls = url.protocol === 'https:'
    const mod = isTls ? https : http
    let phase = 'connect'
    let timer = null
    let settled = false
    const done = (fn, arg) => { if (settled) return; settled = true; if (timer) clearTimeout(timer); fn(arg) }
    const fail = (error) => {
      const code = (error && error.code) || ''
      const aborted = code === 'RR_CONNECT_TIMEOUT' || code === 'RR_BODY_TIMEOUT' || (error && error.name === 'AbortError')
      if (aborted && phase === 'connect') {
        return done(reject, new Error(`${path} 连接站点超时（${Math.round(connectTimeoutMs / 1000)}s）—— 网络连不上，请检查网络或代理后重试${proxyTip}`))
      }
      if (aborted) {
        const isGen = /generate/.test(String(path))
        const detail = isGen
          ? '站点在排队，不是本地网络问题。**不要立刻重跑** —— 先把「站点排队超时，已等 N 秒」这件事告诉用户，'
            + '隔 30 秒以上再决定要不要重试；直接重跑只会把同样的等待再烧一遍。'
            + `也可在设置里调大 generateTimeoutMs（当前 ${Math.round(genTimeoutMs() / 1000)}s）。`
          : '站点较慢或网络不稳'
        return done(reject, new Error(`${path} 等待站点响应超时（已等 ${Math.round(timeoutMs / 1000)}s）—— ${detail}${proxyTip}`))
      }
      return done(reject, new Error(`${path} 请求失败：${error && error.message ? error.message : error} —— 网络连不上，请检查网络或代理后重试`))
    }
    const req = mod.request({
      protocol: url.protocol,
      hostname: url.hostname,
      port: url.port || (isTls ? 443 : 80),
      path: url.pathname + url.search,
      method,
      headers,
      agent: isTls ? httpsAgent : httpAgent,
      family: 4,
    }, (res) => {
      phase = 'body'
      if (timer) clearTimeout(timer)
      timer = setTimeout(() => req.destroy(Object.assign(new Error('body timeout'), { code: 'RR_BODY_TIMEOUT' })), timeoutMs)
      const chunks = []
      res.on('data', (chunk) => chunks.push(chunk))
      res.on('aborted', () => fail(Object.assign(new Error('response aborted'), { code: 'RR_BODY_TIMEOUT' })))
      res.on('error', fail)
      res.on('end', () => {
        let raw = Buffer.concat(chunks)
        const enc = String(res.headers['content-encoding'] || '').toLowerCase()
        try {
          if (enc.includes('br')) raw = brotliDecompressSync(raw)
          else if (enc.includes('gzip')) raw = gunzipSync(raw)
          else if (enc.includes('deflate')) raw = inflateSync(raw)
        } catch { /* 没压缩或已解压：原样用 */ }
        done(resolve, { ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, headers: res.headers, buffer: raw })
      })
    })
    timer = setTimeout(() => req.destroy(Object.assign(new Error('connect timeout'), { code: 'RR_CONNECT_TIMEOUT' })), connectTimeoutMs)
    req.on('error', fail)
    if (payloadBuf) req.write(payloadBuf)
    req.end()
  })
}

/**
 * ── 连接预热（v1.2.7）─────────────────────────────────────────────────────
 *
 * 实测（scripts/diagnose.mjs，2026-12-01，nai.rinko.ai）：
 *   冷连接：TCP 1.39s + TLS 1.65s → 首字节 3.10s
 *   热连接：TCP/TLS 0ms，只剩站点自身 0.66–1.34s
 *
 * 也就是 DSH 每次启动后的第一张图，有整整 3 秒白等在握手上 —— 用户感知就是
 * 「第一次出图特别慢」。这里在插件挂载后的空闲时段主动打一次免鉴权的
 * GET /v1/models，把 TCP+TLS 提前建好；不消耗 Gems、不需要任何凭据。
 */
const warmState = { at: 0, ok: false, ms: 0, error: '' }
let warmupTimer = null
/** apply() 会把宿主 logger 接进来，方便在 DSH 日志里确认预热真的跑了。 */
let warmLog = () => {}
/**
 * v1.2.9：ensureFreeTier() 跑在模块作用域，摸不到 apply() 里那个局部 log()。
 * 于是一次询价失败（ECONNRESET / 5xx）走 catch 分支调 log() 就 ReferenceError，
 * 整个 /generate 变成 {"ok":false,"error":"log is not defined"}，一张图都出不来。
 * 补一个模块级出口，apply() 时接上宿主 logger。
 */
let guardLog = () => {}

function warmupLog(message) {
  try { warmLog(message) } catch { /* ignore */ }
}

async function warmupConnections() {
  const t0 = performance.now()
  try {
    const r = await httpRaw('/v1/models', { timeoutMs: 20000, connectTimeoutMs: 12000 })
    warmState.at = Date.now()
    warmState.ok = r.ok
    warmState.ms = Math.round(performance.now() - t0)
    warmState.error = r.ok ? '' : 'HTTP ' + r.status
  } catch (error) {
    warmState.at = Date.now()
    warmState.ok = false
    warmState.ms = Math.round(performance.now() - t0)
    warmState.error = String((error && error.message) || error)
  }
  warmupLog(`连接预热 ${warmState.ok ? '成功' : '失败'} · ${warmState.ms}ms${warmState.error ? ' · ' + warmState.error : ''}`)
  return warmState
}

/**
 * 后台预热：延迟 delayMs 再跑，避免和 DSH 启动时的其它初始化抢带宽。
 * 失败自动退避重试 3 次（5s / 15s / 45s）—— 这条链路握手实测能从 0.5s 抖到 40s，
 * 一次没成就放弃等于把冷握手的代价留给用户的第一张图。
 */
function scheduleWarmup(delayMs = 1500, attempt = 0) {
  if (warmupTimer) clearTimeout(warmupTimer)
  warmupTimer = setTimeout(() => {
    warmupTimer = null
    warmupConnections()
      .then((st) => {
        if (!st.ok && attempt < 3) {
          scheduleWarmup([5000, 15000, 45000][attempt] || 45000, attempt + 1)
          return
        }
        startKeepAlive()
      })
      .catch(() => { /* 预热失败无所谓，出图时自然会重连 */ })
  }, Math.max(0, delayMs))
  if (warmupTimer.unref) warmupTimer.unref()
}

/**
 * 连接保活（v1.2.7）：按 config.keepAliveSec（默认 90s，0=关）周期性打一次
 * 免鉴权 GET /v1/models。目的是让 TCP+TLS 永远处于「热」状态 ——
 * 否则用户隔几分钟再出图，又要重新赌一次握手，赌输就是十几秒白等。
 */
let keepAliveTimer = null

function startKeepAlive() {
  if (keepAliveTimer) clearTimeout(keepAliveTimer)
  const raw = Number(config.keepAliveSec)
  const interval = Number.isFinite(raw) ? Math.max(0, Math.min(600, Math.round(raw))) : 90
  if (interval === 0) return
  keepAliveTimer = setTimeout(() => {
    keepAliveTimer = null
    // 刚预热/刚出图说明连接是热的，这一拍可以跳过，只续下一拍
    const idle = Date.now() - (warmState.at || 0)
    const tick = idle >= interval * 1000 * 0.8
      ? warmupConnections().catch(() => {})
      : Promise.resolve(warmState)
    tick.then(() => startKeepAlive())
  }, interval * 1000)
  if (keepAliveTimer.unref) keepAliveTimer.unref()
}

function loadDefineTool() {
  const candidates = []
  const push = (p) => { if (p && !candidates.includes(p)) candidates.push(p) }
  try {
    const argv1 = process.argv[1] ? String(process.argv[1]).replace(/\\/g, '/') : ''
    if (argv1) {
      const nm = argv1.lastIndexOf('/node_modules/')
      if (nm >= 0) push(join(argv1.slice(0, nm), 'node_modules', '@deepseek-ai', 'dsh', 'package.json'))
      const i = argv1.lastIndexOf('/')
      if (i >= 0) push(join(argv1.slice(0, i), '..', 'node_modules', '@deepseek-ai', 'dsh', 'package.json'))
    }
  } catch { /* ignore */ }
  const homes = [process.env.DSH_HOME, join(homedir(), '.dsh')].filter(Boolean)
  for (const home of homes) {
    push(join(home, 'package.json'))
    for (const profile of ['web', 'desktop', 'default']) {
      push(join(home, 'profiles', profile, 'package.json'))
      push(join(home, 'profiles', profile, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'))
    }
  }
  push(join(process.cwd(), 'package.json'))
  for (const pkg of candidates) {
    try {
      if (!existsSync(pkg)) continue
      const mod = createRequire(pkg)('@deepseek-ai/dsh-tools')
      const fn = mod && (mod.defineTool || (mod.default && mod.default.defineTool))
      if (typeof fn === 'function') return fn
    } catch { /* try next */ }
  }
  return null
}

const hostDefineTool = loadDefineTool()
const defineTool = typeof hostDefineTool === 'function'
  ? hostDefineTool
  : (() => {
      try { console.warn('[rinko-nai] 未能从宿主解析 @deepseek-ai/dsh-tools，工具注册降级为直通（宿主 API 可能已变）') } catch { /* ignore */ }
      return (tool) => tool
    })()

export const name = 'rinko-nai'
export const inject = ['tools']

const DSH_HOME = process.env.DSH_HOME || join(homedir(), '.dsh')
const DATA_DIR = join(DSH_HOME, 'rinko-nai')
const CONFIG_PATH = join(DATA_DIR, 'config.json')
const MEDIA_DIR = join(DSH_HOME, 'media', 'rinko-nai')
const PLUGIN_DIR = join(dirname(fileURLToPath(import.meta.url)), '..')
const ASSET_DIR = join(PLUGIN_DIR, 'assets')
const API_PREFIX = '/api/rinko-nai'

/** 本插件在网站上自动创建的 Key 的名字（别人登录后也会建自己的这把）。 */
const KEY_NAME = 'dsh-rinko-nai'

/** 支持的站点（同一套接口，账号体系独立、Gems 独立）。 */
const SITES = {
  nai: { id: 'nai', label: 'YesNAI 公益站', baseUrl: 'https://nai.rinko.ai', apiType: 'yesnai' },
  ynai: { id: 'ynai', label: 'YesNAI 主站', baseUrl: 'https://ynai.rinko.ai', apiType: 'yesnai' },
  custom: { id: 'custom', label: '自定义站', baseUrl: '', apiType: 'openai' },
}
const SITE_IDS = Object.keys(SITES)

function defaultSite(id) {
  const meta = SITES[id] || { label: id, baseUrl: '', apiType: 'yesnai' }
  return { label: meta.label, baseUrl: meta.baseUrl, apiType: meta.apiType || 'yesnai', apiKey: '', apiKeys: [], keySource: 'manual', username: '', password: '', multiPerKey: false, img2img: false, batch: false }
}

const DEFAULT_CONFIG = {
  enabled: true,
  activeSite: 'nai',
  sites: { nai: defaultSite('nai'), ynai: defaultSite('ynai') },
  model: 'nai-diffusion-4-5-full',
  width: 832,
  height: 1216,
  steps: 28,
  scale: 5,
  sampler: 'k_euler_ancestral',
  noise_schedule: 'karras',
  negativePrompt: '',
  promptSuffix: '',
  ucPreset: 0,
  qualityToggle: true,
  freeGuard: true,
  // v1.2.6：免费档判定缓存时长（分钟）。同一组参数询价一次就够，0 = 每次重新询价。
  quoteTtlMinutes: 30,
  // v1.2.6：出图返回格式。png 最稳（预览兼容性最好）；webp 体积小约 25%，传输更快。
  imageFormat: 'png',
  // v1.2.7：连接保活间隔（秒）。0 = 关闭。到这条链路握手实测在 0.5s–40s 之间抖，
  // 保持热连接等于把每次出图前的握手赌注摊平掉。
  keepAliveSec: 90,
  // v1.2.8：出图等待超时（毫秒）。站点排队时单张实测 15s（常态）→ 47s（高峰），
  // 偶尔会超过 120s。旧的写死 120s 会在高峰把一次本来能成的请求掐掉，
  // 用户白等两分钟还拿不到图，模型再重跑一遍又是两分钟。
  generateTimeoutMs: 180000,
  // v1.2.8：可选代理通道。'' = 直连（Node 默认，不读系统代理）；
  // 'env' = 读 HTTPS_PROXY 环境变量；也可写 http://127.0.0.1:10808 或带账号密码。
  proxy: '',
}

let config = { ...DEFAULT_CONFIG, sites: { nai: defaultSite('nai'), ynai: defaultSite('ynai') } }
/** 登录会话 token（7 天过期，只做内存缓存；Key 才是长期凭据）。按站点分别缓存。 */
let loginCache = { nai: { token: '', at: 0 }, ynai: { token: '', at: 0 } }
let lastGeneration = null
let PKG_VERSION = '0.0.0'
try { PKG_VERSION = JSON.parse(readFileSync(join(PLUGIN_DIR, 'package.json'), 'utf8')).version || PKG_VERSION } catch { /* ignore */ }
const bridge = { lastSeen: null, count: 0, build: 'v' + PKG_VERSION, lastHost: '' }

/** 取 DSH 当前可访问的 host：优先路由请求里的 Host，其次 DSH_WEB_URL，最后才用本地回环。 */
function publicHost() {
  if (bridge.lastHost) return bridge.lastHost
  const raw = process.env.DSH_WEB_URL || process.env.DSH_PUBLIC_URL || ''
  try {
    const u = new URL(raw)
    if (u.host) return u.host
  } catch { /* ignore */ }
  return '127.0.0.1:1260'
}

/** 把本地图片路径转成"同源可内联渲染"的 Markdown（借 dsh-inline-images 的思路）。 */
function imageInlineMd(p) {
  return '![生成图](http://' + publicHost() + '/api/rinko-nai/file?path=' + encodeURIComponent(String(p)) + ')'
}

/** 给模型一条可直接照做的 present 调用参数，避免它只发路径文字。 */
function presentHint(paths) {
  const files = (Array.isArray(paths) ? paths : []).map((p) => ({ path: String(p), description: '生成图' }))
  return '交付：present ' + JSON.stringify({ files })
}

/** 把耗时拆解渲染成一行，方便判断「慢在站点 / 慢在本地 / 慢在询价」。 */
function timingLine(t) {
  const v = t && typeof t === 'object' ? t : null
  if (!v || !v.total_ms) return ''
  const s = (ms) => (ms >= 1000 ? (ms / 1000).toFixed(1) + 's' : Math.round(ms) + 'ms')
  const quote = v.quote_cached ? '询价缓存命中 0ms' : '询价 ' + s(v.quote_ms)
  const parts = ['⏱ ' + quote, '站点出图 ' + s(v.render_ms), '落盘 ' + s(v.write_ms), '合计 ' + s(v.total_ms)]
  if (v.count > 1) parts.push('均 ' + s(v.total_ms / v.count) + '/张')
  // v1.2.7：并行度直接写出来 —— 单 Key 出 4 张是串行，用户看不见就会以为「站点慢」
  if (v.count > 1) parts.push(v.keys > 1 ? `${v.concurrency} 路并行 / ${v.keys} 把 Key` : '单 Key 串行（建多 Key 可并行）')
  return parts.join(' · ')
}

/**
 * 把请求里的 path 解析成 MEDIA_DIR 内真实存在的文件。
 * 模型抄路径时经常把下划线写成连字符（frieren_otk → frieren-otk），
 * 这里做一次宽松匹配，避免图明明在磁盘上却 404。
 */
function resolveMediaFile(target) {
  const root = pathResolve(MEDIA_DIR)
  const inside = (p) => p === root || p.startsWith(root + sep)
  const abs = pathResolve(String(target || ''))
  if (inside(abs) && existsSync(abs)) return abs

  const name = basename(String(target || ''))
  if (!name) return ''
  const tries = [name]
  if (name.includes('-')) tries.push(name.replace(/-/g, '_'))
  if (name.includes('_')) tries.push(name.replace(/_/g, '-'))
  for (const candidate of tries) {
    const p = pathResolve(root, candidate)
    if (inside(p) && existsSync(p)) return p
  }

  // 最后按「去掉 - / _ 后同名」匹配，兜住模型随手改写文件名的情况。
  const norm = (s) => String(s).toLowerCase().replace(/[-_]/g, '')
  try {
    for (const f of readdirSync(root)) {
      if (norm(f) === norm(name)) {
        const p = pathResolve(root, f)
        if (inside(p) && existsSync(p)) return p
      }
    }
  } catch { /* ignore */ }
  return ''
}

// ---- 配置 ---------------------------------------------------------------

function normalizeSite(site, id) {
  const base = defaultSite(id)
  const s = site && typeof site === 'object' ? site : {}
  return {
    label: typeof s.label === 'string' && s.label.trim() !== '' ? s.label.trim() : base.label,
    baseUrl: typeof s.baseUrl === 'string' && s.baseUrl.trim() !== '' ? s.baseUrl.trim().replace(/\/+$/, '') : base.baseUrl,
    apiType: s.apiType === 'openai' ? 'openai' : (s.apiType === 'yesnai' ? 'yesnai' : base.apiType),
    apiKey: typeof s.apiKey === 'string' ? s.apiKey : '',
    apiKeys: Array.isArray(s.apiKeys) ? s.apiKeys.map((k) => String(k || '').trim()).filter(Boolean) : [],
    keySource: s.keySource === 'auto' ? 'auto' : 'manual',
    username: typeof s.username === 'string' ? s.username : '',
    password: typeof s.password === 'string' ? s.password : '',
    multiPerKey: s.multiPerKey === true,
    img2img: s.img2img === true,
    batch: s.batch === true,
  }
}

/** 旧版单一 baseUrl 的配置迁到 sites 里，别让老用户丢凭据。 */
function migrateConfig(raw) {
  const out = {
    ...DEFAULT_CONFIG,
    sites: { nai: defaultSite('nai'), ynai: defaultSite('ynai') },
  }
  if (!raw || typeof raw !== 'object') return out
  // v1.2.8 修 v1.2.7 的一个漏：这份白名单原来没跟 SHARED_WRITABLE 同步，
  // 导致 keepAliveSec 写进 config.json 也读不回来（等于白配）。
  const shared = [
    'enabled', 'model', 'width', 'height', 'steps', 'scale', 'sampler', 'noise_schedule',
    'negativePrompt', 'promptSuffix', 'ucPreset', 'qualityToggle', 'freeGuard',
    'quoteTtlMinutes', 'imageFormat', 'keepAliveSec', 'generateTimeoutMs', 'proxy',
  ]
  for (const k of shared) if (k in raw) out[k] = raw[k]
  if (typeof out.proxy !== 'string') out.proxy = ''
  else out.proxy = out.proxy.trim()
  if (raw.sites && typeof raw.sites === 'object') {
    for (const sid of SITE_IDS) out.sites[sid] = normalizeSite(raw.sites[sid], sid)
    if (SITE_IDS.includes(raw.activeSite)) out.activeSite = raw.activeSite
    return out
  }
  // 旧扁平结构：按 baseUrl 判断归到哪个站
  let target = 'nai'
  const oldBase = String(raw.baseUrl || '')
  if (oldBase.indexOf('ynai.rinko.ai') >= 0) target = 'ynai'
  out.sites[target] = normalizeSite({
    baseUrl: oldBase || SITES[target].baseUrl,
    apiKey: raw.apiKey,
    keySource: raw.keySource,
    username: raw.username,
    password: raw.password,
  }, target)
  out.activeSite = target
  return out
}

let configMtime = 0

function loadConfig() {
  try {
    if (!existsSync(CONFIG_PATH)) return
    const raw = JSON.parse(readFileSync(CONFIG_PATH, 'utf8'))
    config = migrateConfig(raw)
    try { configMtime = statSync(CONFIG_PATH).mtimeMs } catch { /* ignore */ }
  } catch { /* 坏文件当默认值 */ }
}

/** 配置热加载：外部改了 config.json（比如手动填 Key）无需重启，按 mtime 近零成本重读。 */
function maybeReloadConfig() {
  try {
    const m = statSync(CONFIG_PATH).mtimeMs
    if (m !== configMtime) loadConfig()
  } catch { /* 文件不存在就忽略 */ }
}

function saveConfig() {
  const json = JSON.stringify(config, null, 2)
  try {
    mkdirSync(DATA_DIR, { recursive: true })
    const tmp = CONFIG_PATH + '.tmp'
    try {
      writeFileSync(tmp, json, 'utf8')
      renameSync(tmp, CONFIG_PATH)
    } catch (e) {
      // Windows 上目标文件被占用 / 杀软扫描时 rename 会 EPERM|EBUSY。
      // 旧版这里是裸 catch 直接吞掉：内存里改了、盘上没改，重启后设置"自己变回去"。
      guardLog('配置原子写失败，退化为直写（' + String((e && e.message) || e) + '）')
      writeFileSync(CONFIG_PATH, json, 'utf8')
    }
    try { configMtime = statSync(CONFIG_PATH).mtimeMs } catch { /* ignore */ }
    try { chmodSync(CONFIG_PATH, 0o600) } catch { /* Windows 忽略 */ }
  } catch (e) {
    guardLog('配置写盘失败，本次修改只在内存生效（重启会丢）：' + String((e && e.message) || e))
  }
}

function masked(value) {
  const s = String(value || '')
  if (s === '') return ''
  if (s.length <= 10) return s.slice(0, 3) + '…'
  return s.slice(0, 10) + '…' + s.slice(-4)
}

function activeSiteKey() {
  return SITE_IDS.includes(config.activeSite) ? config.activeSite : 'nai'
}

/** 当前站点的配置对象。 */
function site() {
  maybeReloadConfig()
  const id = activeSiteKey()
  if (!config.sites[id]) config.sites[id] = defaultSite(id)
  return config.sites[id]
}

/** 给设置页的配置：Key/密码只回掩码和「有没有」。 */
function publicConfig() {
  const id = activeSiteKey()
  const s = site()
  const sitesPublic = {}
  for (const sid of SITE_IDS) {
    const st = config.sites[sid] || defaultSite(sid)
    sitesPublic[sid] = {
      id: sid,
      label: st.label || SITES[sid].label,
      baseUrl: st.baseUrl,
      apiType: st.apiType || 'yesnai',
      apiKey: '',
      apiKeyMasked: masked(st.apiKey),
      hasKey: st.apiKey !== '',
      extraKeys: (Array.isArray(st.apiKeys) ? st.apiKeys : []).length,
      extraKeysMasked: (Array.isArray(st.apiKeys) ? st.apiKeys : []).map(masked),
      multiPerKey: st.multiPerKey === true,
      img2img: st.img2img === true,
      batch: st.batch === true,
      keySource: st.keySource,
      username: st.username,
      hasPassword: st.password !== '',
      loggedIn: st.username !== '' && st.password !== '',
    }
  }
  return {
    ...config,
    apiKey: '',
    password: '',
    baseUrl: s.baseUrl,
    activeSite: id,
    sites: sitesPublic,
    apiKeyMasked: masked(s.apiKey),
    hasKey: s.apiKey !== '',
    hasPassword: s.password !== '',
    loggedIn: s.username !== '' && s.password !== '',
  }
}

const SHARED_WRITABLE = [
  'model', 'width', 'height', 'steps', 'scale', 'sampler', 'noise_schedule',
  'negativePrompt', 'promptSuffix', 'ucPreset', 'qualityToggle', 'enabled', 'freeGuard',
  'quoteTtlMinutes', 'imageFormat', 'keepAliveSec', 'generateTimeoutMs', 'proxy',
]

function applyUpdate(body, opts = {}) {
  const src = body && typeof body === 'object' ? body : {}
  const next = { ...config, sites: { ...config.sites } }
  for (const key of SHARED_WRITABLE) {
    if (!(key in src)) continue
    const v = src[key]
    if (key === 'model' || key === 'sampler' || key === 'noise_schedule') {
      if (typeof v === 'string' && v.trim() !== '') next[key] = v.trim()
      continue
    }
    if (key === 'negativePrompt' || key === 'promptSuffix') { if (typeof v === 'string') next[key] = v; continue }
    if (key === 'width' || key === 'height' || key === 'steps' || key === 'scale' || key === 'ucPreset') {
      const n = Number(v)
      if (Number.isFinite(n)) next[key] = n
      continue
    }
    if (key === 'quoteTtlMinutes') {
      const n = Number(v)
      if (Number.isFinite(n)) next[key] = Math.max(0, Math.min(1440, Math.round(n)))
      continue
    }
    if (key === 'keepAliveSec') {
      const n = Number(v)
      if (Number.isFinite(n)) next[key] = Math.max(0, Math.min(600, Math.round(n)))
      continue
    }
    if (key === 'generateTimeoutMs') {
      const n = Number(v)
      if (Number.isFinite(n)) next[key] = Math.max(30000, Math.min(600000, Math.round(n)))
      continue
    }
    if (key === 'proxy') {
      // 传空串 = 回到直连；也可传 'env' 或 http://127.0.0.1:10808
      if (typeof v === 'string') {
        const s2 = v.trim()
        if (s2 === '' || s2 === 'env' || s2 === 'system' || parseProxy(s2)) next[key] = s2
      }
      continue
    }
    if (key === 'imageFormat') {
      if (v === 'png' || v === 'webp') next[key] = v
      continue
    }
    if (key === 'qualityToggle' || key === 'enabled' || key === 'freeGuard') next[key] = Boolean(v)
  }
  // 切站点
  if (typeof src.activeSite === 'string' && SITE_IDS.includes(src.activeSite)) next.activeSite = src.activeSite
  // 站点级字段：作用于「当前站点」（含刚切的站点）
  const targetId = SITE_IDS.includes(src.activeSite) ? src.activeSite : (SITE_IDS.includes(next.activeSite) ? next.activeSite : activeSiteKey())
  const cur = { ...(next.sites[targetId] || defaultSite(targetId)) }
  if (typeof src.baseUrl === 'string' && src.baseUrl.trim() !== '') cur.baseUrl = src.baseUrl.trim().replace(/\/+$/, '')
  if (typeof src.apiKey === 'string' && src.apiKey.trim() !== '') { cur.apiKey = src.apiKey.trim(); cur.keySource = 'manual' }
  if (typeof src.username === 'string') cur.username = src.username.trim()
  if (typeof src.password === 'string' && src.password.trim() !== '') cur.password = src.password.trim()
  if (typeof src.label === 'string' && src.label.trim() !== '') cur.label = src.label.trim()
  if (src.apiType === 'openai' || src.apiType === 'yesnai') cur.apiType = src.apiType
  if (typeof src.multiPerKey === 'boolean') cur.multiPerKey = src.multiPerKey
  if (typeof src.img2img === 'boolean') cur.img2img = src.img2img
  if (typeof src.batch === 'boolean') cur.batch = src.batch
  if (Array.isArray(src.apiKeys)) cur.apiKeys = src.apiKeys.map((k) => String(k || '').trim()).filter(Boolean)
  else if (typeof src.apiKeys === 'string') cur.apiKeys = src.apiKeys.split(/[\r\n,]+/).map((k) => k.trim()).filter(Boolean)
  if (opts.clearKeys === true) cur.apiKeys = []
  if (opts.clearKey === true) { cur.apiKey = ''; cur.keySource = 'manual' }
  if (opts.clearPassword === true) cur.password = ''
  next.sites[targetId] = cur
  if (opts.clearKey === true || opts.clearPassword === true) loginCache[targetId] = { token: '', at: 0 }
  config = next
  saveConfig()
  return publicConfig()
}

// ---- HTTP 基础 ----------------------------------------------------------

function baseUrl() {
  const raw = String(site().baseUrl || SITES[activeSiteKey()].baseUrl).trim()
  return raw.replace(/\/+$/, '') || SITES[activeSiteKey()].baseUrl
}

/** 允许外部浏览器打开的域名（只放行本插件支持的站点，防止被当跳板 ）。 */
function allowedOrigins() {
  const set = new Set()
  for (const id of SITE_IDS) {
    try { set.add(new URL((config.sites[id] && config.sites[id].baseUrl) || SITES[id].baseUrl).host) } catch { /* ignore */ }
  }
  return set
}

/** 用系统默认浏览器打开网址（Windows: start；macOS: open；Linux: xdg-open）。 */
function openExternal(url) {
  const u = new URL(String(url))
  if (!allowedOrigins().has(u.host)) throw new Error('不在允许的站点范围内：' + u.host)
  const opener = process.platform === 'win32'
    ? { cmd: 'cmd', args: ['/c', 'start', '', u.toString()] }
    : process.platform === 'darwin'
      ? { cmd: 'open', args: [u.toString()] }
      : { cmd: 'xdg-open', args: [u.toString()] }
  const child = spawn(opener.cmd, opener.args, { detached: true, stdio: 'ignore' })
  child.unref()
  return u.toString()
}

function escapeAttr(v) {
  return String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

/** 清理过期的支付跳转临时页（pay-*.html），避免越攒越多。 */
function cleanupPayFiles(maxAgeMs) {
  let names = []
  try { names = readdirSync(DATA_DIR) } catch { return }
  const now = Date.now()
  for (const name of names) {
    if (!/^pay-\d+\.html$/.test(name)) continue
    const full = join(DATA_DIR, name)
    try { if (now - statSync(full).mtimeMs > maxAgeMs) unlinkSync(full) } catch { /* ignore */ }
  }
}

// ---- 图片元数据解析（法术解析 / 从图片导入参数） --------------------------

function decodePngTextData(type, data) {
  if (type === 'tEXt') {
    const z = data.indexOf(0)
    if (z < 0) return null
    return { keyword: data.toString('latin1', 0, z), text: data.toString('utf8', z + 1) }
  }
  if (type === 'zTXt') {
    const z = data.indexOf(0)
    if (z < 0 || z + 2 > data.length) return null
    const keyword = data.toString('latin1', 0, z)
    const compMethod = data[z + 1]
    let body = data.subarray(z + 2)
    if (compMethod === 0) { try { body = inflateSync(body) } catch { return { keyword, text: '' } } }
    return { keyword, text: body.toString('utf8') }
  }
  if (type === 'iTXt') {
    let p = 0
    const kend = data.indexOf(0, p); if (kend < 0) return null
    const keyword = data.toString('latin1', p, kend); p = kend + 1
    const compFlag = data[p]; p += 1; p += 1 // compFlag, compMethod
    const lend = data.indexOf(0, p); p = lend + 1
    const tend = data.indexOf(0, p); p = tend + 1
    let body = data.subarray(p)
    if (compFlag === 1) { try { body = inflateSync(body) } catch { return { keyword, text: '' } } }
    return { keyword, text: body.toString('utf8') }
  }
  return null
}

function readPngTexts(buf) {
  const out = {}
  let pos = 8
  while (pos + 12 <= buf.length) {
    const len = buf.readUInt32BE(pos)
    const type = buf.toString('latin1', pos + 4, pos + 8)
    const dataStart = pos + 8
    if (dataStart + len > buf.length) break
    if (type === 'tEXt' || type === 'iTXt' || type === 'zTXt') {
      const pair = decodePngTextData(type, buf.subarray(dataStart, dataStart + len))
      if (pair && pair.keyword) out[pair.keyword] = pair.text
    }
    if (type === 'IEND') break
    pos = dataStart + len + 4
  }
  return out
}

function parseA1111(text) {
  if (!text || typeof text !== 'string') return {}
  const out = {}
  const lines = text.trim().split(/\r?\n/)
  const last = lines[lines.length - 1] || ''
  let paramsPart = ''
  let promptPart = text.trim()
  if (/Steps:\s*\d+/i.test(last)) { paramsPart = last; promptPart = lines.slice(0, -1).join('\n').trim() }
  const negLine = promptPart.indexOf('Negative prompt:')
  if (negLine >= 0) {
    out.prompt = promptPart.slice(0, negLine).trim()
    out.negative = promptPart.slice(negLine + 'Negative prompt:'.length).trim()
  } else if (promptPart) { out.prompt = promptPart }
  const g = (re) => { const m = paramsPart.match(re); return m ? m[1].trim() : undefined }
  const steps = g(/Steps:\s*(\d+)/i); if (steps) out.steps = Number(steps)
  const scale = g(/CFG scale:\s*([\d.]+)/i); if (scale) out.scale = Number(scale)
  const seed = g(/Seed:\s*(\d+)/i); if (seed) out.seed = Number(seed)
  const sampler = g(/Sampler:\s*([^,]+)/i); if (sampler) out.sampler = sampler.trim()
  const size = paramsPart.match(/Size:\s*(\d+)\s*x\s*(\d+)/i); if (size) { out.width = Number(size[1]); out.height = Number(size[2]) }
  const model = g(/Model:\s*([^,]+)/i); if (model) out.model = model.trim()
  return out
}

function parseJpegExif(buf) {
  if (!(buf[0] === 0xff && buf[1] === 0xd8)) return null
  let i = 2
  let exifStart = -1
  while (i + 4 < buf.length) {
    if (buf[i] !== 0xff) { i++; continue }
    const marker = buf[i + 1]
    if (marker === 0xda) break
    const size = buf.readUInt16BE(i + 2)
    if (marker === 0xe1 && buf.toString('latin1', i + 4, i + 8) === 'Exif') { exifStart = i + 10; break }
    i += 2 + size
  }
  if (exifStart < 0) return null
  const tiff = buf.subarray(exifStart)
  const le = tiff.toString('latin1', 0, 2) === 'II'
  const u16 = (o) => le ? tiff.readUInt16LE(o) : tiff.readUInt16BE(o)
  const u32 = (o) => le ? tiff.readUInt32LE(o) : tiff.readUInt32BE(o)
  const out = {}
  try {
    const ifd0 = u32(4)
    const n = u16(ifd0)
    for (let k = 0; k < n; k++) {
      const e = ifd0 + 2 + k * 12
      const tag = u16(e)
      const type = u16(e + 2)
      const count = u32(e + 4)
      let valOff = e + 8
      if (type === 2 && count > 4) valOff = u32(e + 8)
      if (tag === 0x010e) out.description = tiff.toString('utf8', valOff, valOff + count).replace(/\0+$/, '')
      if (tag === 0x9286) {
        const body = tiff.subarray(valOff + 8, valOff + count)
        out.userComment = body.toString('utf8').replace(/\0+$/, '').trim()
      }
    }
  } catch { return out }
  return out
}

function extractImageParams(buf) {
  if (!buf || !buf.length) return { ok: false, error: '没收到图片数据' }
  const params = {}
  const meta = { keys: [] }
  let format = 'unknown'
  const isPng = buf.length > 8 && buf[0] === 0x89 && buf.toString('latin1', 1, 4) === 'PNG'
  const isJpeg = buf.length > 2 && buf[0] === 0xff && buf[1] === 0xd8
  if (isPng) {
    const texts = readPngTexts(buf)
    meta.keys = Object.keys(texts)
    if (texts.Comment) {
      try {
        const j = JSON.parse(texts.Comment)
        format = 'novelai'
        if (j.prompt) params.prompt = j.prompt
        if (j.uc) params.negative = j.uc
        else if (j.negative_prompt) params.negative = j.negative_prompt
        if (j.steps) params.steps = j.steps
        if (j.scale !== undefined) params.scale = j.scale
        if (j.seed !== undefined) params.seed = j.seed
        if (j.sampler) params.sampler = j.sampler
        if (j.width) params.width = j.width
        if (j.height) params.height = j.height
        if (j.noise_schedule) params.noise_schedule = j.noise_schedule
        if (j.model_name) params.model = j.model_name
      } catch { /* not json */ }
    }
    if (!params.prompt && texts.parameters) {
      const a = parseA1111(texts.parameters)
      Object.keys(a).forEach((k) => { if (a[k] !== undefined && params[k] === undefined) params[k] = a[k] })
      if (a.prompt) format = 'a1111'
    }
    if (!params.prompt && texts.Description) { params.prompt = texts.Description; if (format === 'unknown') format = 'a1111' }
    if (texts.Software) meta.software = texts.Software
    if (texts.Source) meta.source = texts.Source
    if (texts['YesNAI-Provenance']) {
      try {
        const prov = JSON.parse(texts['YesNAI-Provenance'])
        meta.provenance = { job_id: prov.job_id, image_sha256: prov.image_sha256 }
        if (prov.metadata) {
          const m = JSON.parse(Buffer.from(prov.metadata, 'base64').toString('utf8'))
          const gp = m.generation && m.generation.parameters ? m.generation.parameters : null
          if (gp) {
            if (params.seed === undefined && gp.seed !== undefined) params.seed = gp.seed
            if (!params.sampler && gp.sampler) params.sampler = gp.sampler
            if (!params.negative && gp.negative_prompt) params.negative = gp.negative_prompt
            if (!params.model && m.generation.model) params.model = m.generation.model
          }
        }
      } catch { /* ignore */ }
    }
  } else if (isJpeg) {
    const exif = parseJpegExif(buf)
    if (exif) {
      meta.keys = Object.keys(exif)
      if (exif.userComment && /Steps:/i.test(exif.userComment)) {
        const a = parseA1111(exif.userComment); Object.assign(params, a); format = 'a1111'
      } else if (exif.userComment) { params.prompt = exif.userComment; format = 'a1111' }
      if (!params.prompt && exif.description) params.prompt = exif.description
    }
  } else {
    return { ok: false, error: '暂支持 PNG / JPEG（NovelAI、A1111 格式）。其它格式还没支持。' }
  }
  const found = Object.keys(params).filter((k) => params[k] !== undefined && params[k] !== '').length
  if (found === 0) return { ok: false, error: '这张图里没读到生成参数（可能被抹掉元数据了）。', meta }
  return { ok: true, format, params, meta }
}

// ---- 图片工具箱（放大 / 增强 / 标注） -------------------------------------

const TOOL_DEFS = {
  upscale: { path: '/ai/upscale', req_type: null },
  emotion: { path: '/ai/augment-image', req_type: 'emotion' },
  'bg-removal': { path: '/ai/augment-image', req_type: 'bg-removal' },
  colorize: { path: '/ai/augment-image', req_type: 'colorize' },
  declutter: { path: '/ai/augment-image', req_type: 'declutter' },
  lineart: { path: '/ai/augment-image', req_type: 'lineart' },
  sketch: { path: '/ai/augment-image', req_type: 'sketch' },
  'wd-tagger': { path: '/ai/annotate-image', req_type: 'wd-tagger' },
  canny: { path: '/ai/annotate-image', req_type: 'canny' },
  depth: { path: '/ai/annotate-image', req_type: 'depth' },
  openpose: { path: '/ai/annotate-image', req_type: 'openpose' },
}

async function requestRaw(path, options = {}) {
  const { method = 'POST', body, token, timeoutMs = 120000, connectTimeoutMs = 20000 } = options
  const r = await httpRaw(path, { method, body, token, timeoutMs, connectTimeoutMs })
  return { ok: r.ok, status: r.status, contentType: String(r.headers['content-type'] || ''), buffer: r.buffer }
}

function detectImageSize(buf) {
  if (buf && buf.length > 24 && buf[0] === 0x89 && buf.toString('latin1', 1, 4) === 'PNG') {
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) }
  }
  if (buf && buf.length > 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) { i++; continue }
      const m = buf[i + 1]
      const len = buf.readUInt16BE(i + 2)
      if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
        return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) }
      }
      i += 2 + len
    }
  }
  return null
}

/** 极简 ZIP 解包（stored / deflate），够用于站点工具返回的 ZIP。 */
function unzipEntries(buf) {
  let eocd = -1
  for (let i = buf.length - 22; i >= 0 && i > buf.length - 70000; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break }
  }
  if (eocd < 0) return null
  const count = buf.readUInt16LE(eocd + 10)
  let off = buf.readUInt32LE(eocd + 16)
  const out = []
  for (let k = 0; k < count; k++) {
    if (off + 46 > buf.length || buf.readUInt32LE(off) !== 0x02014b50) break
    const method = buf.readUInt16LE(off + 10)
    const compSize = buf.readUInt32LE(off + 20)
    const nameLen = buf.readUInt16LE(off + 28)
    const extraLen = buf.readUInt16LE(off + 30)
    const commentLen = buf.readUInt16LE(off + 32)
    const localOff = buf.readUInt32LE(off + 42)
    const name = buf.toString('utf8', off + 46, off + 46 + nameLen)
    if (localOff + 30 <= buf.length && buf.readUInt32LE(localOff) === 0x04034b50) {
      const lNameLen = buf.readUInt16LE(localOff + 26)
      const lExtraLen = buf.readUInt16LE(localOff + 28)
      const dataStart = localOff + 30 + lNameLen + lExtraLen
      let data = buf.subarray(dataStart, dataStart + compSize)
      if (method === 8) { try { data = inflateRawSync(data) } catch { data = Buffer.alloc(0) } }
      out.push({ name, data: Buffer.from(data) })
    }
    off += 46 + nameLen + extraLen + commentLen
  }
  return out
}

function saveBuffer(data, prefix) {
  mkdirSync(MEDIA_DIR, { recursive: true })
  const at = stamp()
  const file = join(MEDIA_DIR, `${prefix}-${at}-${Math.floor(Math.random() * 100000)}.png`)
  writeFileSync(file, data)
  return file
}

async function runImageTool(tool, image, opts) {
  const def = TOOL_DEFS[tool]
  if (!def) return { ok: false, error: '未知工具：' + tool }
  const b64 = String(image || '').replace(/^data:[^,]*,/, '')
  if (!b64) return { ok: false, error: '没有收到图片' }
  const srcBuf = Buffer.from(b64, 'base64')
  const { token } = await credentials()
  let body
  if (tool === 'upscale') {
    const size = detectImageSize(srcBuf) || {}
    body = {
      image: b64,
      width: Number(opts && opts.width) || size.width || 1024,
      height: Number(opts && opts.height) || size.height || 1024,
      scale: Number(opts && opts.scale) === 2 ? 2 : 4,
    }
  } else {
    body = { image: b64, req_type: def.req_type }
  }
  const r = await requestRaw(def.path, { method: 'POST', body, token, timeoutMs: 240000 })
  if (!r.ok) {
    let msg = 'HTTP ' + r.status
    try { msg += ' · ' + describeError(r.status, JSON.parse(r.buffer.toString('utf8'))) } catch { /* ignore */ }
    return { ok: false, error: msg }
  }
  const ct = (r.contentType || '').toLowerCase()
  const isZip = r.buffer.length > 4 && r.buffer[0] === 0x50 && r.buffer[1] === 0x4b
  if (isZip) {
    const entries = unzipEntries(r.buffer) || []
    const files = []
    for (const en of entries) {
      if (/\.(png|jpe?g|webp)$/i.test(en.name)) files.push(saveBuffer(en.data, 'tool-' + tool))
    }
    if (!files.length) return { ok: false, error: '工具返回了 ZIP 但没有图片' }
    return { ok: true, tool, files }
  }
  if (ct.includes('json')) {
    try { return { ok: true, tool, data: JSON.parse(r.buffer.toString('utf8')) } }
    catch { return { ok: true, tool, text: r.buffer.toString('utf8').slice(0, 2000) } }
  }
  const files = [saveBuffer(r.buffer, 'tool-' + tool)]
  return { ok: true, tool, files }
}



/**
 * epay 是「POST 表单跳转」的支付网关：下单后拿到 pay_url + 一组隐藏参数，
 * 前端要构造表单 POST 过去。这里把表单写成本地 HTML，再用系统浏览器打开，
 * 让用户在真实浏览器里完成支付（付款仍在网关页面，插件不碰钱）。
 */
function openPaymentForm(payUrl, params) {
  try {
    const pu = new URL(payUrl)
    if (!/^https?:$/.test(pu.protocol)) throw new Error('支付网关协议异常')
  } catch (error) {
    throw new Error('支付网关地址无效：' + String((error && error.message) || error))
  }
  const inputs = Object.keys(params || {})
    .map((k) => `<input type="hidden" name="${escapeAttr(k)}" value="${escapeAttr(params[k])}">`)
    .join('\n')
  const html = `<!doctype html><meta charset="utf-8"><title>正在跳转支付…</title>
<body style="font-family:system-ui;padding:32px;color:#333">
<p>正在跳转到支付页面，如果没有自动跳转，请点下面按钮。</p>
<form id="pay" action="${escapeAttr(payUrl)}" method="POST" target="_self">
${inputs}
<button type="submit" style="padding:10px 22px;font-size:15px;border-radius:8px;border:1px solid #888;cursor:pointer">前往支付</button>
</form>
<script>document.getElementById('pay').submit()</script>
</body>`
  try { cleanupPayFiles(60 * 60 * 1000) } catch { /* ignore */ }
  mkdirSync(DATA_DIR, { recursive: true })
  const file = join(DATA_DIR, 'pay-' + Date.now() + '.html')
  writeFileSync(file, html, 'utf8')
  const opener = process.platform === 'win32'
    ? { cmd: 'cmd', args: ['/c', 'start', '', file] }
    : process.platform === 'darwin'
      ? { cmd: 'open', args: [file] }
      : { cmd: 'xdg-open', args: [file] }
  spawn(opener.cmd, opener.args, { detached: true, stdio: 'ignore' }).unref()
  return file
}

const ERROR_HINTS = {
  INVALID_API_TOKEN: 'API Key 无效或已停用（网站控制台 → API 密钥）',
  MODEL_NOT_ALLOWED: '这把 API Key 的模型白名单里没有该模型',
  API_TOKEN_DAILY_GEMS_LIMIT_EXCEEDED: '这把 Key 今日 Gems 额度已用尽',
  API_TOKEN_TOTAL_GEMS_LIMIT_EXCEEDED: '这把 Key 的 Gems 总额度已用尽',
  TOKEN_FREE_ONLY: '这把 Key 只允许免费出图，付费请求被拒',
  INSUFFICIENT_GEMS: '账户 Gems 余额不足',
}

function describeError(status, data) {
  const errObj = data && typeof data === 'object' ? data.error : null
  const code = (errObj && (errObj.code || errObj.type)) || (data && data.code) || ''
  const msg = (errObj && errObj.message) || (data && data.message) || ''
  const parts = [`HTTP ${status}`]
  if (code) parts.push(String(code))
  const hint = code ? ERROR_HINTS[code] : ''
  if (hint) parts.push(hint)
  else if (status === 502 || status === 503 || status === 504) parts.push('网站上游暂时不可用，过一会儿再试')
  else if (status === 429) parts.push('被限流：请求太频繁或这把 Key 今日额度用尽，稍等再试')
  if (msg) parts.push(String(msg).slice(0, 300))
  return parts.join(' · ')
}

/**
 * 带一次重试的请求包装：只对「连接层抖动」（fetch failed / ECONNRESET）重试，
 * 不改写 HTTP 语义（502/401 这类服务端明确答复照原样返回）。新建 Key 那种
 * 非幂等调用显式传 retries: 0，避免一次抖动建出两把。
 */
async function request(path, options = {}) {
  const retries = options.retries === undefined ? 1 : Math.max(0, Number(options.retries) || 0)
  let attempt = 0
  for (;;) {
    try {
      return await requestOnce(path, options)
    } catch (error) {
      const message = String((error && error.message) || error)
      const transient = message.includes('请求失败') || message.includes('fetch failed') || message.includes('ECONNRESET') || message.includes('socket hang up')
      if (attempt >= retries || !transient) throw error
      attempt += 1
      await new Promise((resolve) => setTimeout(resolve, 400 * attempt))
    }
  }
}

async function requestOnce(path, options = {}) {
  const r = await httpRaw(path, options)
  const text = r.buffer.length === 0 ? '' : r.buffer.toString('utf8')
  let data = null
  if (text !== '') {
    try { data = JSON.parse(text) } catch { data = null }
  }
  return { ok: r.ok, status: r.status, data, text }
}

/** 网站的返回形状统一剥一层：{message,data:…} → data。 */
function unwrap(data) {
  if (data && typeof data === 'object' && 'data' in data && !('error' in data)) return data.data
  return data
}

/** 取二进制（画廊缩略图/原图代理用），不走 JSON 解析。 */
async function requestBinary(path, options = {}) {
  const { token, timeoutMs = 30000 } = options
  const r = await httpRaw(path, { token, timeoutMs })
  return {
    ok: r.ok,
    status: r.status,
    contentType: String(r.headers['content-type'] || 'application/octet-stream'),
    buffer: r.buffer,
  }
}

/** 账户总览：余额 + 图包额度规则 + 自动 Key 的用量。 */
async function runAccount() {
  const account = await fetchAccount()
  const out = { ok: true, account: account.account || null, balance: account.balance || null }
  if (account.selfError) out.selfError = account.selfError
  try {
    const packs = await sessionRequest('/api/ynai/image-packs', { timeoutMs: 30000 })
    if (packs.ok) out.packs = unwrap(packs.data) || packs.data
    else out.packsError = describeError(packs.status, packs.data)
  } catch (error) { out.packsError = String((error && error.message) || error) }
  try {
    const tokens = await listTokens()
    const mine = tokens.find((t) => t && t.name === KEY_NAME && t.status === 'active')
    out.autoKey = mine
      ? {
          id: mine.id,
          used_gems_today: mine.used_gems_today,
          used_gems_total: mine.used_gems_total,
          daily_gems_limit: mine.daily_gems_limit,
          total_gems_limit: mine.total_gems_limit,
          max_gems_per_request: mine.max_gems_per_request,
          allowed_models: mine.allowed_models,
        }
      : null
    out.tokenCount = tokens.length
  } catch (error) { out.tokenListError = String((error && error.message) || error) }
  return out
}

/** 站内画廊（公开作品）：支持 offset / limit / rating。 */
async function runGallery(query) {
  const limit = Math.min(48, Math.max(1, Number(query.limit) || 12))
  const offset = Math.max(0, Number(query.offset) || 0)
  const rating = String(query.rating || '').trim()
  const params = new URLSearchParams({ limit: String(limit), offset: String(offset) })
  if (rating !== '') params.set('rating', rating)
  const r = await sessionRequest('/api/ynai/gallery/artworks?' + params.toString(), { timeoutMs: 40000 })
  if (!r.ok) return { ok: false, error: describeError(r.status, r.data) }
  const data = unwrap(r.data) || {}
  const items = Array.isArray(data.items) ? data.items : []
  return {
    ok: true,
    total: Number(data.total || items.length),
    offset,
    limit,
    rating,
    items: items.map((item) => ({
      id: item.public_id,
      title: item.title || '',
      rating: item.rating || '',
      tags: Array.isArray(item.tags) ? item.tags.slice(0, 8) : [],
      author: item.author ? (item.author.display_name || item.author.username || '') : '',
      width: item.width,
      height: item.height,
      views: item.view_count,
      likes: item.like_count,
      thumb: item.thumbnail_url || '',
      media: item.media_url || '',
      published: item.published_at || '',
    })),
  }
}

/** Gems 流水。 */
async function runLedger(query) {
  const limit = Math.min(50, Math.max(1, Number(query.limit) || 12))
  const r = await sessionRequest('/api/ynai/wallet/ledger?limit=' + limit, { timeoutMs: 30000 })
  if (!r.ok) return { ok: false, error: describeError(r.status, r.data) }
  const data = unwrap(r.data) || {}
  const items = Array.isArray(data.items) ? data.items : []
  return {
    ok: true,
    items: items.map((item) => ({
      id: item.id,
      type: item.event_type || '',
      amount: item.amount_gems,
      balanceAfter: item.balance_after_gems,
      note: item.note || '',
      at: item.created_at || '',
    })),
  }
}

/** 站内活动（公益站常有主题活动），只读。 */
async function runActivities(query) {
  const limit = Math.min(30, Math.max(1, Number(query.limit) || 10))
  const r = await sessionRequest('/api/ynai/activities?limit=' + limit, { timeoutMs: 30000 })
  if (!r.ok) return { ok: false, error: describeError(r.status, r.data) }
  const data = unwrap(r.data) || {}
  const items = Array.isArray(data.items) ? data.items : []
  return {
    ok: true,
    items: items.map((a) => ({
      id: a.id,
      title: a.title || '',
      summary: a.summary || '',
      description: a.description || '',
      status: a.status || '',
      phase: a.phase || '',
      startsAt: a.starts_at || '',
      endsAt: a.ends_at || '',
      enrolled: a.enrolled === true,
      awardedGems: a.awarded_gems,
    })),
  }
}

/** 充值信息（是否开启在线充值、支付方式、金额档、比例）。 */
async function runTopupInfo() {
  const r = await sessionRequest('/api/ynai/payments/topup-info', { timeoutMs: 25000 })
  if (!r.ok) return { ok: false, error: describeError(r.status, r.data) }
  return { ok: true, info: unwrap(r.data) || r.data }
}

/** 充值报价：给定金额（分）估算 Gems。 */
async function runTopupQuote(moneyCents) {
  const cents = Math.round(Number(moneyCents))
  if (!Number.isFinite(cents) || cents <= 0) return { ok: false, error: '金额无效' }
  const r = await sessionRequest('/api/ynai/payments/quote', { method: 'POST', body: { money_cents: cents }, timeoutMs: 25000 })
  if (!r.ok) return { ok: false, error: describeError(r.status, r.data) }
  return { ok: true, quote: unwrap(r.data) || r.data }
}

/** 下单并打开支付页（epay 表单跳转）。钱在网关页面付，插件只负责发起。 */
async function runCreatePay(moneyCents, method) {
  const cents = Math.round(Number(moneyCents))
  if (!Number.isFinite(cents) || cents <= 0) return { ok: false, error: '金额无效' }
  const payMethod = String(method || 'alipay')
  const r = await sessionRequest('/api/ynai/payments/epay/order', {
    method: 'POST',
    body: { money_cents: cents, payment_method: payMethod },
    timeoutMs: 30000,
  })
  if (!r.ok) return { ok: false, error: describeError(r.status, r.data) }
  const order = unwrap(r.data) || r.data || {}
  if (!order.pay_url || !order.params) return { ok: false, error: '下单成功但没拿到支付地址' }
  const file = openPaymentForm(order.pay_url, order.params)
  return {
    ok: true,
    orderId: order.id,
    tradeNo: order.trade_no,
    gems: order.gems,
    moneyCents: order.money_cents,
    expiresAtUnix: order.expires_at_unix,
    openedFile: file,
  }
}

/** 买图包：{packs: n}，直接扣 Gems 换图包张数。 */
async function runBuyPacks(packs) {
  const n = Math.round(Number(packs))
  if (!Number.isFinite(n) || n <= 0) return { ok: false, error: '图包数量无效' }
  const r = await sessionRequest('/api/ynai/image-packs/purchase', {
    method: 'POST',
    body: { packs: n },
    timeoutMs: 30000,
    retries: 0, // 花钱的操作不重试，避免重复购买
  })
  if (!r.ok) return { ok: false, error: describeError(r.status, r.data) }
  const data = unwrap(r.data) || r.data || {}
  return { ok: true, result: data }
}


async function login(username, password) {
  const r = await request('/api/ynai/auth/login', {
    method: 'POST',
    body: { username, password },
    timeoutMs: 30000,
  })
  const payload = unwrap(r.data) || {}
  const token = payload.access_token
  if (!r.ok || !token) throw new Error('登录失败：' + describeError(r.status, r.data))
  loginCache[activeSiteKey()] = { token, at: Date.now() }
  return token
}

function siteCache() {
  const id = activeSiteKey()
  if (!loginCache[id]) loginCache[id] = { token: '', at: 0 }
  return loginCache[id]
}

async function ensureLoginToken() {
  const s = site()
  const label = SITES[activeSiteKey()].label
  if (!s.username || !s.password) throw new Error(`${label} 账号密码没填全（设置 → Rinko NAI → 登录）`)
  const cache = siteCache()
  if (cache.token !== '' && Date.now() - cache.at < 24 * 60 * 60 * 1000) return cache.token
  return login(s.username, s.password)
}

/** 清掉当前站点的登录缓存。 */
function resetLogin() { loginCache[activeSiteKey()] = { token: '', at: 0 } }

/**
 * 带登录态的请求：遇到 401（缓存的登录 token 提前失效）自动重新登录并重试一次，
 * 免去用户手动"重新获取 Key"才能恢复账号信息。
 */
async function sessionRequest(path, options = {}) {
  let session = await ensureLoginToken()
  let r = await request(path, Object.assign({}, options, { token: session }))
  if (!r.ok && r.status === 401) {
    resetLogin()
    session = await ensureLoginToken()
    r = await request(path, Object.assign({}, options, { token: session }))
  }
  return r
}

async function fetchAccount() {
  const out = {}
  try {
    const self = await sessionRequest('/api/ynai/user/self', { timeoutMs: 20000 })
    if (self.ok) out.account = unwrap(self.data) || self.data
    else out.selfError = describeError(self.status, self.data)
  } catch (error) { out.selfError = String((error && error.message) || error) }
  try {
    const balance = await sessionRequest('/api/ynai/user/balance', { timeoutMs: 20000 })
    if (balance.ok) out.balance = unwrap(balance.data) || balance.data
    else out.balanceError = describeError(balance.status, balance.data)
  } catch (error) { out.balanceError = String((error && error.message) || error) }
  return out
}

async function listTokens() {
  const r = await sessionRequest('/api/ynai/tokens', { timeoutMs: 20000 })
  if (!r.ok) throw new Error('读 Key 列表失败：' + describeError(r.status, r.data))
  const arr = unwrap(r.data)
  return Array.isArray(arr) ? arr : []
}

/**
 * 拿一把可用的 ynai- Key：
 *   1. 手动填过 Key → 直接用；
 *   2. 登录态下找同名 active Key → POST /tokens/{id}/key 重新取明文；
 *   3. 没有 → POST /tokens 新建一把（免费，不扣费）。
 * 自动取到的 Key 会存进 config（keySource='auto'），之后重启不用重新登录。
 */
async function obtainApiKey() {
  const s = site()
  if (s.apiKey !== '') {
    return { token: s.apiKey, kind: s.keySource === 'auto' ? 'auto-key' : 'api-key' }
  }
  const tokens = await listTokens()
  const mine = tokens.find((t) => t && t.name === KEY_NAME && t.status === 'active')
  let key = ''
  let r
  if (mine) {
    r = await sessionRequest(`/api/ynai/tokens/${mine.id}/key`, { method: 'POST', timeoutMs: 20000 })
    if (r.ok) {
      const payload = unwrap(r.data) || {}
      key = payload.key || payload.token || ''
    }
    if (key === '') throw new Error('重新取 Key 失败：' + describeError(r.status, r.data))
  } else {
    r = await sessionRequest('/api/ynai/tokens', {
      method: 'POST',
      body: { name: KEY_NAME },
      timeoutMs: 20000,
      // 建 Key 不是幂等操作：一次连接抖动就重发会多建一把同名 Key，这里不重试
      retries: 0,
    })
    if (!r.ok) throw new Error('自动创建 Key 失败：' + describeError(r.status, r.data))
    const payload = unwrap(r.data) || {}
    key = payload.token || payload.key || ''
  }
  if (key === '') throw new Error('网站没返回 Key 明文')
  s.apiKey = key
  s.keySource = 'auto'
  saveConfig()
  return { token: key, kind: 'auto-key' }
}

/** 出图凭据：手动 Key 优先；否则登录链路自动建/取。 */
async function credentials() {
  const s = site()
  if (s.apiKey !== '') {
    return { token: s.apiKey, kind: s.keySource === 'auto' ? 'auto-key' : 'api-key' }
  }
  if (s.username && s.password) return obtainApiKey()
  throw new Error(`${SITES[activeSiteKey()].label} 还没有配置凭据：设置 → Rinko NAI 用账号密码登录（会自动建 Key），或手动填 ynai- API Key`)
}

/** 自动 Key 失效时的恢复：清掉旧 Key → 重新登录 → 重新取/建。 */
async function recoverAutoKey() {
  const s = site()
  loginCache[activeSiteKey()] = { token: '', at: 0 }
  if (s.keySource === 'auto') s.apiKey = ''
  else throw new Error('手动填的 Key 失效了，请到设置页换一把')
  saveConfig()
  return obtainApiKey()
}

function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)) }

/**
 * 当前站点可用 Key 池（主 Key + 额外 Key，去重）。
 * 站点对单 Key 有并发限制，多 Key 时每把 Key 同时只跑一张 → 靠 Key 数提升并发。
 */
async function keyPool() {
  const s = site()
  const list = []
  const push = (k, kind) => {
    const v = String(k || '').trim()
    if (v && !list.some((x) => x.token === v)) list.push({ token: v, kind: kind || 'api-key' })
  }
  if (s.apiKey) push(s.apiKey, s.keySource === 'auto' ? 'auto-key' : 'api-key')
  for (const k of (Array.isArray(s.apiKeys) ? s.apiKeys : [])) push(k, 'api-key')
  if (list.length === 0) {
    if (s.username && s.password) {
      const c = await obtainApiKey()
      push(c.token, c.kind)
    } else {
      throw new Error(`${SITES[activeSiteKey()].label} 还没有配置凭据：设置 → Rinko NAI 用账号密码登录（会自动建 Key），或手动填 ynai- API Key`)
    }
  }
  return list
}

/** 一键多 Key：登录态下为当前账号批量新建 N 把 API Key，并入多 Key 池。 */
async function mintKeys(count) {
  const s = site()
  const n = Math.max(1, Math.min(10, Math.round(Number(count) || 4)))
  const created = []
  const errors = []
  for (let i = 0; i < n; i++) {
    try {
      const r = await sessionRequest('/api/ynai/tokens', {
        method: 'POST',
        body: { name: `${KEY_NAME}-${Date.now().toString(36)}-${i}` },
        timeoutMs: 20000,
        retries: 0,
      })
      if (!r.ok) { errors.push(describeError(r.status, r.data)); continue }
      const payload = unwrap(r.data) || {}
      const key = payload.token || payload.key || ''
      if (key) created.push(key)
      else errors.push('站点没返回 Key 明文')
    } catch (e) { errors.push(String((e && e.message) || e)) }
  }
  const existing = Array.isArray(s.apiKeys) ? s.apiKeys.slice() : []
  for (const k of created) if (k !== s.apiKey && existing.indexOf(k) < 0) existing.push(k)
  s.apiKeys = existing
  saveConfig()
  return {
    ok: created.length > 0,
    created: created.length,
    extraKeys: s.apiKeys.length,
    masked: s.apiKeys.map(masked),
    errors: errors.length ? errors : undefined,
  }
}

// ---- 出图 ---------------------------------------------------------------

function clampInt(value, min, max, fallback) {
  const n = Math.round(Number(value))
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, n))
}

/**
 * v1.2.8：出图等待超时（毫秒），可配。
 * 站点是同步协议 —— 连接一直挂着直到图算完，所以超时短了就是白白掐断一次本来会成功的请求。
 * 实测：常态 15s、高峰 47s、极端排队会破 120s。默认给到 180s。
 */
function genTimeoutMs() {
  const n = Number(config.generateTimeoutMs)
  if (!Number.isFinite(n)) return 180000
  return Math.max(30000, Math.min(600000, Math.round(n)))
}

/**
 * 结构化分栏 -> 单条 NAI prompt。
 * 顺序遵循「标准」：整体(scene) -> Character 1 -> Character 2 -> characters[] -> prompt(附加)。
 * 每栏内部换行/逗号统一成 ", "，空项丢弃；各栏原样保留，不合并、不改写。
 *
 * v1.2.5：角色栏支持对象卡 { name, tags }（与 xmfu.cc studio 的角色卡一致）：
 *   - name 作为该角色的首个 tag（例如 "girl" / "frieren"）
 *   - tags 是该角色的定妆串
 * 也兼容旧写法：纯字符串 / 数组字符串 / character_1 / character_2。
 */
function flatTags(v) {
  const s = String(v == null ? '' : v).trim()
  if (s === '') return []
  return s.split(/[\r\n]+|[,，]+/).map((x) => x.trim()).filter(Boolean)
}

function composePrompt(args) {
  const a = args || {}
  const flat = flatTags
  const flatCharacter = (c) => {
    if (c == null) return []
    if (typeof c !== 'object') return flat(c)
    const tags = c.tags !== undefined ? c.tags : (c.prompt !== undefined ? c.prompt : c.tag)
    const name = c.name !== undefined ? c.name : c.character
    return [...flat(name), ...flat(tags)]
  }
  // 用循环追加而不是 push(...arr)：超长 prompt 会撑爆展开运算符的实参栈上限。
  const out = []
  const add = (items) => { for (const item of items) out.push(item) }
  add(flat(a.scene || a.overall))
  add(flatCharacter(a.character_1 || a.char1))
  add(flatCharacter(a.character_2 || a.char2))
  if (Array.isArray(a.characters)) for (const c of a.characters) add(flatCharacter(c))
  add(flat(a.prompt))
  return out.join(', ')
}

/**
 * v1.3.3：收集角色卡，供 NAI V5 原生 character_prompts 使用。
 * 兼容字符串卡 / 对象卡 / character_1 / character_2。
 * 对象卡新增：negative（角色专属负面，映射到 API 的 uc）、center（可选位置）。
 */
function collectCharacterCards(args) {
  const a = args || {}
  const cards = []
  const pushCard = (v) => {
    if (v == null) return
    if (typeof v !== 'object') {
      cards.push({ name: '', tags: String(v), negative: '', center: null })
      return
    }
    const name = String(v.name !== undefined ? v.name : (v.character !== undefined ? v.character : '') || '')
    const tags = String(v.tags !== undefined ? v.tags : (v.prompt !== undefined ? v.prompt : (v.tag !== undefined ? v.tag : '')) || '')
    const negative = String(
      v.negative !== undefined ? v.negative
        : (v.uc !== undefined ? v.uc : (v.negative_prompt !== undefined ? v.negative_prompt : '')) || '',
    )
    let center = null
    if (v.center && typeof v.center === 'object') {
      const x = Number(v.center.x)
      const y = Number(v.center.y)
      if (Number.isFinite(x) && Number.isFinite(y)) center = { x, y }
    }
    cards.push({ name, tags, negative, center })
  }
  pushCard(a.character_1 || a.char1)
  pushCard(a.character_2 || a.char2)
  if (Array.isArray(a.characters)) for (const c of a.characters) pushCard(c)
  return cards
}

function buildPayload(args) {
  const a = args || {}
  const suffix = String(config.promptSuffix || '').trim()
  let rawPrompt = ''
  const cards = collectCharacterCards(a)
  // 只有填入角色负面/位置时切到原生 character_prompts；否则维持旧的拼串行为，零回归。
  const useNativeCharacters = cards.some((c) => c.negative !== '' || c.center)
  let input
  let characterPrompts = null
  if (useNativeCharacters) {
    const baseParts = []
    for (const s of flatTags(a.scene || a.overall)) baseParts.push(s)
    for (const s of flatTags(a.prompt)) baseParts.push(s)
    rawPrompt = baseParts.join(', ')
    input = suffix === '' ? rawPrompt : suffix + (rawPrompt === '' ? '' : ', ') + rawPrompt
    characterPrompts = []
    for (const c of cards) {
      const parts = [...flatTags(c.name), ...flatTags(c.tags)]
      if (parts.length === 0) continue
      const item = { prompt: parts.join(', ') }
      if (c.negative !== '') item.uc = c.negative
      if (c.center) item.center = c.center
      characterPrompts.push(item)
    }
    if (characterPrompts.length === 0) throw new Error('角色卡是空的（character_prompts 至少要有一张卡的 name/tags）')
  } else {
    rawPrompt = composePrompt(a)
    if (rawPrompt === '') throw new Error('prompt 是空的（scene / characters[].tags / character_1 / character_2 / prompt 至少要填一个）')
    input = suffix === '' ? rawPrompt : suffix + ', ' + rawPrompt
  }
  const negative = String(
    args && args.negative !== undefined && String(args.negative).trim() !== ''
      ? args.negative
      : config.negativePrompt || '',
  ).trim()
  const seedArg = args && args.seed !== undefined && args.seed !== null && String(args.seed).trim() !== ''
    ? Math.floor(Number(args.seed))
    : NaN
  const seed = Number.isFinite(seedArg) && seedArg >= 0 ? seedArg : Math.floor(Math.random() * 4294967295)
  // v1.2.6：image_format 可省下约 1/4 传输体积（实测 png 1.66MB → webp 1.25MB）。
  // 默认仍是 png —— webp 在部分宿主预览里兼容性差一点，要更快再切。
  const fmtRaw = String((args && (args.image_format || args.imageFormat)) || config.imageFormat || 'png').toLowerCase()
  const imageFormat = fmtRaw === 'webp' ? 'webp' : 'png'
  const payload = {
    input,
    model: String((args && args.model) || config.model || 'nai-diffusion-4-5-full'),
    action: 'generate',
    parameters: {
      width: clampInt(args && args.width, 64, 1600, clampInt(config.width, 64, 1600, 832)),
      height: clampInt(args && args.height, 64, 1600, clampInt(config.height, 64, 1600, 1216)),
      steps: clampInt(args && args.steps, 1, 50, clampInt(config.steps, 1, 50, 28)),
      n_samples: clampInt(args && args.count, 1, 4, 1),
      sampler: String((args && args.sampler) || config.sampler || 'k_euler_ancestral'),
      scale: Number.isFinite(Number(args && args.scale)) ? Number(args.scale) : Number(config.scale) || 5,
      seed,
      negative_prompt: negative,
      noise_schedule: String((args && args.noise_schedule) || config.noise_schedule || 'karras'),
      qualityToggle: config.qualityToggle !== false,
      ucPreset: Number(config.ucPreset) || 0,
      image_format: imageFormat,
    },
  }
  if (characterPrompts) payload.parameters.character_prompts = characterPrompts
  return { payload, seed, prompt: rawPrompt, imageFormat }
}

/**
 * 付费确认码：一次性、5 分钟过期。付费请求被拦时生成，用户亲自把码交给模型，模型带 paid_code 重试才放行。
 * 模型猜不到码，也无法自己生成——确保「要付费必须先问过用户」是硬门槛，而非模型自觉。
 */
const paidConfirms = new Map() // code -> { expiresAt, used }
function makePaidCode() {
  // 6 位数字，避免误读；冲突时重试
  for (;;) {
    const code = String(Math.floor(100000 + Math.random() * 900000))
    if (!paidConfirms.has(code)) {
      paidConfirms.set(code, { expiresAt: Date.now() + 5 * 60 * 1000, used: false })
      return code
    }
  }
}
function consumePaidCode(code) {
  const c = String(code || '').trim()
  const entry = paidConfirms.get(c)
  if (!entry) return false
  if (entry.used || Date.now() > entry.expiresAt) { paidConfirms.delete(c); return false }
  paidConfirms.delete(c) // 一次性：用过即废
  return true
}
function prunePaidCodes() {
  const now = Date.now()
  for (const [c, e] of paidConfirms) if (e.used || now > e.expiresAt) paidConfirms.delete(c)
}

/**
 * 免费档守卫：出图前先询价（0 Gems），若本次生成会扣 Gems 就拦下，要求用户亲自确认。
 * - 默认一律免费；付费必须用户给确认码（模型无法自行放行）
 * - config.freeGuard === false 可整体关闭（不推荐，等于放弃付费保护）
 * - args.paid_code 为有效确认码时才放行本次付费
 * - OpenAI 兼容站不支持 quote，跳过
 * - 询价失败/异常时放行（quote 是只读接口，避免站点抖动把正常出图搞挂）
 *
 * v1.2.6 提速：询价往返实测 0.5–3.8s，而「同样参数会不会花钱」在几分钟内不会变。
 * 判定结果按「站点+模型+尺寸+步数+采样器+CFG」缓存在 config.quoteTtlMinutes（默认 30 分钟）内，
 * 缓存命中直接放行 —— 守卫强度不变（第一次仍询价、付费仍需确认码），只是不再每次白等一趟。
 * 返回本次预估 cost（Gems），供调用方记录。
 *
 * v1.2.7：缓存从「纯内存」升级成「内存 + 落盘」。
 * v1.2.6 的缓存在 DSH 一重启就清空，于是每个新会话的第一张图又要白等 0.5–3.8s 询价。
 * 现在写到 $DSH_HOME/rinko-nai/quote-cache.json，重启后 30 分钟内同参数直接命中 0ms。
 * 守卫强度不变：过期条目启动时就被丢掉，真付费仍然要用户给确认码。
 */
const QUOTE_CACHE_PATH = join(DATA_DIR, 'quote-cache.json')
const quoteCache = new Map() // signature -> { at, cost }
let quoteCacheLoaded = false
let quoteFlushTimer = null

function loadQuoteCache() {
  if (quoteCacheLoaded) return
  quoteCacheLoaded = true
  try {
    const raw = JSON.parse(readFileSync(QUOTE_CACHE_PATH, 'utf8'))
    if (!raw || typeof raw !== 'object') return
    const ttl = quoteTtlMs()
    const now = Date.now()
    for (const sig of Object.keys(raw)) {
      const v = raw[sig]
      const at = Number(v && v.at)
      if (!Number.isFinite(at)) continue
      if (ttl > 0 && now - at >= ttl) continue
      quoteCache.set(sig, { at, cost: Number(v.cost) || 0 })
    }
  } catch { /* 没有缓存文件 / 内容损坏：当作空缓存，下次询价重建 */ }
}

/** 落盘去抖：同一批连续询价只写一次文件。 */
function flushQuoteCache() {
  if (quoteFlushTimer) return
  quoteFlushTimer = setTimeout(() => {
    quoteFlushTimer = null
    try {
      const obj = {}
      for (const [sig, v] of quoteCache) obj[sig] = { at: v.at, cost: v.cost }
      writeFileSync(QUOTE_CACHE_PATH, JSON.stringify(obj), 'utf8')
    } catch { /* 磁盘写不进去不影响内存缓存 */ }
  }, 1200)
  if (quoteFlushTimer.unref) quoteFlushTimer.unref()
}

/**
 * v1.2.7：把任意一次询价结果写进缓存（含用户主动 quote=true 的那条路径）。
 * v1.2.6 只在免费档守卫内部写缓存，于是「先 quote 问价、再真出图」会重复询价两次。
 */
function rememberQuote(payload, quote) {
  try {
    const raw = quote && (quote.total_gems !== undefined ? quote.total_gems : (quote.job && quote.job.cost_gems))
    const cost = Number(raw || 0)
    if (!Number.isFinite(cost)) return
    const probe = JSON.parse(JSON.stringify(payload))
    probe.parameters.n_samples = 1
    delete probe.parameters.image_format
    loadQuoteCache()
    quoteCache.set(quoteSignature(probe), { at: Date.now(), cost })
    if (quoteCache.size > 50) {
      for (const k of [...quoteCache.keys()].slice(0, quoteCache.size - 50)) quoteCache.delete(k)
    }
    flushQuoteCache()
  } catch { /* 缓存失败不影响询价结果 */ }
}

function quoteSignature(payload) {
  const p = (payload && payload.parameters) || {}
  return [baseUrl(), payload && payload.model, p.width, p.height, p.steps, p.sampler, p.scale].join('|')
}

function quoteTtlMs() {
  const min = Number(config.quoteTtlMinutes)
  return (Number.isFinite(min) ? Math.max(0, Math.min(1440, min)) : 30) * 60 * 1000
}

async function ensureFreeTier(args, payload, trace) {
  if (config.freeGuard === false) return 0
  if ((site().apiType || 'yesnai') === 'openai') return 0
  prunePaidCodes()
  const probe = JSON.parse(JSON.stringify(payload))
  probe.parameters.n_samples = 1
  // 输出格式不影响价格，询价时去掉，免得老站点不认这个字段
  delete probe.parameters.image_format
  const sig = quoteSignature(probe)
  const ttl = quoteTtlMs()
  loadQuoteCache()
  const cached = ttl > 0 ? quoteCache.get(sig) : null
  let cost
  if (cached && Date.now() - cached.at < ttl) {
    cost = cached.cost
    if (trace) { trace.quoteMs += 0; trace.quoteCached = true }
    if (cost <= 0) return 0 // 缓存判定免费 → 直接放行，不再问一次
  } else {
    const t0 = performance.now()
    let r
    try {
      const cred = await credentials()
      const sendQuote = () => request('/ai/generate-image/quote', { method: 'POST', body: probe, token: cred.token, timeoutMs: 30000 })
      try {
        r = await sendQuote()
      } catch (e1) {
        // v1.2.9：keep-alive 复用到对端已关掉的隧道时，会话第一条请求必吃 ECONNRESET。
        // 重连重试一次就正常 —— 不该因此放弃守卫，更不该把整张图搞挂。
        guardLog('免费档守卫：询价首轮失败，重连重试（' + String((e1 && e1.message) || e1) + '）')
        r = await sendQuote()
      }
    } catch (e) {
      guardLog('免费档守卫：询价失败，放行（' + String((e && e.message) || e) + '）')
      if (trace) trace.quoteMs += performance.now() - t0
      return 0
    }
    if (trace) trace.quoteMs += performance.now() - t0
    if (!r.ok) { guardLog('免费档守卫：询价返回 ' + r.status + '，放行'); return 0 }
    const q = unwrap(r.data) || r.data || {}
    const raw = q.total_gems !== undefined ? q.total_gems : (q.job && q.job.cost_gems)
    cost = Number(raw || 0)
    if (!Number.isFinite(cost)) cost = 0
    quoteCache.set(sig, { at: Date.now(), cost })
    // 组合数很小（模型×尺寸×步数），但换着参数试也别让它无限长
    if (quoteCache.size > 50) {
      for (const k of [...quoteCache.keys()].slice(0, quoteCache.size - 50)) quoteCache.delete(k)
    }
    flushQuoteCache()
    if (cost <= 0) return 0 // 免费档，直接放行
  }
  // 已经拿到有效确认码 → 本次放行（码已被消费）
  if (args && args.paid_code && consumePaidCode(args.paid_code)) {
    guardLog('免费档守卫：确认码有效，放行付费 ' + cost + ' Gems')
    return cost
  }
  // 无码 / 码无效 → 拦下并生成新确认码，要求先问用户
  const code = makePaidCode()
  const p = probe.parameters
  const invalidCode = args && args.paid_code ? '\n⚠ 你上次给的确认码无效或已过期（一次性、5 分钟内有效），已重新生成一个。' : ''
  throw new Error(
    '⛔ 本次出图需要 ' + cost + ' Gems（账户余额有限），按用户要求「尽量不付费、要付费必须先问过本人」，已拦下，没有生成任何图片。\n' +
    '当前参数：模型 ' + probe.model + ' · ' + p.width + '×' + p.height + ' · ' + p.steps + ' 步。' + invalidCode + '\n' +
    '【必须先问用户】把下面这段原样发给用户，等用户明确同意后再继续：\n' +
    '  「这次出图要花 ' + cost + ' Gems。确认付费请回复确认码 ' + code + '（5 分钟内有效，只能用一次）；不想花钱就让我改用免费档参数（4-5-full / 832×1216 / ≤28 步 / 1 张）。」\n' +
    '只有用户明确回复了这个确认码，才允许再次调用本工具并传 paid_code:' + code + '。绝对不要自己替用户决定付费，也不要 guessing 确认码。\n' +
    '（永久关闭这道保护：设置里把 freeGuard 设为 false —— 不推荐）',
  )
}

function stamp() {
  const d = new Date()
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}

function safeName(value) {
  const text = String(value || '')
    .replace(/[\\/:*?"<>|\s]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return text.slice(0, 48)
}

/** 按文件头嗅探图片扩展名（不同模型可能回 png/jpg/webp）。 */
function sniffImageExt(buf) {
  if (buf.length >= 8 && buf[0] === 0x89 && buf.toString('latin1', 1, 4) === 'PNG') return 'png'
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8) return 'jpg'
  if (buf.length >= 12 && buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') return 'webp'
  if (buf.length >= 6 && buf.toString('latin1', 0, 3) === 'GIF') return 'gif'
  return 'png'
}

function writeImages(images, prefix) {
  mkdirSync(MEDIA_DIR, { recursive: true })
  const at = stamp()
  const paths = []
  images.forEach((b64, index) => {
    const buf = Buffer.from(String(b64), 'base64')
    const ext = sniffImageExt(buf)
    let file = join(MEDIA_DIR, `${prefix}-${at}-${index}.${ext}`)
    let n = 0
    // 同一秒内重复出图（批量循环/快速重试）别让后一张盖掉前一张
    while (existsSync(file)) { n += 1; file = join(MEDIA_DIR, `${prefix}-${at}-${index}-r${n}.${ext}`) }
    writeFileSync(file, buf)
    paths.push(file)
  })
  return paths
}

function parseImages(data) {
  // 2026-11-20 实测：出图成功时网站回 job.status = "charged"（不是 "succeeded"），
  // 原版死等 "succeeded" 导致 200 也被当失败。改成：有图就算成功，缺图才报错。
  const job = (data && data.job) || {}
  const images = Array.isArray(data && data.images) ? data.images : []
  if (images.length === 0) {
    throw new Error('这次没出成功：' + JSON.stringify({ status: job.status, cost_gems: job.cost_gems }).slice(0, 300))
  }
  return { job, images }
}

/** 网站语义错误（JSON、带 code/message）→ 不盲目重试；空体 / CDN "error code: xxx" → 算抽风，可重试。 */
function isStructuredError(r) {
  const d = r && r.data
  if (d && typeof d === 'object') return true
  const t = String((r && r.text) || '').trim()
  if (t === '') return false
  if (/^error code:/i.test(t)) return false
  return true
}

/** 用指定 Key 出一张（幂等键每张复用；429 退避一次；auto-key 401 自动换）。 */
async function generateWithKey(payload, seedValue, keyObj, trace) {
  const type = site().apiType || 'yesnai'
  if (type === 'openai') return openaiGenerate(payload, keyObj, trace)
  return yesnaiGenerate(payload, seedValue, keyObj, trace)
}

/** YesNAI 兼容协议（/v1/nai/generate-image）。 */
async function yesnaiGenerate(payload, seedValue, keyObj, trace) {
  const p = JSON.parse(JSON.stringify(payload))
  p.parameters.n_samples = 1
  p.parameters.seed = Number(seedValue) % 4294967295
  const idemKey = randomUUID()
  let key = keyObj.token
  const t0 = performance.now()
  const call = (retries) => request('/v1/nai/generate-image', { method: 'POST', body: p, token: key, timeoutMs: genTimeoutMs(), retries, headers: { 'Idempotency-Key': idemKey } })
  let r = await call(1)
  if (!r.ok && r.status === 401 && keyObj.kind === 'auto-key') {
    const rec = await recoverAutoKey()
    key = rec.token
    keyObj.token = key
    if (rec.kind) keyObj.kind = rec.kind
    r = await call(0)
  }
  if (!r.ok && r.status === 429) { await sleep(2500); r = await call(0) }
  if (trace) trace.renderMs += performance.now() - t0
  if (!r.ok) throw new Error('生成失败：' + describeError(r.status, r.data))
  const { job, images } = parseImages(r.data)
  return { job, images, format: (r.data && r.data.image_format) || 'png' }
}

/** OpenAI 兼容协议（POST {base}/v1/images/generations，Bearer Key）。 */
async function openaiGenerate(payload, keyObj, trace) {
  const par = payload.parameters || {}
  const body = {
    model: payload.model,
    prompt: payload.input,
    n: 1,
    size: `${par.width || 1024}x${par.height || 1024}`,
    response_format: 'b64_json',
  }
  if (par.negative_prompt) body.negative_prompt = par.negative_prompt
  const idemKey = randomUUID()
  const t0 = performance.now()
  const call = (retries) => request('/v1/images/generations', { method: 'POST', body, token: keyObj.token, timeoutMs: genTimeoutMs(), retries, headers: { 'Idempotency-Key': idemKey } })
  let r = await call(1)
  if (!r.ok && r.status === 429) { await sleep(2500); r = await call(0) }
  if (trace) trace.renderMs += performance.now() - t0
  if (!r.ok) throw new Error('生成失败：' + describeError(r.status, r.data))
  const raw = r.data || {}
  let arr = []
  if (Array.isArray(raw.data)) arr = raw.data
  else if (Array.isArray(raw.images)) arr = raw.images
  else {
    const u = unwrap(raw)
    if (u && Array.isArray(u.data)) arr = u.data
    else if (Array.isArray(u)) arr = u
  }
  const images = []
  for (const it of arr) {
    if (it && it.b64_json) images.push(it.b64_json)
    else if (it && it.url) {
      try {
        const resp = await fetch(it.url, { signal: AbortSignal.timeout(60000) })
        images.push(Buffer.from(await resp.arrayBuffer()).toString('base64'))
      } catch { /* skip un-downloadable */ }
    } else if (typeof it === 'string') images.push(it)
  }
  if (images.length === 0) throw new Error('站点没返回图片（OpenAI 适配器）')
  return { job: { cost_gems: 0 }, images, format: 'png' }
}

/** multipart/form-data 请求（OpenAI /images/edits 用）。 */
async function requestMultipart(path, { fields = {}, file, token, timeoutMs = 120000 } = {}) {
  const controller = new AbortController()
  let phase = 'connect'
  let timer = setTimeout(() => controller.abort(), 20000)
  try {
    const form = new FormData()
    for (const k of Object.keys(fields)) form.append(k, String(fields[k]))
    if (file && file.buffer) form.append(file.field || 'image', new Blob([file.buffer], { type: file.mime || 'image/png' }), file.name || 'image.png')
    const headers = {}
    if (token) headers.Authorization = `Bearer ${token}`
    const resp = await fetch(baseUrl() + path, { method: 'POST', headers, body: form, signal: controller.signal })
    clearTimeout(timer); phase = 'body'; timer = setTimeout(() => controller.abort(), timeoutMs)
    const text = await resp.text()
    let data = null
    try { data = text ? JSON.parse(text) : null } catch { data = null }
    return { ok: resp.ok, status: resp.status, data, text }
  } catch (error) {
    const aborted = error && (error.name === 'AbortError' || String(error.message || '').includes('abort'))
    if (aborted && phase === 'connect') throw new Error(`连接站点超时：${path}`)
    if (aborted) throw new Error(`等待站点响应超时：${path}`)
    throw new Error(`${path} 请求失败：${(error && error.message) || error}`)
  } finally { clearTimeout(timer) }
}

/** 解析「本地路径 / data URI / 裸 base64」为 {buffer,mime,ext}。 */
function loadImageInput(input) {
  const s = String(input || '').trim()
  if (s === '') throw new Error('image 是空的：请传本地图片路径，或 data:image/...;base64,...')
  const looksB64 = s.startsWith('data:') || (!s.includes(':') && !s.includes('\\') && !s.includes('/') && s.length > 200)
  if (looksB64) {
    const b64 = s.replace(/^data:[^,]*,/, '')
    const buf = Buffer.from(b64, 'base64')
    return { buffer: buf, mime: 'image/png', ext: 'png' }
  }
  const abs = pathResolve(s)
  if (!existsSync(abs)) throw new Error('找不到图片文件：' + s)
  const buffer = readFileSync(abs)
  const ext = sniffImageExt(buffer)
  return { buffer, mime: ext === 'jpg' ? 'image/jpeg' : 'image/' + ext, ext }
}

/** OpenAI 兼容图生图（/images/edits，multipart）。 */
async function openaiEdit(payload, keyObj, img) {
  const par = payload.parameters || {}
  const fields = { model: payload.model, prompt: payload.input, n: 1, size: `${par.width || 1024}x${par.height || 1024}`, response_format: 'b64_json' }
  const file = { field: 'image', buffer: img.buffer, mime: img.mime, name: 'image.' + img.ext }
  let r = await requestMultipart('/v1/images/edits', { fields, file, token: keyObj.token, timeoutMs: genTimeoutMs() })
  if (!r.ok && r.status === 429) { await sleep(2500); r = await requestMultipart('/v1/images/edits', { fields, file, token: keyObj.token, timeoutMs: genTimeoutMs() }) }
  if (!r.ok) throw new Error('图生图失败：' + describeError(r.status, r.data))
  const raw = r.data || {}
  let arr = Array.isArray(raw.data) ? raw.data : (Array.isArray(raw.images) ? raw.images : [])
  const images = []
  for (const it of arr) {
    if (it && it.b64_json) images.push(it.b64_json)
    else if (it && it.url) { try { const resp = await fetch(it.url, { signal: AbortSignal.timeout(60000) }); images.push(Buffer.from(await resp.arrayBuffer()).toString('base64')) } catch { /* skip */ } }
    else if (typeof it === 'string') images.push(it)
  }
  if (images.length === 0) throw new Error('站点没返回图片（OpenAI edits）')
  return { job: { cost_gems: 0 }, images, format: 'png' }
}

/** YesNAI(NovelAI 兼容) 图生图：generate-image 带 image + strength。 */
async function yesnaiImg2Img(payload, keyObj, img, strength) {
  const p = JSON.parse(JSON.stringify(payload))
  p.parameters.n_samples = 1
  p.parameters.image = img.buffer.toString('base64')
  p.parameters.strength = Math.min(1, Math.max(0, Number(strength) || 0.7))
  p.parameters.noise = 0
  const idemKey = randomUUID()
  const call = (retries) => request('/v1/nai/generate-image', { method: 'POST', body: p, token: keyObj.token, timeoutMs: genTimeoutMs(), retries, headers: { 'Idempotency-Key': idemKey } })
  let r = await call(1)
  if (!r.ok && r.status === 429) { await sleep(2500); r = await call(0) }
  if (!r.ok) throw new Error('图生图失败：' + describeError(r.status, r.data))
  const { job, images } = parseImages(r.data)
  return { job, images, format: (r.data && r.data.image_format) || 'png' }
}

/** 图生图：参考图 + 提示词，按站点协议分发。 */
async function runImg2Img(args) {
  if (site().img2img !== true) throw new Error('该站点未开启图生图：设置里勾选「启用图生图」后再用（需站点支持 /images/edits 或 NovelAI 图生图）')
  const pool = await keyPool()
  const keyObj = pool[0]
  const img = loadImageInput(args && args.image)
  const { payload } = buildPayload(args)
  // 付费确认门槛同样适用于图生图（按文生图参数询价判断，图生图不会更便宜）。
  await ensureFreeTier(args, payload)
  const wanted = clampInt(args && args.count, 1, 4, 1)
  const prefix = safeName(args && args.name) || 'rinko-edit'
  const type = site().apiType || 'yesnai'
  const paths = []
  let lastJob = null
  let totalCost = 0
  let firstError = null
  for (let i = 0; i < wanted; i++) {
    try {
      const res = type === 'openai' ? await openaiEdit(payload, keyObj, img) : await yesnaiImg2Img(payload, keyObj, img, args && args.strength)
      if (res.job) lastJob = res.job
      totalCost += Number((res.job && res.job.cost_gems) || 0)
      paths.push(...writeImages(res.images, prefix))
    } catch (e) { if (!firstError) firstError = e; break }
  }
  if (paths.length === 0) throw (firstError || new Error('图生图失败'))
  const result = { ok: true, paths, count: paths.length, keysUsed: pool.length, cost_gems: totalCost, model: payload.model, mediaDir: MEDIA_DIR }
  if (firstError) result.partial = String((firstError && firstError.message) || firstError)
  lastGeneration = { at: new Date().toISOString(), paths, job_id: String((lastJob && lastJob.job_id) || ''), cost_gems: totalCost, model: payload.model, seed: 0, image_format: 'png', authKind: (keyObj && keyObj.kind) || 'api-key', partial: result.partial }
  return result
}

/** 批次任务 rows：支持 items(对象数组) / prompts(字符串数组) / prompt 单条。 */
function batchRowsFromArgs(args) {
  let items = Array.isArray(args && args.items) ? args.items.slice() : []
  if (items.length === 0 && Array.isArray(args && args.prompts)) items = args.prompts.map((p) => ({ prompt: p }))
  if (items.length === 0 && args && (typeof args.prompt === 'string' || typeof args.scene === 'string' || typeof args.character_1 === 'string' || typeof args.character_2 === 'string')) items = [args]
  if (items.length === 0) throw new Error('批次需要 items（数组）或 prompts（数组）')
  return items.map((it) => {
    const prompt = composePrompt(it && typeof it === 'object' ? it : { prompt: it })
    if (!prompt) throw new Error('每一项都要有 prompt（或 scene / character_1 / character_2）')
    return {
      model: String((it && it.model) || (args && args.model) || config.model || 'nai-diffusion-4-5-full'),
      prompt,
      negative_prompt: String((it && (it.negative || it.negative_prompt)) || (args && args.negative) || config.negativePrompt || ''),
      width: clampInt(it && it.width != null ? it.width : (args && args.width), 64, 4096, clampInt(config.width, 64, 4096, 832)),
      height: clampInt(it && it.height != null ? it.height : (args && args.height), 64, 4096, clampInt(config.height, 64, 4096, 1216)),
      steps: clampInt(it && it.steps != null ? it.steps : (args && args.steps), 1, 100, clampInt(config.steps, 1, 100, 28)),
      count: 1,
    }
  })
}

/** 网站「批次任务」/api/ynai/batches：policy / validate / submit / list / cancel / resume / output。需要账号登录态。 */
async function runBatch(args) {
  const action = String((args && args.action) || 'policy')
  // 批次功能默认禁用（站点 enabled=false）：除 policy 外一律拒绝，避免误用/误扣费。
  if (site().batch !== true && action !== 'policy') {
    throw new Error('批次任务已禁用（站点暂未开放）。等站点开放后在设置里启用「批次任务」再使用。')
  }
  if (action === 'policy') {
    const r = await sessionRequest('/api/ynai/batches/policy', { timeoutMs: 20000 })
    if (!r.ok) throw new Error('读批次策略失败：' + describeError(r.status, r.data))
    return { ok: true, action, policy: unwrap(r.data) || r.data }
  }
  if (action === 'validate' || action === 'submit') {
    const rows = batchRowsFromArgs(args)
    const content = rows.map((r) => JSON.stringify(r)).join('\n')
    const filename = String((args && args.filename) || 'dsh-batch.jsonl')
    const v = await sessionRequest('/api/ynai/batches/validate', { method: 'POST', body: { filename, content }, timeoutMs: 30000 })
    if (!v.ok) throw new Error('校验失败：' + describeError(v.status, v.data))
    const vd = unwrap(v.data) || v.data || {}
    if (!vd.valid) return { ok: false, action, errors: vd.errors || [], count: vd.count || 0, message: '批次文件未通过校验' }
    if (action === 'validate') return { ok: true, action, validate: vd }
    const price = vd.price || {}
    const expected = { original_gems: Number(price.original_gems || 0), quoted_gems: Number(price.quoted_gems != null ? price.quoted_gems : price.original_gems || 0) }
    const body = { filename, content, submission_key: randomUUID(), expected_price: expected, completion_window_hours: Number((args && args.completion_window_hours) || 24) }
    const s = await sessionRequest('/api/ynai/batches/files', { method: 'POST', body, timeoutMs: 45000, retries: 0 })
    if (!s.ok) {
      if (s.status === 409) throw new Error('批次暂未开放（站点关闭了提交窗口 / BATCH_SUBMISSIONS_CLOSED）')
      if (s.status === 422) throw new Error('批次文件被拒：' + JSON.stringify(s.data).slice(0, 300))
      throw new Error('提交失败：' + describeError(s.status, s.data))
    }
    return { ok: true, action, batch: unwrap(s.data) || s.data, expected, count: rows.length }
  }
  if (action === 'list' || action === 'status') {
    const limit = clampInt(args && args.limit, 1, 20, 10)
    const offset = Math.max(0, Number(args && args.offset) || 0)
    const r = await sessionRequest('/api/ynai/batches?limit=' + limit + '&offset=' + offset, { timeoutMs: 25000 })
    if (!r.ok) throw new Error('读批次列表失败：' + describeError(r.status, r.data))
    return { ok: true, action, result: unwrap(r.data) || r.data }
  }
  if (action === 'cancel' || action === 'resume') {
    const id = String((args && args.batch_id) || '')
    if (!id) throw new Error('需要 batch_id')
    const r = await sessionRequest('/api/ynai/batches/' + encodeURIComponent(id) + '/' + action, { method: 'POST', timeoutMs: 25000, retries: 0 })
    if (!r.ok) throw new Error('操作失败：' + describeError(r.status, r.data))
    return { ok: true, action, batch: unwrap(r.data) || r.data }
  }
  if (action === 'output') {
    const id = String((args && args.batch_id) || '')
    if (!id) throw new Error('需要 batch_id')
    const session = await ensureLoginToken()
    const bin = await requestBinary('/api/ynai/batches/' + encodeURIComponent(id) + '/output', { token: session, timeoutMs: 60000 })
    if (!bin.ok) throw new Error('下载批次产物失败：HTTP ' + bin.status)
    mkdirSync(MEDIA_DIR, { recursive: true })
    const f = join(MEDIA_DIR, safeName('batch-' + id.slice(0, 8)) + '-' + stamp() + '.zip')
    writeFileSync(f, bin.buffer)
    return { ok: true, action, path: f, bytes: bin.buffer.length }
  }
  throw new Error('未知 action：' + action + '（可用：policy / validate / submit / list / cancel / resume / output）')
}

/**
 * 多 Key 并行出图：每个 prompt 用一把独立 Key 同时跑（一把 Key 同时只跑一张）。
 * prompts 长度 = 张数；keys 可选临时覆盖（不传就用设置里的多 Key 池）。
 */
async function runParallel(args) {
  const startedAt = performance.now()
  const trace = { quoteMs: 0, quoteCached: false, renderMs: 0, writeMs: 0 }
  const prompts = (Array.isArray(args.prompts) ? args.prompts : []).map((s) => String(s || '').trim()).filter(Boolean)
  if (prompts.length === 0) throw new Error('prompts 是空的（每项/每行一个提示词）')
  const items = prompts.slice(0, 10)
  // 付费确认门槛：并行工具一样要走。共享参数相同，用第一条 prompt 询价一次即可。
  {
    const { payload: probePayload } = buildPayload(Object.assign({}, { negative: args.negative, model: args.model, width: args.width, height: args.height, steps: args.steps, scale: args.scale, sampler: args.sampler, noise_schedule: args.noise_schedule }, { prompt: items[0] }))
    await ensureFreeTier(args, probePayload, trace)
  }
  let pool
  const givenKeys = Array.isArray(args.keys) ? args.keys.map((k) => String(k || '').trim()).filter(Boolean) : []
  if (givenKeys.length > 0) pool = givenKeys.map((token) => ({ token, kind: 'api-key' }))
  else pool = await keyPool()
  const prefix = safeName(args && args.name) || 'rinko'
  const shared = { negative: args.negative, model: args.model, width: args.width, height: args.height, steps: args.steps, scale: args.scale, sampler: args.sampler, noise_schedule: args.noise_schedule }
  const paths = []
  let totalCost = 0
  let firstError = null
  let nextIndex = 0
  async function worker(keyObj) {
    for (;;) {
      const i = nextIndex++
      if (i >= items.length) return
      try {
        const { payload } = buildPayload(Object.assign({}, shared, { prompt: items[i] }))
        const { job, images } = await generateWithKey(payload, payload.parameters.seed, keyObj, trace)
        totalCost += Number((job && job.cost_gems) || 0)
        const wt0 = performance.now()
        try { paths.push(...writeImages(images, prefix)) } catch (e) { if (!firstError) firstError = e }
        trace.writeMs += performance.now() - wt0
      } catch (e) { if (!firstError) firstError = e }
    }
  }
  const multi = site().multiPerKey === true
  const workerCount = multi ? Math.min(items.length, 10) : Math.min(pool.length, items.length)
  const workerList = []
  for (let w = 0; w < workerCount; w++) workerList.push(worker(pool[w % pool.length]))
  await Promise.all(workerList)
  if (paths.length === 0) throw (firstError || new Error('生成失败'))
  const result = { ok: true, paths, count: paths.length, keysUsed: pool.length, concurrency: workerCount, cost_gems: totalCost, model: String(args.model || config.model || ''), mediaDir: MEDIA_DIR }
  result.timings = {
    quote_ms: Math.round(trace.quoteMs),
    quote_cached: trace.quoteCached,
    render_ms: Math.round(trace.renderMs),
    write_ms: Math.round(trace.writeMs),
    total_ms: Math.round(performance.now() - startedAt),
  }
  if (firstError) result.partial = String((firstError && firstError.message) || firstError)
  lastGeneration = { at: new Date().toISOString(), paths, job_id: '', cost_gems: totalCost, model: result.model, seed: 0, image_format: 'png', authKind: 'multi-key', partial: result.partial }
  return result
}

async function runGenerate(args) {
  if (args && args.quote === true) {
    if ((site().apiType || 'yesnai') === 'openai') throw new Error('OpenAI 兼容站不支持询价（quote），请直接出图。')
    const { token, kind } = await credentials()
    const { payload } = buildPayload(args)
    let r = await request('/ai/generate-image/quote', { method: 'POST', body: payload, token, timeoutMs: 30000 })
    if (!r.ok && r.status === 401 && kind === 'auto-key') {
      const recovered = await recoverAutoKey()
      r = await request('/ai/generate-image/quote', { method: 'POST', body: payload, token: recovered.token, timeoutMs: 30000 })
    }
    if (!r.ok) throw new Error('询价失败：' + describeError(r.status, r.data))
    const quoteData = unwrap(r.data) || r.data || {}
    // v1.2.7：把这次询价记进缓存，随后真出图时守卫直接命中，不再重复问一次
    rememberQuote(payload, quoteData)
    return { ok: true, quote: quoteData, model: payload.model }
  }
  const startedAt = performance.now()
  const pool = await keyPool()
  const { payload, seed } = buildPayload(args)
  const trace = { quoteMs: 0, quoteCached: false, renderMs: 0, writeMs: 0 }
  // 免费档守卫：会扣 Gems 的请求先拦下，防止误切付费模型烧余额。
  await ensureFreeTier(args, payload, trace)
  // 免费档 / 单 Key 都只能一张一张出；多 Key 时每把 Key 同时跑一张，按 Key 数并发。
  const wanted = clampInt(args && args.count, 1, 10, 1)
  const prefix = safeName(args && args.name) || 'rinko'
  const paths = []
  let lastJob = null
  let lastFormat = 'png'
  let totalCost = 0
  let firstError = null
  const baseSeed = Number(payload.parameters.seed) || 0
  // 单张生成：给定 Key，成功返回 {job,images,format}，失败抛错。幂等键每张复用。
  async function generateOne(index, keyObj) {
    // 走适配器：YesNAI 兼容 或 OpenAI 兼容
    return generateWithKey(payload, (baseSeed + index) % 4294967295, keyObj, trace)
  }

  // 真·滚动并行：每把 Key 一个 worker，谁先空出来就接下一张（不是"整波等齐"）。
  // 并发度 = Key 数；单 Key 时退化为顺序。
  let nextIndex = 0
  async function keyWorker(keyObj) {
    for (;;) {
      if (firstError && pool.length === 1) return
      const i = nextIndex++
      if (i >= wanted) return
      try {
        const { job, images, format } = await generateOne(i, keyObj)
        if (job) lastJob = job
        lastFormat = format
        totalCost += Number((job && job.cost_gems) || 0)
        const wt0 = performance.now()
        try { paths.push(...writeImages(images, prefix)) } catch (e) { if (!firstError) firstError = e }
        trace.writeMs += performance.now() - wt0
      } catch (e) { if (!firstError) firstError = e }
    }
  }
  const multi = site().multiPerKey === true
  const workerCount = multi ? Math.min(wanted, 10) : Math.min(pool.length, wanted)
  const workerList = []
  for (let w = 0; w < workerCount; w++) workerList.push(keyWorker(pool[w % pool.length]))
  await Promise.all(workerList)
  if (paths.length === 0) throw (firstError || new Error('生成失败'))
  const result = {
    ok: true,
    paths,
    count: paths.length,
    prompt: payload.input,
    job: lastJob,
    job_id: String((lastJob && lastJob.job_id) || ''),
    cost_gems: totalCost,
    model: payload.model,
    seed,
    image_format: lastFormat,
    authKind: (pool[0] && pool[0].kind) || 'api-key',
    keysUsed: pool.length,
    concurrency: workerCount,
    mediaDir: MEDIA_DIR,
    timings: {
      quote_ms: Math.round(trace.quoteMs),
      quote_cached: trace.quoteCached,
      render_ms: Math.round(trace.renderMs),
      write_ms: Math.round(trace.writeMs),
      total_ms: Math.round(performance.now() - startedAt),
      count: paths.length,
      keys: pool.length,
      concurrency: workerCount,
    },
  }
  if (firstError) result.partial = String((firstError && firstError.message) || firstError)
  // 这一轮出图跑通 = 连接此刻是热的，记一笔让保活心跳别白打
  warmState.at = Date.now()
  warmState.ok = true
  // v1.2.7：单 Key 出多张时把「为什么慢」直接说透，并给出可执行的解法。
  if (paths.length > 1 && workerCount === 1) {
    result.hint =
      `本次 ${paths.length} 张是串行跑的（只有 1 把 Key，站点对单 Key 单张排队），` +
      `约 ${Math.round(result.timings.total_ms / paths.length / 100) / 10}s/张。` +
      '设置 → Rinko NAI → 多 Key → 「一键建 Key」建 3–4 把后，同样的张数会按 Key 数并行，' +
      `总耗时能压到 1/${Math.min(paths.length, 4)} 左右。`
  }
  // v1.2.8：站点排队时把话说透 —— 否则用户会以为是本地慢，去折腾网络和代理
  const renderAvg = result.timings.render_ms / Math.max(1, paths.length)
  if (renderAvg > 30000) {
    const slow = `站点本次单张平均 ${Math.round(renderAvg / 100) / 10}s（常态约 15s），是在排队，不是本地网络慢 —— 换代理/重连都改不了这一段。`
      + '降耗顺序：降尺寸 → 降步数 → 换时段。'
    result.hint = result.hint ? result.hint + ' ' + slow : slow
  }
  lastGeneration = {
    at: new Date().toISOString(),
    paths,
    job_id: result.job_id,
    cost_gems: result.cost_gems,
    model: result.model,
  }
  return result
}

/** 网站模型表缓存（5 分钟）。/v1/models 不需要鉴权，失败时回退到静态清单。 */
let modelCache = { at: 0, list: [] }
const FALLBACK_MODELS = [
  'nai-diffusion-5-full',
  'nai-diffusion-5-curated',
  'nai-diffusion-4-5-full',
  'nai-diffusion-4-5-curated',
  'nai-diffusion-4-full',
  'nai-diffusion-4-curated',
  'nai-diffusion-3',
  'nai-diffusion-3-furry',
]

async function listModels() {
  if (modelCache.list.length > 0 && Date.now() - modelCache.at < 5 * 60 * 1000) return modelCache.list
  try {
    const r = await request('/v1/models', { timeoutMs: 15000 })
    if (r.ok && r.data && Array.isArray(r.data.data)) {
      let list = r.data.data.map((item) => item.id).filter(Boolean)
      // YesNAI 站只去掉需要底图的 inpainting 模型，其余照旧
      if ((site().apiType || 'yesnai') === 'yesnai') list = list.filter((id) => !/inpainting/i.test(id))
      if (list.length > 0) { modelCache = { at: Date.now(), list }; return list }
    }
  } catch { /* 回退 */ }
  return modelCache.list.length > 0 ? modelCache.list : FALLBACK_MODELS
}

async function runStatus() {
  const s = site()
  loadQuoteCache()
  const out = {
    ok: true,
    site: activeSiteKey(),
    siteLabel: SITES[activeSiteKey()].label,
    baseUrl: baseUrl(),
    hasKey: s.apiKey !== '',
    keySource: s.keySource,
    loggedIn: Boolean(s.username && s.password),
    username: s.username || '',
    model: config.model,
    mediaDir: MEDIA_DIR,
    lastGeneration,
    // v1.2.7：连接预热与询价缓存状态 —— 「为什么第一张特别慢」有据可查
    warm: {
      at: warmState.at,
      ok: warmState.ok,
      ms: warmState.ms,
      ageSec: warmState.at ? Math.round((Date.now() - warmState.at) / 1000) : null,
      error: warmState.error || undefined,
    },
    quoteCache: {
      entries: quoteCache.size,
      ttlMinutes: quoteTtlMs(),
      persistent: existsSync(QUOTE_CACHE_PATH),
    },
    keys: (Array.isArray(s.apiKeys) ? s.apiKeys.length : 0) + (s.apiKey ? 1 : 0),
    multiPerKey: s.multiPerKey === true,
    keepAliveSec: Number(config.keepAliveSec) || 0,
    generateTimeoutMs: genTimeoutMs(),
    // 注意：Node 不读 Windows 系统代理。这里才是插件真正用的通道。
    network: {
      mode: config.proxy ? 'proxy' : 'direct',
      proxy: config.proxy ? ((parseProxy(config.proxy) || {}).label || '代理地址无效') : '',
      note: config.proxy
        ? '请求经代理隧道发出'
        : '直连（不读 Windows 系统代理；v2rayN 的「系统代理」对本插件无效）',
    },
  }
  try {
    const models = await request('/v1/models', { timeoutMs: 20000 })
    if (models.ok && models.data && Array.isArray(models.data.data)) {
      out.models = models.data.data.map((item) => item.id)
      out.modelsOk = true
    } else {
      out.modelsOk = false
      out.modelsError = describeError(models.status, models.data)
    }
  } catch (error) {
    out.modelsOk = false
    out.modelsError = String((error && error.message) || error)
  }
  if (s.apiKey !== '') {
    try {
      const { payload } = buildPayload({ prompt: 'quote check' })
      const quote = await request('/ai/generate-image/quote', {
        method: 'POST',
        body: payload,
        token: s.apiKey,
        timeoutMs: 25000,
      })
      const qcode = (quote.data && quote.data.error && (quote.data.error.code || quote.data.error.type)) || ''
      if (quote.ok) {
        out.keyValid = true
        const q = unwrap(quote.data) || quote.data || {}
        out.quoteSample = { total_gems: q.total_gems, balance_gems: q.balance_gems, pricing_mode: q.pricing_mode }
      } else if (quote.status === 401 || qcode === 'INVALID_API_TOKEN') {
        out.keyValid = false
        out.keyError = describeError(quote.status, quote.data)
      } else {
        // Key 被接受，只是该模型/参数/额度不可用（如 403 MODEL_NOT_ALLOWED），不算 Key 坏
        out.keyValid = true
        out.keyWarning = describeError(quote.status, quote.data)
      }
    } catch (error) {
      // 网络异常不能判定 Key 坏，标为“未知”
      out.keyValid = undefined
      out.keyError = String((error && error.message) || error)
    }
  }
  if (s.username && s.password) {
    try {
      const account = await fetchAccount()
      if (account.account) out.account = account.account
      if (account.balance) out.balance = account.balance
      if (account.selfError) out.selfError = account.selfError
      try {
        const tokens = await listTokens()
        out.tokenCount = tokens.length
        const mine = tokens.find((t) => t && t.name === KEY_NAME && t.status === 'active')
        out.autoKeyRecord = mine
          ? { id: mine.id, status: mine.status, used_gems_today: mine.used_gems_today, allowed_models: mine.allowed_models }
          : null
      } catch (error) {
        out.tokenListError = String((error && error.message) || error)
      }
    } catch (error) {
      out.loginError = String((error && error.message) || error)
    }
  }
  return out
}

// ---- 小工具 -------------------------------------------------------------

function readBody(req, limit = 1024 * 1024) {
  return new Promise((resolvePromise) => {
    let size = 0
    const chunks = []
    req.on('data', (chunk) => {
      size += chunk.length
      if (size <= limit) chunks.push(chunk)
    })
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim()
      if (text === '') return resolvePromise({})
      try { resolvePromise(JSON.parse(text)) } catch { resolvePromise({}) }
    })
    req.on('error', () => resolvePromise({}))
  })
}

// ---- 插件入口 -----------------------------------------------------------

export function apply(ctx) {
  try { mkdirSync(DATA_DIR, { recursive: true }) } catch { /* ignore */ }
  loadConfig()
  loadQuoteCache()

  const log = (message) => { try { ctx.logger?.info?.(`[rinko-nai] ${message}`) } catch { /* ignore */ } }

  // v1.2.7：挂载后趁空闲预热一次 TCP+TLS（免鉴权 GET /v1/models，0 Gems）。
  // 第一张图因此不必再白等冷握手。
  warmLog = log
  guardLog = log
  scheduleWarmup(1200)

  // ---- 0. 系统提示：出图后请在对话里内嵌显示 ----
  // systemPrompt 走可选作用域注入：headless/tui 没有该服务时不报错，只是不加这条提示。
  try {
    const registerPrompt = (sc) => {
      sc.effect(() => {
        try {
          return sc.systemPrompt.context({
            name: 'rinko-nai:inline-display',
            order: 205,
            text: () =>
              '【分栏提示词规则 v1.2.5】多角色出图优先用 rinko_nai_studio：把整体写进 scene，为每个角色加一张角色卡（name + tags），工具按 xmfu.cc studio 标准拼成 scene → 角色卡1 → 角色卡2 → … → prompt，不要自己手工合并成一个 prompt 字符串。单角色或整串写法可用 rinko_nai_image 的 scene/character_1/character_2/characters[]/prompt 分栏；返回值会回显「拼好的 prompt」，请核对后再回复用户。\n' +
              '当工具（rinko_nai_image / rinko_nai_studio / rinko_nai_img2img / rinko_nai_parallel）成功返回图片路径后：优先调用 present({ files: [{ path: "<工具返回的绝对路径>", description: "生成图" }] }) 把图片作为交付物；present 不可用时，才把工具返回的「对话内直接显示」Markdown 链接原样逐条放进回复。绝对不要改写文件名（下划线/连字符必须保持一致），不要只发纯路径文字。\n' +
              '【出图付费铁律】用户的原则是「尽量不付费，要付费必须先问过本人」。当 rinko_nai_image 返回「⛔ 本次出图需要 N Gems」并给出确认码时：必须先把工具返回的那段提示原样展示给用户，明确询问是否同意付费；在用户本人明确回复确认码之前，绝对不要自行传 paid_code、不要猜测或编造确认码、不要改用别的手段绕过。用户不同意或没回应时，改用免费档参数（nai-diffusion-4-5-full / 832×1216 / ≤28 步 / 1 张）重试。只有用户明确给出确认码后，才允许带该 paid_code 重试一次。\n' +
              '【提速铁律 v1.2.7】要出多张必须用 count（1–10）一次调用，绝不连续多次调用同一工具 —— 每次工具往返额外消耗 1.5–3.2 秒站点延迟，还会把鉴权、询价再走一遍。工具返回里的「⏱ 耗时拆解」和「💡 提示」两行必须原样转述给用户：那是判断「慢在站点出图 / 慢在单个 Key 串行 / 慢在询价」的唯一依据，不要自己另编解释。\n' +
              '【超时铁律 v1.2.8】出图/询价报「等待站点响应超时」时，那是站点在排队，不是本地网络问题。**绝对不要立刻重跑同一工具** —— 每次重跑都要重新排一次队，只会让用户多等。正确做法：把「站点排队超时，已等 N 秒」原样告诉用户，让用户决定隔一会儿再试；不要建议用户「开代理」「重启」「换网络」来治这个问题，那几样都改不了站点排队。',
          })
        } catch { return () => {} }
      })
    }
    if (typeof ctx.inject === 'function') ctx.inject(['systemPrompt'], registerPrompt)
    else if (ctx.systemPrompt) registerPrompt(ctx)
  } catch { /* ignore */ }

  // ---- 1. 工具 ---------------------------------------------------------

  try {
    ctx.tools.register(defineTool({
      name: 'rinko_nai_image',
      description:
        '用 YesNAI 画图（主站 nai.rinko.ai / 姊妹站 ynai.rinko.ai，默认用设置页当前激活的站点）。' +
        '支持两种写法：①分栏——用 scene（整体/构图/光影）+ character_1 + character_2 + characters[] 分别填，工具按 scene → char1 → char2 → characters → prompt 顺序自动拼成一条，绝不丢栏；characters[] 可传 {name,tags,negative,center} 对象卡，negative 会走 V5 原生 character_prompts.uc 做角色专属负面；②整串——直接把英文 tag 塞 prompt。多角色且需要像 xmfu studio 那样「添加角色卡」时，优先改用 rinko_nai_studio。' +
        '两种可混用，prompt 作为补充附加在最后。生成后图片存成本地 PNG，返回绝对路径 —— 之后用 present（Web）或 dsh_im_return_file（IM）把文件发给对方。' +
        '传 quote=true 只询价不出图（免费），用来确认这一张要花多少 Gems。' +
        '凭据在 设置 → Rinko NAI：账号密码登录会自动建 Key；默认参数也在那里配。一次出 1–10 张（配了多 Key 时按 Key 数并行）。',
      parameters: {
        scene: {
          type: 'string',
          description: '整体栏：人数、两人位置朝向、构图、场景（圆木/森林）、光照上色等画面级描述。英文，逗号分隔或换行均可。',
        },
        character_1: {
          type: 'string',
          description: '角色 1 定妆栏：性别词、发色发型、眼睛、耳朵、服装每个部件等。英文，逗号分隔或换行均可。',
        },
        character_2: {
          type: 'string',
          description: '角色 2 定妆栏：同上。英文，逗号分隔或换行均可。',
        },
        characters: {
          type: 'array', items: { description: '每项一个角色：字符串定妆串，或 {name,tags,negative,center} 对象卡。negative 为该角色专属负面（V5 character_prompts.uc），center 为 {x,y} 位置。' },
          description: '更多角色（第 3 个及以后），按顺序排在 character_2 之后。',
        },
        prompt: {
          type: 'string',
          description: '附加正面提示词/质量词。英文 tag，逗号分隔。可与分栏混用；只填这一栏就是传统整串写法。scene/character_1/character_2/prompt 至少填一个。',
        },
        negative: { type: 'string', description: '负面提示词；留空用设置页的默认负面词。' },
        model: {
          type: 'string',
          description: '模型 ID：nai-diffusion-5-full / 5-curated / 4-5-full / 4-5-curated / 4-full / 4-curated / 3 / 3-furry（自定义站用服务商的模型 ID）；留空用设置页默认。',
        },
        width: { type: 'number', description: '宽（64–1600），留空用设置页默认。' },
        height: { type: 'number', description: '高（64–1600），留空用设置页默认。' },
        count: { type: 'number', description: '一次出几张（1–10），默认 1。配了多 Key 时按 Key 数并行；n>1 会按张计费。' },
        steps: { type: 'number', description: '采样步数（1–50），留空用设置页默认。' },
        scale: { type: 'number', description: '提示词引导强度（CFG），常用 3–7，留空用设置页默认。' },
        sampler: { type: 'string', description: '采样器，常用 k_euler_ancestral / k_dpmpp_2m；留空用设置页默认。' },
        seed: { type: 'number', description: '随机种子；留空随机（结果里会回填实际使用的种子）。' },
        name: { type: 'string', description: '文件名前缀（可选），方便在 media/rinko-nai 里认出来。' },
        quote: { type: 'boolean', description: 'true = 只询价不出图。' },
        paid_code: { type: 'string', description: '付费确认码。当工具因「本次要扣 Gems」拦下并返回一段含确认码的提示时，你必须先把那段提示原样展示给用户、等用户明确同意并给出确认码后，才把该码填到这里重试。绝不要在没有用户明确同意的情况下自行付费或猜测此码。免费档出图不需要填。' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: true,
          properties: {
            ok: { type: 'boolean' },
            message: { type: 'string' },
            paths: { type: 'array', items: { type: 'string' } },
          },
        },
        render(_args, value) {
          const v = value && typeof value === 'object' ? value : {}
          if (v.ok === false) return [{ type: 'text', text: '✗ ' + String(v.message || '没出成') }]
          if (v.quote && typeof v.quote === 'object') {
            const cost = v.quote.total_gems !== undefined ? v.quote.total_gems : (v.quote.job && v.quote.job.cost_gems)
            return [{ type: 'text', text: `✓ 报价 ${cost === undefined ? '（接口没给数字）' : cost + ' Gems'} · ${v.model || ''}` }]
          }
          const paths = Array.isArray(v.paths) ? v.paths : []
          const showGems = (site().apiType || 'yesnai') === 'yesnai'
          const lines = [`✓ 出了 ${paths.length} 张${showGems ? ' · ' + (v.cost_gems || 0) + ' Gems' : ''} · seed ${v.seed} · ${v.model || ''}${v.job_id ? ' · ' + v.job_id : ''}`]
          if (v.prompt) lines.push('拼好的 prompt：' + v.prompt)
          const tl = timingLine(v.timings)
          if (tl) lines.push(tl)
          if (v.hint) lines.push('💡 ' + v.hint)
          for (const p of paths) lines.push('  ' + p)
          if (v.partial) lines.push('⚠ 中途有失败（已出的保留）：' + v.partial)
          // 给出可直接粘贴的 Markdown 图片语法，模型照抄即可在对话里内嵌显示
          if (paths.length > 0) {
            lines.push('对话内直接显示请原样使用：')
            for (const p of paths) lines.push(imageInlineMd(p))
            lines.push(presentHint(paths))
          }
          return [{ type: 'text', text: lines.join('\n') }]
        },
      },
      async execute(args) {
        try {
          return await runGenerate(args || {})
        } catch (error) {
          return { ok: false, message: String((error && error.message) || error) }
        }
      },
    }))
    log('工具 rinko_nai_image 已挂上')
  } catch (error) {
    log('注册 rinko_nai_image 失败：' + String((error && error.message) || error))
  }

  // v1.2.5：xmfu.cc studio 风格「角色卡」出图工具。
  // 角色卡分开填，工具按 studio 标准自动拼串，避免模型把多角色塞进一个 prompt 导致串味。
  try {
    ctx.tools.register(defineTool({
      name: 'rinko_nai_studio',
      description:
        '工作室模式出图（对齐 xmfu.cc /app#studio 的多角色卡标准）。把画面整体和每个角色分开填进角色卡；每张角色卡含 name、tags，并可填 negative（该角色专属负面）。填了 negative/center 的卡会切换到 V5 原生 character_prompts，uc 单独作用于该角色，串味更少；未填时维持旧的拼串行为。' +
        '多角色图必须优先用这个工具，不要自己把角色合并成一个 prompt 字符串。返回图片路径与可直接内嵌的 Markdown 链接；quote=true 只询价不出图。' +
        '凭据与默认参数在 设置 → Rinko NAI；免费档出图不需要 paid_code，付费时工具会返回确认码，必须先把提示原样展示给用户并等用户给出码后再重试。',
      parameters: {
        scene: {
          type: 'string',
          description: '整体栏：人数、角色相对位置/朝向、动作、构图、场景、光照、画风等画面级描述。英文 tag，逗号分隔或换行均可。',
        },
        characters: {
          type: 'array',
          description: '角色卡数组，按顺序拼在 scene 之后。像 xmfu studio 那样「添加角色」，每张卡填 name + tags。',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string', description: '角色标识/名称，作为该角色第一个 tag，例如 girl / frieren / Utena。' },
              tags: { type: 'string', description: '该角色完整定妆串：性别、发色发型、眼睛、耳朵、服装部件、表情等英文 tag，逗号分隔。' },
              negative: { type: 'string', description: '角色专属负面提示词，映射到 V5 character_prompts[].uc；写另一个角色的辨识特征可抑制串味。' },
              center: { type: 'object', description: '可选位置 {x,y}，0–1 归一化坐标。', properties: { x: { type: 'number' }, y: { type: 'number' } } },
            },
          },
        },
        character_1: { type: 'string', description: '兼容旧写法的角色 1 栏（字符串）。建议改用 characters 角色卡。' },
        character_2: { type: 'string', description: '兼容旧写法的角色 2 栏（字符串）。建议改用 characters 角色卡。' },
        prompt: { type: 'string', description: '附加正面提示词/质量词，拼在最后。scene / characters / prompt 至少填一个。' },
        negative: { type: 'string', description: '负面提示词；留空用设置页默认负面词。' },
        model: { type: 'string', description: '模型 ID；留空用设置页默认。' },
        width: { type: 'number', description: '宽（64–1600），留空用设置页默认。' },
        height: { type: 'number', description: '高（64–1600），留空用设置页默认。' },
        count: { type: 'number', description: '一次出几张（1–10），默认 1。' },
        steps: { type: 'number', description: '采样步数（1–50），留空用设置页默认。' },
        scale: { type: 'number', description: 'CFG，常用 3–7，留空用设置页默认。' },
        sampler: { type: 'string', description: '采样器，留空用设置页默认。' },
        seed: { type: 'number', description: '随机种子；留空随机。' },
        name: { type: 'string', description: '文件名前缀。' },
        quote: { type: 'boolean', description: 'true = 只询价不出图。' },
        paid_code: { type: 'string', description: '付费确认码；必须由用户本人给出，模型不得自行填写。' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: true,
          properties: {
            ok: { type: 'boolean' },
            message: { type: 'string' },
            paths: { type: 'array', items: { type: 'string' } },
          },
        },
        render(_args, value) {
          const v = value && typeof value === 'object' ? value : {}
          if (v.ok === false) return [{ type: 'text', text: '✗ ' + String(v.message || '没出成') }]
          if (v.quote && typeof v.quote === 'object') {
            const cost = v.quote.total_gems !== undefined ? v.quote.total_gems : (v.quote.job && v.quote.job.cost_gems)
            return [{ type: 'text', text: `✓ 报价 ${cost === undefined ? '（接口没给数字）' : cost + ' Gems'} · ${v.model || ''}` }]
          }
          const paths = Array.isArray(v.paths) ? v.paths : []
          const showGems = (site().apiType || 'yesnai') === 'yesnai'
          const lines = [`✓ 工作室出了 ${paths.length} 张${showGems ? ' · ' + (v.cost_gems || 0) + ' Gems' : ''} · seed ${v.seed} · ${v.model || ''}`]
          if (v.prompt) lines.push('拼好的 prompt：' + v.prompt)
          const tl = timingLine(v.timings)
          if (tl) lines.push(tl)
          if (v.hint) lines.push('💡 ' + v.hint)
          for (const p of paths) lines.push('  ' + p)
          if (paths.length > 0) {
            lines.push('对话内直接显示请原样使用：')
            for (const p of paths) lines.push(imageInlineMd(p))
            lines.push(presentHint(paths))
          }
          return [{ type: 'text', text: lines.join('\n') }]
        },
      },
      async execute(args) {
        try {
          return await runGenerate(args || {})
        } catch (error) {
          return { ok: false, message: String((error && error.message) || error) }
        }
      },
    }))
    log('工具 rinko_nai_studio 已挂上')
  } catch (error) {
    log('注册 rinko_nai_studio 失败：' + String((error && error.message) || error))
  }

  try {
    ctx.tools.register(defineTool({
      name: 'rinko_nai_parallel',
      description:
        '多 Key 并行出图：传入多条提示词，每一条用一把独立 Key 同时出图（一把 Key 同时只跑一张），一次返回多张。' +
        '需要先在设置 → Rinko NAI 里配好多把 Key（或用 keys 参数临时传）。适合"不同提示词一次并行出图组"。',
      parameters: {
        prompts: { type: 'array', items: { type: 'string' }, required: true, description: '提示词数组，每项出一张（最多 10 项）。英文 tag，逗号分隔。' },
        keys: { type: 'array', items: { type: 'string' }, description: '可选：临时 Key 列表（每项一个 ynai- Key），覆盖设置里的多 Key 池。' },
        negative: { type: 'string', description: '负面提示词；留空用默认。' },
        model: { type: 'string', description: '模型 ID；留空用设置默认。' },
        width: { type: 'number', description: '宽（64–1600）。' },
        height: { type: 'number', description: '高（64–1600）。' },
        steps: { type: 'number', description: '采样步数（1–50）。' },
        scale: { type: 'number', description: 'CFG（常用 3–7）。' },
        sampler: { type: 'string', description: '采样器；留空用默认。' },
        name: { type: 'string', description: '文件名前缀（可选）。' },
      },
      output: {
        schema: { type: 'object', additionalProperties: true, properties: { ok: { type: 'boolean' }, message: { type: 'string' }, paths: { type: 'array', items: { type: 'string' } } } },
        render(_args, value) {
          const v = value && typeof value === 'object' ? value : {}
          if (v.ok === false) return [{ type: 'text', text: '✗ ' + String(v.message || '没出成') }]
          const paths = Array.isArray(v.paths) ? v.paths : []
          const showGems2 = (site().apiType || 'yesnai') === 'yesnai'
          const lines = [`✓ 并行出了 ${paths.length} 张${showGems2 ? ' · ' + (v.cost_gems || 0) + ' Gems' : ''} · 并发 ${v.concurrency || '?'} 路 · Key ${v.keysUsed || '?'} 把`]
          const tl = timingLine(v.timings)
          if (tl) lines.push(tl)
          if (v.hint) lines.push('💡 ' + v.hint)
          for (const p of paths) lines.push('  ' + p)
          if (v.partial) lines.push('⚠ 部分失败（已出的保留）：' + v.partial)
          if (paths.length > 0) {
            lines.push('对话内直接显示请原样使用：')
            for (const p of paths) lines.push(imageInlineMd(p))
            lines.push(presentHint(paths))
          }
          return [{ type: 'text', text: lines.join('\n') }]
        },
      },
      async execute(args) {
        try { return await runParallel(args || {}) } catch (error) { return { ok: false, message: String((error && error.message) || error) } }
      },
    }))
    log('工具 rinko_nai_parallel 已挂上')
  } catch (error) {
    log('注册 rinko_nai_parallel 失败：' + String((error && error.message) || error))
  }

  try {
    ctx.tools.register(defineTool({
      name: 'rinko_nai_img2img',
      description:
        '图生图 / 参考图改图：给一张本地图片 + 目标提示词，生成风格或内容相近的新图（角色一致、改画风、换装、加设定）。' +
        'YesNAI 站按一次出图计费（免费额度内 0 Gems），OpenAI 兼容站走 /images/edits。',
      parameters: {
        image: { type: 'string', required: true, description: '本地图片绝对路径（png/jpg/webp），或 data:image/...;base64,...' },
        scene: { type: 'string', description: '整体栏：构图/场景/光影等画面级描述。' },
        character_1: { type: 'string', description: '角色 1 定妆栏。' },
        character_2: { type: 'string', description: '角色 2 定妆栏。' },
        characters: { type: 'array', items: { type: 'string' }, description: '更多角色定妆串（第 3 个起）。' },
        prompt: { type: 'string', description: '附加/目标提示词。英文 tag，逗号分隔。与分栏混用时附加在最后；分栏和 prompt 至少填一个。' },
        strength: { type: 'number', description: '改动强度 0–1（越大越偏离原图，默认 0.7）。' },
        negative: { type: 'string', description: '负面提示词。' },
        model: { type: 'string', description: '模型 ID；留空用设置默认。' },
        width: { type: 'number' }, height: { type: 'number' }, steps: { type: 'number' }, scale: { type: 'number' },
        count: { type: 'number', description: '张数 1–4，默认 1。' },
        name: { type: 'string', description: '文件名前缀（可选）。' },
      },
      output: {
        schema: { type: 'object', additionalProperties: true, properties: { ok: { type: 'boolean' }, message: { type: 'string' }, paths: { type: 'array', items: { type: 'string' } } } },
        render(_args, value) {
          const v = value && typeof value === 'object' ? value : {}
          if (v.ok === false) return [{ type: 'text', text: '✗ ' + String(v.message || '图生图失败') }]
          const ps = Array.isArray(v.paths) ? v.paths : []
          const lines = [`✓ 图生图出了 ${ps.length} 张${(site().apiType || 'yesnai') === 'yesnai' ? ' · ' + (v.cost_gems || 0) + ' Gems' : ''} · ${v.model || ''}`]
          for (const p of ps) lines.push('  ' + p)
          if (v.partial) lines.push('⚠ 部分失败（已出的保留）：' + v.partial)
          if (ps.length > 0) { lines.push('对话内直接显示请原样使用：'); for (const p of ps) lines.push(imageInlineMd(p)); lines.push(presentHint(ps)) }
          return [{ type: 'text', text: lines.join('\n') }]
        },
      },
      async execute(args) {
        try { return await runImg2Img(args || {}) } catch (error) { return { ok: false, message: String((error && error.message) || error) } }
      },
    }))
    log('工具 rinko_nai_img2img 已挂上')
  } catch (error) {
    log('注册 rinko_nai_img2img 失败：' + String((error && error.message) || error))
  }

  try {
    ctx.tools.register(defineTool({
      name: 'rinko_nai_batch',
      description:
        '网站「批次任务」（/api/ynai/batches）：把多条提示词当离线批次排队出图（非高峰跑、可能更便宜）。' +
        'action：policy(看是否开放/限额/折扣) / validate(校验) / submit(提交) / list(列表) / cancel / resume / output(下载产物 zip)。' +
        '需账号登录态；站点未开放（enabled=false）时提交会返回「暂未开放」。',
      parameters: {
        action: { type: 'string', description: 'policy | validate | submit | list | cancel | resume | output，默认 policy' },
        prompts: { type: 'array', items: { type: 'string' }, description: '批量提示词（每项一张；对象数组可用 items）' },
        prompt: { type: 'string', description: '单条提示词（批次一般用 prompts 传多条）' },
        scene: { type: 'string', description: '整体栏（单条批次时用；按 scene → char1 → char2 → prompt 拼接）' },
        character_1: { type: 'string', description: '角色 1 定妆栏（单条批次时用）' },
        character_2: { type: 'string', description: '角色 2 定妆栏（单条批次时用）' },
        characters: { type: 'array', items: { type: 'string' }, description: '更多角色定妆串（单条批次时用）' },
        model: { type: 'string' }, negative: { type: 'string' }, width: { type: 'number' }, height: { type: 'number' }, steps: { type: 'number' },
        filename: { type: 'string' }, completion_window_hours: { type: 'number', description: '1/6/12/24/48，默认 24' },
        batch_id: { type: 'string' }, limit: { type: 'number' }, offset: { type: 'number' },
      },
      output: {
        schema: { type: 'object', additionalProperties: true, properties: { ok: { type: 'boolean' }, message: { type: 'string' } } },
        render(_a, value) {
          const v = value && typeof value === 'object' ? value : {}
          if (v.ok === false) return [{ type: 'text', text: '✗ ' + String(v.message || '批次失败') }]
          const lines = []
          if (v.action === 'policy' && v.policy) {
            const p = v.policy
            lines.push('批次：' + (p.enabled ? (p.open ? '开放中' : '已启用但当前未开放') : '未启用') + ' · 张数 ' + p.min_count + '–' + p.max_count + (p.discount_enabled ? ' · 折扣 ' + p.discount_percent + '%' : ''))
          } else if (v.batch) {
            lines.push('✓ 批次 ' + (v.batch.id || '') + ' · 状态 ' + (v.batch.status || '') + ' · 张数 ' + (v.batch.count || v.count || '') + (v.expected ? ' · 预估 ' + v.expected.quoted_gems + ' Gems' : ''))
          } else if (v.result) {
            const its = v.result.items || []
            lines.push('批次列表：' + its.length + ' 个')
            for (const b of its.slice(0, 10)) lines.push('  ' + (b.id || '') + ' · ' + (b.status || '') + ' · ' + (b.count || '') + ' 张 · ' + (b.filename || ''))
          } else if (v.path) {
            lines.push('✓ 产物已下载：' + v.path + '（' + v.bytes + ' B）')
          } else if (v.validate) {
            lines.push('✓ 校验通过 · ' + v.validate.count + ' 条' + (v.validate.price ? ' · 预估 ' + JSON.stringify(v.validate.price) : ''))
          } else {
            lines.push(JSON.stringify(v).slice(0, 300))
          }
          return [{ type: 'text', text: lines.join('\n') }]
        },
      },
      async execute(args) { try { return await runBatch(args || {}) } catch (error) { return { ok: false, message: String((error && error.message) || error) } } },
    }))
    log('工具 rinko_nai_batch 已挂上')
  } catch (error) {
    log('注册 rinko_nai_batch 失败：' + String((error && error.message) || error))
  }

  try {
    ctx.tools.register(defineTool({
      name: 'rinko_nai_status',
      description:
        '查 Rinko NAI 出图通道的状态：可用模型列表、凭据与账户（Key 是否有效、Gems 余额、图包张数、自动建的 Key 的今日用量）、' +
        '最近一次生成记录。出图报错先跑它排障。',
      parameters: {},
      output: {
        schema: { type: 'object', additionalProperties: true, properties: { ok: { type: 'boolean' } } },
        render(_args, value) {
          const v = value && typeof value === 'object' ? value : {}
          if (v.ok === false) return [{ type: 'text', text: '✗ ' + String(v.message || '状态读取失败') }]
          const lines = []
          lines.push(`通道：${v.baseUrl || ''}`)
          lines.push(`凭据：${v.hasKey ? (v.keySource === 'auto' ? '自动 Key（登录建的）' : '手动 Key') : '无 Key'}${v.loggedIn ? ` · 已登录 ${v.username}` : ''}${v.keyValid === true ? ' · Key 有效' : v.keyValid === false ? ' · Key 无效：' + (v.keyError || '') : ''}`)
          if (v.account) lines.push(`账户：${v.account.username || ''} · Gems ${v.account.balance_gems ?? '?'} · 图包 ${v.account.image_pack_credits ?? '?'} 张 · 累计请求 ${v.account.request_count ?? '?'}`)
          if (v.selfError) lines.push('账户读取失败：' + v.selfError)
          if (v.modelsOk === true) lines.push(`模型 ${(v.models || []).length} 个：${(v.models || []).slice(0, 8).join(', ')}${(v.models || []).length > 8 ? ' …' : ''}`)
          else lines.push(`模型表读取失败：${v.modelsError || ''}`)
          if (v.quoteSample) lines.push('当前默认参数报价：' + JSON.stringify(v.quoteSample).slice(0, 240))
          if (v.autoKeyRecord) lines.push(`自动 Key：#${v.autoKeyRecord.id} · 今日已用 ${v.autoKeyRecord.used_gems_today} Gems`)
          if (v.lastGeneration) lines.push(`最近一次：${v.lastGeneration.at} · ${(v.lastGeneration.paths || []).length} 张 · ${v.lastGeneration.cost_gems || 0} Gems`)
          return [{ type: 'text', text: lines.join('\n') }]
        },
      },
      async execute() {
        try {
          return await runStatus()
        } catch (error) {
          return { ok: false, message: String((error && error.message) || error) }
        }
      },
    }))
    log('工具 rinko_nai_status 已挂上')
  } catch (error) {
    log('注册 rinko_nai_status 失败：' + String((error && error.message) || error))
  }

  // 手机端（DSH Go / web profile）不渲染插件的设置页——那是桌面 UI 的 slots 插槽。
  // 这个工具就是给那种场景用的：在对话里一句话改配置，完全不依赖任何界面。
  try {
    ctx.tools.register(defineTool({
      name: 'rinko_nai_config',
      description:
        '读写 Rinko NAI 插件配置。**手机端没有设置页时用这个代替**（DSH Go 不渲染插件设置面板）：' +
        '直接在对话里说「把 rinko 的 key 设成 ynai-xxx」「换成 ynai 站」「采样器改 k_dpmpp_2m」即可。' +
        '不传任何参数 = 只读当前配置（Key 只回掩码，绝不回显完整值）。',
      parameters: {
        apiKey: { type: 'string', description: '站点 API Key（ynai- 开头）。留空表示不改。写到当前站点。' },
        apiKeys: { type: 'string', description: '多 Key：每行一个，用于并发出图。留空不改。' },
        clearKey: { type: 'boolean', description: 'true = 清掉当前站点的 Key。' },
        activeSite: { type: 'string', description: '切站点：nai | ynai | custom。' },
        baseUrl: { type: 'string', description: '站点 Base URL，例如 https://nai.rinko.ai。' },
        label: { type: 'string', description: '站点显示名。' },
        apiType: { type: 'string', description: '协议：yesnai | openai。' },
        multiPerKey: { type: 'boolean', description: '同一把 Key 并发多张。' },
        img2img: { type: 'boolean', description: '启用图生图（要求站点支持）。' },
        batch: { type: 'boolean', description: '启用批量。' },
        model: { type: 'string', description: '默认模型，例如 nai-diffusion-4-5-full。' },
        width: { type: 'number' }, height: { type: 'number' }, steps: { type: 'number' }, scale: { type: 'number' },
        sampler: { type: 'string', description: '采样器，例如 k_dpmpp_2m。' },
        noise_schedule: { type: 'string' }, ucPreset: { type: 'number' },
        negativePrompt: { type: 'string' }, promptSuffix: { type: 'string' },
        qualityToggle: { type: 'boolean' }, freeGuard: { type: 'boolean', description: '免费档付费守卫。' },
        imageFormat: { type: 'string', description: 'png | webp。' },
        proxy: { type: 'string', description: "代理：'' = 直连；'env' = 读环境变量；或 http://127.0.0.1:10808。" },
        keepAliveSec: { type: 'number' }, generateTimeoutMs: { type: 'number' }, quoteTtlMinutes: { type: 'number' },
      },
      output: {
        schema: { type: 'object', additionalProperties: true, properties: { ok: { type: 'boolean' } } },
        render(_args, value) {
          const v = value && typeof value === 'object' ? value : {}
          if (v.ok === false) return [{ type: 'text', text: '✗ ' + String(v.message || '配置操作失败') }]
          const c = v.config || {}
          const s = (c.sites && c.sites[c.activeSite]) || {}
          const lines = [
            v.changed && v.changed.length ? '✓ 已保存：' + v.changed.join('、') : '（只读，未改动任何配置）',
            `站点：${c.activeSite || ''} · ${s.label || ''} · ${s.baseUrl || ''}`,
            `Key：${s.hasKey ? '已设置 ' + s.apiKeyMasked : '未设置'}${s.extraKeys ? ' · 额外 ' + s.extraKeys + ' 把' : ''}`,
            `默认参数：${c.model || ''} · ${c.width || '?'}×${c.height || '?'} · ${c.steps || '?'} 步 · CFG ${c.scale === undefined ? '?' : c.scale} · ${c.sampler || ''} / ${c.noise_schedule || ''}`,
            `开关：freeGuard ${c.freeGuard === false ? '关' : '开'} · img2img ${s.img2img === true ? '开' : '关'} · 图生图/格式 ${c.imageFormat || 'png'} · 代理 ${c.proxy ? c.proxy : '直连'}`,
            `配置文件：${CONFIG_PATH}`,
          ]
          return [{ type: 'text', text: lines.join('\n') }]
        },
      },
      async execute(args) {
        const a = args && typeof args === 'object' ? args : {}
        const body = {}
        const changed = []
        const stringFields = ['baseUrl', 'label', 'model', 'sampler', 'noise_schedule', 'negativePrompt', 'promptSuffix', 'imageFormat']
        const numberFields = ['width', 'height', 'steps', 'scale', 'ucPreset', 'keepAliveSec', 'generateTimeoutMs', 'quoteTtlMinutes']
        const boolFields = ['multiPerKey', 'img2img', 'batch', 'qualityToggle', 'freeGuard']
        for (const key of stringFields) {
          if (typeof a[key] === 'string' && a[key].trim() !== '') { body[key] = a[key].trim(); changed.push(key) }
        }
        for (const key of numberFields) {
          if (a[key] !== undefined && Number.isFinite(Number(a[key]))) { body[key] = Number(a[key]); changed.push(key) }
        }
        for (const key of boolFields) {
          if (typeof a[key] === 'boolean') { body[key] = a[key]; changed.push(key) }
        }
        if (typeof a.activeSite === 'string' && a.activeSite.trim() !== '') { body.activeSite = a.activeSite.trim(); changed.push('activeSite') }
        if (typeof a.apiType === 'string' && a.apiType.trim() !== '') { body.apiType = a.apiType.trim(); changed.push('apiType') }
        // proxy 允许显式传空串表示回到直连，所以单独处理。
        if (typeof a.proxy === 'string') { body.proxy = a.proxy.trim(); changed.push('proxy') }
        if (typeof a.apiKey === 'string' && a.apiKey.trim() !== '') { body.apiKey = a.apiKey.trim(); changed.push('apiKey') }
        if (typeof a.apiKeys === 'string' && a.apiKeys.trim() !== '') { body.apiKeys = a.apiKeys.trim(); changed.push('apiKeys') }
        if (a.clearKey === true) changed.push('apiKey(清除)')
        try {
          if (changed.length > 0) {
            const cfg2 = applyUpdate(body, { clearKey: a.clearKey === true })
            try { scheduleWarmup(200) } catch { /* 预热失败不影响配置 */ }
            return { ok: true, changed, config: cfg2 }
          }
          return { ok: true, changed, config: publicConfig() }
        } catch (error) {
          return { ok: false, message: String((error && error.message) || error) }
        }
      },
    }))
    log('工具 rinko_nai_config 已挂上')
  } catch (error) {
    log('注册 rinko_nai_config 失败：' + String((error && error.message) || error))
  }

  // ---- 2. 同源 API（设置页用） -----------------------------------------
  // webServer 走可选作用域注入：headless/tui 没有 webServer 时只跳过路由，工具照常可用。
  const registerRoutes = (webCtx) => {
    const connection = webCtx.get ? webCtx.get('connection') : null
    // 路由挂载时就能拿到真实 origin，别等设置页请求才记 Host。
    try {
      const origin = typeof webCtx.webServer.getOrigin === 'function' ? webCtx.webServer.getOrigin() : ''
      if (origin) bridge.lastHost = new URL(origin).host
    } catch { /* ignore */ }
    try {
      webCtx.webServer.register({
      kind: 'prefix',
      path: API_PREFIX,
      handler: async (req, res) => {
        const send = (status, payload, type = 'application/json; charset=utf-8') => {
          res.statusCode = status
          res.setHeader('content-type', type)
          res.setHeader('cache-control', 'no-store')
          res.end(typeof payload === 'string' ? payload : JSON.stringify(payload))
        }
        // DSH 官方访问检查：Host/Origin 围栏 + 浏览器登录态鉴权，挡掉跨站/DNS rebinding 调用。
        try {
          const rejection = connection && typeof connection.requestRejection === 'function' ? connection.requestRejection(req) : undefined
          if (rejection !== undefined) { res.statusCode = rejection; res.setHeader('content-type', 'text/plain'); return res.end(rejection === 401 ? 'unauthorized' : 'forbidden') }
        } catch { /* ignore */ }
        let route = '/'
        let search = new URLSearchParams()
        try {
          const parsed = new URL(req.url || '/', 'http://127.0.0.1')
          route = parsed.pathname.slice(API_PREFIX.length) || '/'
          search = parsed.searchParams
        } catch { /* keep defaults */ }
        try {
          bridge.lastSeen = new Date().toISOString()
          bridge.count += 1
          if (req.headers && req.headers.host) bridge.lastHost = String(req.headers.host)
          // CSRF/访问检查：写操作必须带同源客户端头（网页跨站无法伪造该头，且无 CORS 放行）。
          if (req.method !== 'GET' && req.method !== 'HEAD' && String((req.headers && req.headers['x-rinko-client']) || '') !== '1') {
            return send(403, { ok: false, error: '需要同源客户端请求（缺少 x-rinko-client 头）' })
          }

          if (route === '/state' && req.method === 'GET') {
            let models = []
            try { models = await listModels() } catch { models = FALLBACK_MODELS }
            return send(200, {
              ok: true,
              config: publicConfig(),
              mediaDir: MEDIA_DIR,
              configPath: CONFIG_PATH,
              bridge,
              lastGeneration,
              models,
            })
          }

          if (route === '/models' && req.method === 'GET') {
            try {
              const models = await listModels()
              return send(200, { ok: true, models })
            } catch (error) {
              return send(200, { ok: false, error: String((error && error.message) || error), models: FALLBACK_MODELS })
            }
          }

          if (route === '/config' && (req.method === 'POST' || req.method === 'PUT')) {
            const body = await readBody(req)
            const config2 = applyUpdate(body, {
              clearKey: body.clearKey === true,
              clearPassword: body.clearPassword === true,
              clearKeys: body.clearKeys === true,
            })
            // 换了站点/Key 之后连接环境变了，重新预热一次
            scheduleWarmup(200)
            return send(200, { ok: true, config: config2 })
          }

          if (route === '/keys/mint' && req.method === 'POST') {
            const body = await readBody(req)
            try { return send(200, await mintKeys(body.count)) } catch (error) { return send(200, { ok: false, error: String((error && error.message) || error) }) }
          }

          if (route === '/asset/sticker' && req.method === 'GET') {
            const f = join(ASSET_DIR, 'sticker.webp')
            if (!existsSync(f)) return send(404, { ok: false, error: '贴图不存在' })
            const bytes = readFileSync(f)
            res.statusCode = 200
            res.setHeader('content-type', 'image/webp')
            res.setHeader('cache-control', 'public, max-age=86400')
            return res.end(bytes)
          }

          // 从图片解析生成参数（法术解析）
          if (route === '/extract' && req.method === 'POST') {
            const body = await readBody(req, 30 * 1024 * 1024)
            try {
              const raw = String(body.data || body.base64 || '')
              const b64 = raw.replace(/^data:[^,]*,/, '')
              const buf = Buffer.from(b64, 'base64')
              return send(200, extractImageParams(buf))
            } catch (error) {
              return send(200, { ok: false, error: String((error && error.message) || error) })
            }
          }

          // 图片工具箱：放大 / 增强 / 标注
          if (route === '/tools' && req.method === 'POST') {
            const body = await readBody(req, 30 * 1024 * 1024)
            try {
              return send(200, await runImageTool(String(body.tool || ''), body.image || body.data, body.opts || {}))
            } catch (error) {
              return send(200, { ok: false, error: String((error && error.message) || error) })
            }
          }

          if (route === '/open' && req.method === 'POST') {
            const body = await readBody(req)
            let url = String(body.url || '').trim()
            if (url === '' && typeof body.kind === 'string') {
              const sid = SITE_IDS.includes(body.site) ? body.site : activeSiteKey()
              const base = String((config.sites[sid] && config.sites[sid].baseUrl) || SITES[sid].baseUrl).replace(/\/+$/, '')
              const pathMap = { register: '/register', console: '/keys', keys: '/keys', login: '/sign-in', dashboard: '/dashboard', docs: '/api-reference' }
              const p = pathMap[body.kind] || '/'
              url = base + p
            }
            try {
              const opened = openExternal(url)
              return send(200, { ok: true, url: opened })
            } catch (error) {
              return send(200, { ok: false, error: String((error && error.message) || error) })
            }
          }

          if (route === '/site' && (req.method === 'POST' || req.method === 'PUT')) {
            const body = await readBody(req)
            const id = String(body.site || body.activeSite || '').trim()
            if (!SITE_IDS.includes(id)) return send(400, { ok: false, error: '未知站点：' + id })
            config.activeSite = id
            saveConfig()
            // 站点变了 → 目标主机也变了，重新预热（listModels 命中缓存时不会真发请求）
            scheduleWarmup(200)
            let models = []
            try { models = await listModels() } catch { models = FALLBACK_MODELS }
            return send(200, { ok: true, config: publicConfig(), models })
          }

          if (route === '/login' && req.method === 'POST') {
            const body = await readBody(req)
            const username = String(body.username || '').trim()
            const password = String(body.password || '')
            const wantSite = SITE_IDS.includes(body.site) ? body.site : activeSiteKey()
            if (username === '' || password === '') return send(400, { ok: false, error: '账号或密码是空的' })
            config.activeSite = wantSite
            try {
              await login(username, password)
              const s = site()
              s.username = username
              s.password = password
              saveConfig()
              const account = await fetchAccount(siteCache().token)
              let keyInfo = { keyReady: false }
              try {
                const { token: key, kind } = await obtainApiKey()
                keyInfo = { keyReady: true, keyMasked: masked(key), keySource: kind }
              } catch (error) {
                keyInfo = { keyReady: false, keyError: String((error && error.message) || error) }
              }
              return send(200, {
                ok: true,
                site: wantSite,
                siteLabel: SITES[wantSite].label,
                account: account.account || null,
                balance: account.balance || null,
                selfError: account.selfError || null,
                ...keyInfo,
              })
            } catch (error) {
              return send(200, { ok: false, error: String((error && error.message) || error) })
            }
          }

          if (route === '/logout' && req.method === 'POST') {
            const s = site()
            if (s.keySource === 'auto') s.apiKey = ''
            s.password = ''
            s.username = ''
            loginCache[activeSiteKey()] = { token: '', at: 0 }
            saveConfig()
            return send(200, { ok: true, config: publicConfig() })
          }

          if (route === '/rekey' && req.method === 'POST') {
            try {
              const s = site()
              loginCache[activeSiteKey()] = { token: '', at: 0 }
              if (s.keySource === 'auto') s.apiKey = ''
              saveConfig()
              const { token: key, kind } = await obtainApiKey()
              return send(200, { ok: true, keyMasked: masked(key), keySource: kind })
            } catch (error) {
              return send(200, { ok: false, error: String((error && error.message) || error) })
            }
          }

          if (route === '/account' && req.method === 'GET') {
            try {
              const result = await runAccount()
              return send(200, result)
            } catch (error) {
              return send(200, { ok: false, error: String((error && error.message) || error) })
            }
          }

          if (route === '/activities' && req.method === 'GET') {
            try {
              return send(200, await runActivities({ limit: search.get('limit') }))
            } catch (error) {
              return send(200, { ok: false, error: String((error && error.message) || error) })
            }
          }

          if (route === '/topup-info' && req.method === 'GET') {
            try {
              return send(200, await runTopupInfo())
            } catch (error) {
              return send(200, { ok: false, error: String((error && error.message) || error) })
            }
          }

          if (route === '/topup-quote' && req.method === 'POST') {
            const body = await readBody(req)
            try {
              return send(200, await runTopupQuote(body.money_cents))
            } catch (error) {
              return send(200, { ok: false, error: String((error && error.message) || error) })
            }
          }

          if (route === '/pay' && req.method === 'POST') {
            const body = await readBody(req)
            try {
              return send(200, await runCreatePay(body.money_cents, body.payment_method))
            } catch (error) {
              return send(200, { ok: false, error: String((error && error.message) || error) })
            }
          }

          if (route === '/packs/purchase' && req.method === 'POST') {
            const body = await readBody(req)
            try {
              return send(200, await runBuyPacks(body.packs))
            } catch (error) {
              return send(200, { ok: false, error: String((error && error.message) || error) })
            }
          }

          if (route === '/gallery' && req.method === 'GET') {
            try {
              const result = await runGallery({
                limit: search.get('limit'),
                offset: search.get('offset'),
                rating: search.get('rating'),
              })
              return send(200, result)
            } catch (error) {
              return send(200, { ok: false, error: String((error && error.message) || error) })
            }
          }

          if (route === '/ledger' && req.method === 'GET') {
            try {
              const result = await runLedger({ limit: search.get('limit') })
              return send(200, result)
            } catch (error) {
              return send(200, { ok: false, error: String((error && error.message) || error) })
            }
          }

          // 站内画廊图片代理：需要登录态的 media/thumbnail 直接转发，避免前端跨域
          if ((route === '/thumb' || route === '/media') && req.method === 'GET') {
            const remote = search.get('url') || ''
            if (!remote.startsWith('/api/ynai/gallery/media/')) return send(403, { ok: false, error: '只允许代理画廊图片' })
            try {
              const session = await ensureLoginToken().catch(() => '')
              const bin = await requestBinary(remote, session ? { token: session } : {})
              if (!bin.ok) return send(bin.status === 404 ? 404 : 502, { ok: false, error: '画廊图片读取失败 HTTP ' + bin.status })
              res.statusCode = 200
              res.setHeader('content-type', bin.contentType)
              res.setHeader('cache-control', 'public, max-age=300')
              return res.end(bin.buffer)
            } catch (error) {
              return send(502, { ok: false, error: String((error && error.message) || error) })
            }
          }

          if (route === '/test' && (req.method === 'POST' || req.method === 'GET')) {
            const result = await runStatus()
            return send(200, result)
          }

          if (route === '/generate' && req.method === 'POST') {
            const body = await readBody(req)
            const hasField = ['scene', 'overall', 'character_1', 'char1', 'character_2', 'char2', 'characters'].some((k) => {
              const v = body[k]
              return Array.isArray(v) ? v.length > 0 : String(v || '').trim() !== ''
            })
            // v1.3.0：body 里带 image（本地路径或 base64）就走图生图，不再只认文生图。
            const hasImage = String(body.image || '').trim() !== ''
            if (!hasImage && String(body.prompt || '').trim() === '' && !hasField) return send(400, { ok: false, error: 'prompt / scene / character_1 / character_2 至少要填一个' })
            try {
              const result = hasImage
                ? await runImg2Img({ ...body, name: body.name || 'settings-edit' })
                : await runGenerate({ ...body, name: body.name || 'settings-test' })
              return send(200, result)
            } catch (error) {
              return send(200, { ok: false, error: String((error && error.message) || error) })
            }
          }

          if (route === '/file' && req.method === 'GET') {
            const target = search.get('path') || ''
            const abs = resolveMediaFile(target)
            if (!abs) return send(404, { ok: false, error: '文件不在了' })
            const bytes = readFileSync(abs)
            const fx = String(abs).toLowerCase().split('.').pop()
            const mime = fx === 'jpg' || fx === 'jpeg' ? 'image/jpeg' : fx === 'webp' ? 'image/webp' : fx === 'gif' ? 'image/gif' : 'image/png'
            res.statusCode = 200
            res.setHeader('content-type', mime)
            res.setHeader('content-length', String(bytes.length))
            res.setHeader('cache-control', 'public, max-age=60')
            return res.end(bytes)
          }

          return send(404, { ok: false, error: 'not found: ' + route })
        } catch (error) {
          return send(500, { ok: false, error: String((error && error.message) || error) })
        }
      },
    })
      log(`同源 API ${API_PREFIX} 已挂上；图片目录 ${MEDIA_DIR}`)
    } catch (error) {
      log('注册同源 API 失败：' + String((error && error.message) || error))
    }
  }
  try {
    if (typeof ctx.inject === 'function') ctx.inject(['webServer'], registerRoutes)
    else if (ctx.webServer) registerRoutes(ctx)
    else log('无 webServer 服务，跳过同源路由（headless/tui 下工具照常可用）')
  } catch (error) {
    log('webServer 注入失败：' + String((error && error.message) || error))
  }

  const s = site()
  const stateText = s.apiKey
    ? (s.keySource === 'auto' ? '自动 Key' : '手动 Key')
    : (s.username ? '已登录，还没建 Key' : '还没配凭据')
  log(`已加载（${SITES[activeSiteKey()].label} ${stateText}，默认 ${config.model}）`)
}
