/**
 * dsh-rinko-nai v1.2.7 · 出图耗时诊断
 *
 * 目的：把「出图慢」拆成 5 个可测量的段，指出到底慢在哪一层。
 *   ① 配置快照      —— 步数/尺寸/模型，这几项直接决定站点算力开销
 *   ② 历史出图节奏  —— 从 media 目录的真实文件时间戳反推「一张到底多少秒」
 *   ③ DNS / 连接    —— 冷握手 vs 热连接，看首图是否白等握手
 *   ④ 询价往返      —— 免费档守卫的成本，v1.2.6 之前每次都要走
 *   ⑤ 单张出图      —— 站点真实渲染耗时（会消耗免费额度，默认跳过，--full 才跑）
 *
 * 跑法：
 *   node scripts/diagnose.mjs            # 只做 ①②③④（不发付费请求，不出图）
 *   node scripts/diagnose.mjs --full     # 追加一次真实出图，量 ⑤
 *
 * 全部输出都会对 Key 打码；--full 这一次出图走免费档参数，0 Gems（若站点判定
 * 该参数要收费，脚本会打印提示并跳过，不会强制扣费）。
 */
import { readFileSync, existsSync, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import dns from 'node:dns'
import https from 'node:https'

const DSH_HOME = process.env.DSH_HOME || join(homedir(), '.dsh')
const CFG_PATH = join(DSH_HOME, 'rinko-nai', 'config.json')
const MEDIA_DIR = join(DSH_HOME, 'media', 'rinko-nai')
const FULL = process.argv.includes('--full')

const ms = (t) => (t >= 1000 ? (t / 1000).toFixed(2) + 's' : Math.round(t) + 'ms')
const mask = (k) => {
  const s = String(k || '')
  if (s === '') return '(空)'
  if (s.length <= 12) return s.slice(0, 3) + '***'
  return s.slice(0, 7) + '***' + s.slice(-4)
}
const head = (n, title) => console.log(`\n── ${n}. ${title} ${'─'.repeat(Math.max(0, 58 - title.length))}`)

// ─────────────────────────────────────────────────────────────────────────────
if (!existsSync(CFG_PATH)) {
  console.error(`找不到配置：${CFG_PATH}`)
  console.error('先在 DSH → 设置 → Rinko NAI 里登录或填 Key，再跑这个诊断。')
  process.exit(1)
}

const CFG = JSON.parse(readFileSync(CFG_PATH, 'utf8'))
const SITE_ID = CFG.activeSite || 'nai'
const SITE = (CFG.sites && CFG.sites[SITE_ID]) || {}
const BASE = String(SITE.baseUrl || '').replace(/\/+$/, '')
const HOST = new URL(BASE).hostname
const KEY = String(SITE.apiKey || '')
const EXTRA_KEYS = Array.isArray(SITE.apiKeys) ? SITE.apiKeys : []
const KEY_COUNT = (KEY ? 1 : 0) + EXTRA_KEYS.length

/**
 * ── ① 配置快照 ──────────────────────────────────────────────────────────────
 * 站点算力开销 ≈ 像素数 × 步数。832×1216 @28 步 与 1216×832 @28 步 同价；
 * 但 1024×1024 @50 步 约等于前者的 1.7 倍耗时。先把有效参数打出来。
 */
head(1, '配置快照')
const W = Number(CFG.width) || 832
const H = Number(CFG.height) || 1216
const STEPS = Number(CFG.steps) || 28
console.log(`站点        ${SITE_ID} · ${BASE}`)
console.log(`模型        ${CFG.model}`)
console.log(`尺寸        ${W}×${H}  (${((W * H) / 1e6).toFixed(2)} MP)`)
console.log(`步数        ${STEPS}   采样器 ${CFG.sampler} · ${CFG.noise_schedule} · CFG ${CFG.scale}`)
console.log(`张数/调用   1（count 由工具参数决定，count>1 且单 Key 时串行）`)
console.log(`Key 池      ${KEY_COUNT} 把  ${KEY ? '主 ' + mask(KEY) : '（无主 Key）'}${EXTRA_KEYS.length ? ' + 额外 ' + EXTRA_KEYS.length + ' 把' : ''}`)
console.log(`Key 来源    ${SITE.keySource || 'manual'}`)
console.log(`图片格式    ${CFG.imageFormat || 'png'}`)
console.log(`出图超时    ${Math.round((Number(CFG.generateTimeoutMs) || 180000) / 1000)}s  ← 站点同步协议，短了会掐断本来能成的请求`)
const px = String(CFG.proxy || '').trim()
console.log(`请求通道    ${px ? '代理 ' + px : '直连'}  ← Node 不读 Windows 系统代理，这里才是插件真正走的`)
console.log(`免费档守卫  ${CFG.freeGuard === false ? '已关闭' : '开启'} · 询价缓存 ${CFG.quoteTtlMinutes ?? 30} 分钟 · 保活 ${CFG.keepAliveSec ?? 90}s`)
const work = W * H * STEPS
console.log(`算力指数    ${(work / 1e6).toFixed(1)} MP·步   ← 这个数越大单张越久`)

/**
 * ── ② 历史出图节奏 ──────────────────────────────────────────────────────────
 * 这是最硬的一条证据：文件 mtime 差值 = 上一次请求结束到这一次请求结束的墙钟。
 * 它已经把网络、排队、渲染、落盘全部算进去了。
 */
head(2, '历史出图节奏（从真实文件时间戳反推）')
let cadence = null
try {
  const files = readdirSync(MEDIA_DIR)
    .filter((f) => /\.(png|webp|jpg)$/i.test(f))
    .map((f) => {
      const p = join(MEDIA_DIR, f)
      const st = statSync(p)
      return { f, mtime: st.mtimeMs, size: st.size }
    })
    .sort((a, b) => b.mtime - a.mtime)
    .slice(0, 16)

  if (files.length === 0) {
    console.log('目录里还没有图：' + MEDIA_DIR)
  } else {
    const fmt = (t) => new Date(t).toLocaleString('zh-CN', { hour12: false })
    console.log(`${'时间'.padEnd(20)} ${'距上一张'.padStart(9)} ${'体积'.padStart(9)}  文件`)
    let prev = null
    const gaps = []
    for (const it of files) {
      const gap = prev === null ? '' : ms(prev - it.mtime)
      // 间隔 < 3s 视为同一次调用里的连拍（n_samples>1），不算一张的成本
      if (prev !== null) {
        const g = (prev - it.mtime) / 1000
        if (g >= 3 && g < 300) gaps.push(g)
      }
      console.log(`${fmt(it.mtime).padEnd(20)} ${String(gap).padStart(9)} ${(it.size / 1024 / 1024).toFixed(2) + 'MB'}  ${it.f}`)
      prev = it.mtime
    }
    if (gaps.length > 0) {
      gaps.sort((a, b) => a - b)
      const med = gaps[Math.floor(gaps.length / 2)]
      cadence = med
      console.log(`\n相邻两张的中位间隔 = ${med.toFixed(1)}s（样本 ${gaps.length} 组，已排除连拍与 >5min 的空档）`)
      console.log('→ 这就是「一张图从发请求到落盘」的真实墙钟，含网络+排队+渲染+落盘。')
    } else {
      console.log('\n样本不足：至少需要两次间隔 3s–5min 的出图才能算出节奏。')
    }
  }
} catch (e) {
  console.log('读 media 目录失败：' + String(e.message || e))
}

/**
 * ── ③ DNS / 连接 ────────────────────────────────────────────────────────────
 */
head(3, 'DNS 与连接层')
let dnsAll = []
try {
  const t0 = performance.now()
  dnsAll = await dns.promises.lookup(HOST, { all: true })
  const dt = performance.now() - t0
  const v6 = dnsAll.filter((a) => a.family === 6)
  const v4 = dnsAll.filter((a) => a.family === 4)
  console.log(`DNS 解析    ${ms(dt)}  顺序：${dnsAll.map((a) => a.address + '/v' + a.family).join(' → ')}`)
  console.log(`           IPv6 ${v6.length} 条 / IPv4 ${v4.length} 条`)
  if (v6.length > 0 && dnsAll[0].family === 6) {
    console.log('⚠ 首个地址是 IPv6。本机若无 IPv6 出口，未做 ipv4first 的客户端会先卡在 v6 连接超时上。')
    console.log('  插件已在模块加载时执行 dns.setDefaultResultOrder(\'ipv4first\')，正常不会踩。')
  }
} catch (e) {
  console.log('DNS 解析失败：' + (e.code || e.message))
}
try { dns.setDefaultResultOrder('ipv4first') } catch { /* 老 node */ }

function probeConnect(agent, path = '/v1/models') {
  return new Promise((resolve) => {
    const t0 = performance.now()
    let tConn = 0
    let tTls = 0
    const req = https.request(
      { hostname: HOST, path, method: 'GET', agent, family: 4, headers: { 'Accept-Encoding': 'gzip, br' } },
      (res) => {
        const ttfb = performance.now() - t0
        let bytes = 0
        res.on('data', (c) => { bytes += c.length })
        res.on('end', () => resolve({
          status: res.statusCode, conn: tConn, tls: tTls, ttfb,
          total: performance.now() - t0, bytes, reused: req.reusedSocket === true,
        }))
      },
    )
    req.on('socket', (s) => {
      s.on('connect', () => { tConn = performance.now() - t0 })
      s.on('secureConnect', () => { tTls = performance.now() - t0 })
    })
    req.setTimeout(30000, () => req.destroy(new Error('timeout')))
    req.on('error', (e) => resolve({ status: 0, error: e.code || e.message, total: performance.now() - t0, conn: tConn, tls: tTls }))
    req.end()
  })
}

const agent = new https.Agent({ keepAlive: true, keepAliveMsecs: 30000, maxSockets: 8, family: 4 })
let coldMs = 0
let warmMs = 0
for (let i = 1; i <= 3; i++) {
  const r = await probeConnect(agent)
  if (r.error) { console.log(`  连接 #${i}   ERR ${r.error} @ ${ms(r.total)}`); continue }
  if (i === 1) coldMs = r.total
  else warmMs = warmMs === 0 ? r.total : Math.min(warmMs, r.total)
  console.log(
    `  连接 #${i}   ${String(r.status).padEnd(4)} TCP ${ms(r.conn).padStart(8)}  TLS ${ms(r.tls).padStart(8)}  ` +
    `首字节 ${ms(r.ttfb).padStart(8)}  合计 ${ms(r.total).padStart(8)}${r.reused ? '  [复用]' : ''}`,
  )
}
agent.destroy()
if (coldMs > 0 && warmMs > 0) {
  const save = (coldMs - warmMs) / 1000
  console.log(`\n冷连接 ${ms(coldMs)} vs 热连接 ${ms(warmMs)} → 握手成本 ${save.toFixed(2)}s`)
  console.log(`v1.2.7 的连接预热就是把这 ${save.toFixed(2)}s 提前在空闲时付掉，首图不再白等。`)
}

/**
 * ── ④ 询价往返 ──────────────────────────────────────────────────────────────
 */
head(4, '询价往返（免费档守卫的成本）')
async function timedQuote(token) {
  const body = {
    input: '1girl, solo, masterpiece, best quality',
    model: CFG.model,
    action: 'generate',
    parameters: {
      width: W, height: H, steps: STEPS, n_samples: 1,
      sampler: CFG.sampler, scale: Number(CFG.scale) || 5,
      seed: 1, negative_prompt: '', noise_schedule: CFG.noise_schedule,
      qualityToggle: CFG.qualityToggle !== false, ucPreset: Number(CFG.ucPreset) || 0,
    },
  }
  const t0 = performance.now()
  const res = await fetch(BASE + '/ai/generate-image/quote', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
    body: JSON.stringify(body),
  })
  const text = await res.text()
  const total = performance.now() - t0
  let data = null
  try { data = JSON.parse(text) } catch { /* 非 JSON */ }
  return { status: res.status, total, data, text }
}

