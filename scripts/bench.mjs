/**
 * 改前基线：裸 undici fetch（v1.2.5 的网络层就是这个），用来对照 v1.2.6 的提速。
 *
 * 会踩到两个坑，正是 v1.2.6 修掉的：
 *   · IPv6 优先 → 本机 v6 不通时一路等到 undici 的 10s 连接超时
 *   · 4s keepAliveTimeout → 每次调用都重做 TCP+TLS 握手
 *
 * 要测插件真实路径请用 scripts/bench-live.mjs。
 *
 * 跑法：
 *   node scripts/bench.mjs                 # 默认读 $DSH_HOME/rinko-nai/config.json
 *   node scripts/bench.mjs 3               # 同参数跑 3 轮取中位
 */

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const DSH_HOME = process.env.DSH_HOME || join(homedir(), '.dsh')
const CFG = JSON.parse(readFileSync(join(DSH_HOME, 'rinko-nai', 'config.json'), 'utf8'))
const SITE = CFG.sites[CFG.activeSite] || CFG.sites.nai
const BASE = String(SITE.baseUrl || '').replace(/\/+$/, '')
const KEY = SITE.apiKey

const ROUNDS = Math.max(1, Number(process.argv[2]) || 1)
const PROMPT = '1girl, silver hair, landscape, forest, warm sunset light, looking at viewer, masterpiece, best quality'

async function timed(label, url, body, headers) {
  const t0 = performance.now()
  let ttfb = 0
  const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body) })
  ttfb = performance.now() - t0
  const text = await res.text()
  const t1 = performance.now() - t0
  return { label, status: res.status, ttfb, total: t1, bytes: Buffer.byteLength(text), text }
}

function basePayload(over) {
  return Object.assign({
    input: PROMPT,
    model: CFG.model,
    action: 'generate',
    parameters: {
      width: CFG.width, height: CFG.height,
      steps: CFG.steps,
      n_samples: 1,
      sampler: CFG.sampler,
      scale: CFG.scale,
      seed: Math.floor(Math.random() * 4294967295),
      negative_prompt: CFG.negativePrompt || '',
      noise_schedule: CFG.noise_schedule,
      qualityToggle: CFG.qualityToggle !== false,
      ucPreset: Number(CFG.ucPreset) || 0,
    },
  }, over || {})
}

const auth = { 'Content-Type': 'application/json', Authorization: 'Bearer ' + KEY }

function row(r) {
  return `  ${r.label.padEnd(22)} ${String(r.status).padEnd(4)} ttfb ${r.ttfb.toFixed(0).padStart(6)}ms  total ${r.total.toFixed(0).padStart(6)}ms  ${(r.bytes / 1024).toFixed(0)}KB`
}

console.log('site      : ' + BASE)
console.log('model     : ' + CFG.model + '  ' + CFG.width + 'x' + CFG.height + '  steps ' + CFG.steps + '  ' + CFG.sampler)
console.log('rounds    : ' + ROUNDS)
console.log('')

const quotes = []
const gens = []
const writes = []

for (let i = 0; i < ROUNDS; i++) {
  const q = await timed('quote', BASE + '/ai/generate-image/quote', basePayload(), auth)
  quotes.push(q)
  console.log(row(q))
  const g = await timed('generate-image', BASE + '/v1/nai/generate-image', basePayload(), { ...auth, 'Idempotency-Key': crypto.randomUUID() })
  gens.push(g)
  console.log(row(g))
  // 落盘耗时单算
  try {
    const j = JSON.parse(g.text)
    const b64 = (j.images && j.images[0]) || ''
    const t0 = performance.now()
    const buf = Buffer.from(b64, 'base64')
    mkdirSync(join(DSH_HOME, 'media', 'rinko-nai'), { recursive: true })
    writeFileSync(join(DSH_HOME, 'media', 'rinko-nai', '_bench-' + i + '.png'), buf)
    const dt = performance.now() - t0
    writes.push(dt)
    console.log(`  ${'write'.padEnd(22)} ${'-'.padEnd(4)}                        total ${dt.toFixed(0).padStart(6)}ms  ${(buf.length / 1024 / 1024).toFixed(2)}MB`)
  } catch (e) {
    console.log('  write 跳过：' + String(e.message || e))
  }
  if (i === 0) console.log('  job: ' + String(g.text).slice(0, 200))
  console.log('')
}

const med = (a) => a.length ? a.slice().sort((x, y) => x - y)[Math.floor(a.length / 2)] : 0
console.log('中位：quote ' + med(quotes.map((r) => r.total)).toFixed(0) + 'ms · generate ' + med(gens.map((r) => r.total)).toFixed(0) + 'ms · write ' + med(writes).toFixed(0) + 'ms')
console.log('插件当前每张固定成本 = quote + generate + write = ' + (med(quotes.map((r) => r.total)) + med(gens.map((r) => r.total)) + med(writes)).toFixed(0) + 'ms')
