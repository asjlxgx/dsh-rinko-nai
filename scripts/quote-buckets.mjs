/**
 * dsh-rinko-nai · 免费档分辨率扫描（v1.2.8 附带）
 *
 * 目的：把「哪些尺寸不用花 Gems」这件事从传闻变成可复现的表。
 *
 * 为什么需要这个脚本：站点有两个收费公式 ——
 *   pricing_mode = "gems_flat"      → 命中免费档，0 Gems
 *   pricing_mode = "anlas_formula"  → 按 Anlas 公式折成 Gems，收钱
 * 「gems_flat 还是 anlas_formula」不看像素数，看**是不是官方分辨率档**。
 * 实测 1024×768 只有 0.79MP（连 1MP 都没到）却要 65 Gems；1344×768 要 85 Gems。
 * 所以「没超 1024×1024 就免费」是错的，务必先用这张表确认。
 *
 * 跑法（全部走 /ai/generate-image/quote，只读、0 Gems、不产生图）：
 *   node scripts/quote-buckets.mjs                  # 扫内置的常见档位
 *   node scripts/quote-buckets.mjs 1216 832         # 只问一个尺寸
 *   node scripts/quote-buckets.mjs 1216 832 1024 1024 768 1024   # 问多个
 *
 * 退出码：0 全部免费 / 2 有付费档位 / 1 参数或网络错误
 */
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import http from 'node:http'
import https from 'node:https'
import tls from 'node:tls'

const DSH_HOME = process.env.DSH_HOME || join(homedir(), '.dsh')
const CFG_PATH = join(DSH_HOME, 'rinko-nai', 'config.json')

// 常见档位：官方三档 + 一批「看着差不多但其实要钱」的对照组
const DEFAULT_SIZES = [
  [1216, 832], [832, 1216], [1024, 1024],
  [1152, 896], [896, 1152],
  [1280, 768], [1024, 768], [768, 1024],
  [1344, 768], [1536, 640], [1472, 832], [1280, 896], [1024, 640],
]

let CFG
try {
  CFG = JSON.parse(readFileSync(CFG_PATH, 'utf8'))
} catch (e) {
  console.error('读不到配置：' + CFG_PATH)
  console.error('先在 DSH → 设置 → Rinko NAI 登录或填 Key。')
  process.exit(1)
}

const SITE_ID = CFG.activeSite || 'nai'
const SITE = (CFG.sites && CFG.sites[SITE_ID]) || {}
const BASE = String(SITE.baseUrl || '').replace(/\/+$/, '')
const KEY = String(SITE.apiKey || '')
if (BASE === '' || KEY === '') {
  console.error('站点 ' + SITE_ID + ' 的 baseUrl 或 apiKey 是空的，先登录。')
  process.exit(1)
}
if (String(SITE.apiType || 'yesnai') === 'openai') {
  console.error('当前站点是 OpenAI 兼容协议，没有 quote 端点，无法询价。')
  process.exit(1)
}

const HOST = new URL(BASE).hostname
const PORT = Number(new URL(BASE).port) || 443
const PROXY = String(CFG.proxy || '').trim()

/** 走 HTTP 代理时要自己开 CONNECT 隧道；Node 的 fetch/https 都不会读系统代理。 */
class TunnelAgent extends https.Agent {
  constructor(proxyUrl) { super({ keepAlive: true, maxSockets: 1 }); this.px = new URL(proxyUrl) }
  createConnection(options, cb) {
    const px = this.px
    const auth = px.username
      ? 'Basic ' + Buffer.from(decodeURIComponent(px.username) + ':' + decodeURIComponent(px.password)).toString('base64')
      : undefined
    const req = http.request({
      host: px.hostname,
      port: Number(px.port) || 80,
      method: 'CONNECT',
      path: options.host + ':' + options.port,
      headers: auth ? { 'Proxy-Authorization': auth } : {},
    })
    req.once('connect', (res, socket) => {
      if (res.statusCode !== 200) return cb(new Error('代理 CONNECT ' + res.statusCode))
      const s = tls.connect({ socket, servername: options.host, ALPNProtocols: ['http/1.1'] }, () => cb(null, s))
      s.once('error', cb)
    })
    req.once('error', cb)
    req.end()
  }
}

const agent = PROXY ? new TunnelAgent(PROXY) : new https.Agent({ keepAlive: true, maxSockets: 1, family: 4 })

/**
 * 不要加 Accept-Encoding: gzip —— 这个脚本不接 decompress，
 * 加了之后响应体是二进制，JSON.parse 会静默失败，字段全变 undefined，
 * 看上去就像「站点没返回 Gems」。
 */
function quoteOnce(w, h) {
  const body = {
    input: '1girl, solo',
    model: String(CFG.model || 'nai-diffusion-4-5-full'),
    action: 'generate',
    parameters: {
      width: w, height: h,
      steps: Number(CFG.steps) || 28,
      n_samples: 1,
      sampler: String(CFG.sampler || 'k_euler_ancestral'),
      scale: Number(CFG.scale) || 5,
      seed: 1,
      negative_prompt: String(CFG.negativePrompt || ''),
      noise_schedule: String(CFG.noise_schedule || 'karras'),
      qualityToggle: CFG.qualityToggle !== false,
      ucPreset: Number(CFG.ucPreset) || 0,
    },
  }
  const payload = Buffer.from(JSON.stringify(body))
  return new Promise((resolve) => {
    const t0 = performance.now()
    const req = https.request({
      hostname: HOST, port: PORT, path: '/ai/generate-image/quote', method: 'POST', agent, family: 4,
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': payload.length,
        Authorization: 'Bearer ' + KEY,
      },
    }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        let json = null
        try { json = JSON.parse(text) } catch { /* 非 JSON：下面按 raw 报错 */ }
        resolve({ status: res.statusCode, json, text, ms: performance.now() - t0 })
      })
    })
    req.setTimeout(30000, () => req.destroy(new Error('timeout')))
    req.on('error', (e) => resolve({ status: 0, json: null, text: String(e.code || e.message), ms: performance.now() - t0 }))
    req.write(payload)
    req.end()
  })
}