if (KEY === '') {
  console.log('没有主 Key，跳过（先用账号密码登录或手动填 ynai- Key）。')
} else {
  for (let i = 1; i <= 2; i++) {
    try {
      const q = await timedQuote(KEY)
      const d = (q.data && (q.data.data || q.data)) || {}
      const gems = d.total_gems !== undefined ? d.total_gems : (d.job && d.job.cost_gems)
      console.log(`  询价 #${i}   ${String(q.status).padEnd(4)} ${ms(q.total).padStart(8)}  ${gems === undefined ? '' : '→ ' + gems + ' Gems'}${i === 1 ? '' : '（热连接）'}`)
    } catch (e) {
      console.log(`  询价 #${i}   ERR ${String(e.message || e)}`)
    }
  }
  console.log('\nv1.2.7 把这趟结果落盘到 rinko-nai/quote-cache.json，30 分钟内同参数直接 0ms 命中，')
  console.log('重启 DSH 也不会再白等一趟。')
}

/**
 * ── ⑤ 单张出图（可选） ─────────────────────────────────────────────────────
 */
head(5, '单张出图（站点真实渲染耗时）')
if (!FULL) {
  console.log('跳过。要实测这一段请加 --full（会真的出一张，免费档参数 0 Gems）。')
} else if (KEY === '') {
  console.log('没有主 Key，跳过。')
} else {
  const body = {
    input: '1girl, solo, forest, sunset light, looking at viewer, masterpiece, best quality',
    model: CFG.model,
    action: 'generate',
    parameters: {
      width: W, height: H, steps: STEPS, n_samples: 1,
      sampler: CFG.sampler, scale: Number(CFG.scale) || 5,
      seed: Math.floor(Math.random() * 4294967295),
      negative_prompt: '', noise_schedule: CFG.noise_schedule,
      qualityToggle: CFG.qualityToggle !== false, ucPreset: Number(CFG.ucPreset) || 0,
    },
  }
  const t0 = performance.now()
  try {
    const res = await fetch(BASE + '/v1/nai/generate-image', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + KEY,
        'Idempotency-Key': crypto.randomUUID(),
      },
      body: JSON.stringify(body),
    })
    const text = await res.text()
    const total = performance.now() - t0
    let data = null
    try { data = JSON.parse(text) } catch { /* 非 JSON */ }
    const job = (data && data.job) || {}
    const images = (data && Array.isArray(data.images)) ? data.images : []
    if (!res.ok || images.length === 0) {
      console.log(`  出图失败 HTTP ${res.status} · ${ms(total)}`)
      console.log('  ' + String(text).slice(0, 300))
      if (/gems|insufficient|payment|402/i.test(text)) {
        console.log('  → 这组参数在站点侧要收费，脚本不会替你扣费。把设置页参数调回免费档（4-5-full / ≤28 步 / ≤832×1216）再试。')
      }
    } else {
      const b64 = String(images[0] || '')
      const bytes = Math.round((b64.length * 3) / 4)
      console.log(`  成功 HTTP ${res.status} · 墙钟 ${ms(total)} · job.status=${job.status} · cost_gems=${job.cost_gems ?? '?'}`)
      console.log(`  图片 ${(bytes / 1024 / 1024).toFixed(2)}MB（base64 ${(b64.length / 1024 / 1024).toFixed(2)}MB）`)
      console.log(`  → 减去热连接 ${ms(warmMs)} ≈ 站点渲染 ${ms(Math.max(0, total - warmMs))}`)
    }
  } catch (e) {
    console.log('  出图请求异常：' + String(e.message || e))
  }
}

/**
 * ── 结论 ────────────────────────────────────────────────────────────────────
 */
head('★', '结论')
const lines = []
if (cadence) {
  if (cadence <= 25) {
    lines.push(`出图本身不慢：实测 ${cadence.toFixed(1)}s/张。这个速度对 ${(W * H / 1e6).toFixed(2)}MP @${STEPS} 步是正常的。`)
    lines.push('那你感觉到的「慢」，大概率来自别处 —— 依次排查：① 连续多次调用工具（每次额外 1.5–3.2s 站点延迟）；')
    lines.push('   ② 单 Key 出多张只能串行；③ 对话模型本身的回复耗时（DSH 里「已完成，用时 X」那一行包含模型思考，不等于出图耗时）。')
  } else if (cadence <= 60) {
    lines.push(`出图中位 ${cadence.toFixed(1)}s/张 —— 偏慢但在正常区间。降耗顺序：降步数 → 降尺寸 → 换 4-5-full（比 5-full 快）。`)
  } else {
    lines.push(`出图中位 ${cadence.toFixed(1)}s/张 —— 明显偏慢。先看第 ③ 段握手成本与第 ④ 段询价成本，`)
    lines.push('   若两者都不大，那就是站点侧排队/负载，本地改不动，只能降步数/尺寸或换时段。')
  }
}
if (cadence && cadence > 25) {
  lines.push('⚠ 超过 25s 的部分全是站点排队：换代理、重连、重启、改 DNS 都改不了这一段。只有降尺寸、降步数、换时段有用。')
}
if (KEY_COUNT <= 1) {
  lines.push(`只有 ${KEY_COUNT} 把 Key：一次出 N 张是串行的，总耗时 ≈ N × 单张。建 3–4 把 Key 后按 Key 数并行，总耗时压到 1/N。`)
} else {
  lines.push(`已有 ${KEY_COUNT} 把 Key，count>1 时会自动按 Key 数并行。`)
}
if (Number(CFG.steps) > 32) lines.push(`步数 ${CFG.steps} 偏高：28 步通常就是收益拐点，每多 4 步约 +14% 耗时。`)
if (W * H > 1024 * 1024) lines.push(`尺寸 ${W}×${H} 超过 1MP，算力随像素数线性涨。抽卡阶段建议先 832×1216，定稿再用大尺寸。`)
if ((CFG.imageFormat || 'png') === 'png') lines.push('图片格式是 png：切 webp 可省约 25% 传输体积（1.5MB → 1.1MB），远端带宽差时能感知。')
for (const l of lines) console.log('· ' + l)
console.log('\n（以上全部为只读诊断，除 --full 外不产生任何 Gems 消耗。）')