/**
 * 这一轮的实测：13 个请求里第 1 个吃了 ECONNRESET。
 * 原因是 keep-alive 复用到了一条对端已经关掉的隧道（代理侧空闲回收），
 * 客户端还不知道。重连一次必然成功，所以对网络类失败重试一次。
 */
async function quote(w, h) {
  let r = await quoteOnce(w, h)
  if (r.status === 0) {
    await new Promise((res) => setTimeout(res, 300))
    r = await quoteOnce(w, h)
    r.retried = true
  }
  return r
}

// ── 参数解析 ─────────────────────────────────────────────────────────────────
const nums = process.argv.slice(2).map(Number).filter((n) => Number.isFinite(n) && n > 0)
let sizes = DEFAULT_SIZES
if (nums.length > 0) {
  if (nums.length % 2 !== 0) {
    console.error('尺寸要成对给：node scripts/quote-buckets.mjs <宽> <高> [<宽> <高> ...]')
    process.exit(1)
  }
  sizes = []
  for (let i = 0; i < nums.length; i += 2) sizes.push([nums[i], nums[i + 1]])
}

console.log('站点   ' + SITE_ID + ' · ' + BASE)
console.log('通道   ' + (PROXY ? '代理 ' + PROXY : '直连'))
console.log('模型   ' + CFG.model + ' · ' + (Number(CFG.steps) || 28) + ' 步 · CFG ' + (Number(CFG.scale) || 5) +
  ' · negative ' + (String(CFG.negativePrompt || '') === '' ? '空' : String(CFG.negativePrompt).split(', ').length + ' 项'))
console.log('\n（/ai/generate-image/quote 是只读接口，0 Gems，不出图）\n')

const pad = (s, n, right) => (right ? String(s).padStart(n) : String(s).padEnd(n))
console.log('  ' + pad('尺寸', 12) + pad('像素', 10, true) + '  ' + pad('比例', 7, true) + '  ' +
  pad('Gems', 6, true) + '  ' + pad('计费模式', 14) + '  ' + pad('耗时', 9, true) + '  档别')

const rows = []
let anyPaid = false
for (const [w, h] of sizes) {
  const r = await quote(w, h)
  const d = r.json || {}
  const raw = d.total_gems !== undefined ? d.total_gems : (d.job && d.job.cost_gems)
  const gems = Number(raw)
  const mode = String(d.pricing_mode || (r.status === 200 ? '?' : 'HTTP ' + r.status))
  const cost = Number.isFinite(gems) ? gems : null
  if (cost !== null && cost > 0) anyPaid = true
  const kind = w > h ? '横' : (w === h ? '方' : '竖')
  rows.push({ w, h, px: w * h, ratio: w / h, gems: cost, mode, kind })
  console.log('  ' + pad(w + '×' + h, 12) + pad(w * h, 10, true) + '  ' + pad((w / h).toFixed(3), 7, true) + '  ' +
    pad(cost === null ? '?' : cost, 6, true) + '  ' + pad(mode, 14) + '  ' + pad(Math.round(r.ms) + 'ms' + (r.retried ? '(重连)' : ''), 9, true) + '  ' + kind)
  if (cost === null && r.status !== 200) {
    console.log('        ' + String(r.text).replace(/\s+/g, ' ').slice(0, 160))
  }
}

const free = rows.filter((r) => r.gems === 0)
console.log('\n免费（0 Gems）' + free.length + ' / ' + rows.length + '：')
if (free.length === 0) {
  console.log('  一个都没有 —— 当前模型/步数组合可能整体不在免费档内。')
} else {
  for (const f of free) console.log('  ' + f.w + '×' + f.h + '   ' + f.ratio.toFixed(3) + '   ' + f.kind)
}
const cheapestPaid = rows.filter((r) => r.gems > 0).sort((a, b) => a.gems - b.gems)[0]
if (cheapestPaid) {
  console.log('\n最便宜的付费档 ' + cheapestPaid.w + '×' + cheapestPaid.h + ' = ' + cheapestPaid.gems + ' Gems' +
    '（比例 ' + cheapestPaid.ratio.toFixed(3) + '）；像素 ' + cheapestPaid.px + ' 其实并不超标 —— 收费与否看档位，不看像素。')
}
console.log('\n经验值（2026-12-02 实测 nai.rinko.ai / 4-5-full / 23 步）：')
console.log('  免费档只有 1216×832（横）、832×1216（竖）、1024×1024（方）三个。')
console.log('  想要更宽的画面（16:9、2.4:1）只能付 80–100 Gems/张，或者出图后裁切。')

agent.destroy()
process.exit(anyPaid ? 2 : 0)
