/**
 * 连接层探测：
 *   A) 默认 fetch（undici）冷连接 —— 是否卡在 IPv6 上
 *   B) dns.setDefaultResultOrder('ipv4first') 之后
 *   C) https.Agent({ keepAlive, family: 4 }) —— 显式复用 + 强制 IPv4
 */
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import dns from 'node:dns'
import https from 'node:https'

const DSH_HOME = process.env.DSH_HOME || join(homedir(), '.dsh')
const CFG = JSON.parse(readFileSync(join(DSH_HOME, 'rinko-nai', 'config.json'), 'utf8'))
const SITE = CFG.sites[CFG.activeSite] || CFG.sites.nai
const BASE = String(SITE.baseUrl || '').replace(/\/+$/, '')
const URL0 = BASE + '/v1/models'
const host = new URL(BASE).hostname

console.log('host =', host, ' · dns order =', dns.getDefaultResultOrder?.() ?? 'n/a')
try {
  const a = await dns.promises.lookup(host, { all: true })
  console.log('DNS:', a.map((x) => x.address + '/' + x.family).join('  '))
} catch (e) { console.log('DNS 解析失败 ' + e.message) }

async function viaFetch(label) {
  const t0 = performance.now()
  try {
    const r = await fetch(URL0)
    const t = await r.text()
    console.log(`${label.padEnd(34)} ${r.status} ${(performance.now() - t0).toFixed(0).padStart(6)}ms ${t.length}B`)
  } catch (e) {
    console.log(`${label.padEnd(34)} ERR ${(performance.now() - t0).toFixed(0)}ms ${e.cause?.code || e.message}`)
  }
}

function viaHttps(label, agent, opts = {}) {
  return new Promise((resolve) => {
    const t0 = performance.now()
    const u = new URL(URL0)
    const req = https.request({ hostname: u.hostname, path: u.pathname, agent, headers: { 'Accept-Encoding': 'gzip, br' }, ...opts }, (res) => {
      let n = 0
      res.on('data', (c) => { n += c.length })
      res.on('end', () => {
        console.log(`${label.padEnd(34)} ${res.statusCode} ${(performance.now() - t0).toFixed(0).padStart(6)}ms ${n}B`)
        resolve()
      })
    })
    req.setTimeout(15000, () => { req.destroy(new Error('timeout')) })
    req.on('error', (e) => {
      console.log(`${label.padEnd(34)} ERR ${(performance.now() - t0).toFixed(0)}ms ${e.code || e.message}`)
      resolve()
    })
    req.end()
  })
}

console.log('\n--- A: 默认 fetch（undici） ---')
await viaFetch('fetch cold #1')
await viaFetch('fetch cold #2')
await viaFetch('fetch warm #3')
await new Promise((r) => setTimeout(r, 8000))
await viaFetch('fetch after 8s idle')

console.log('\n--- B: ipv4first + fetch ---')
dns.setDefaultResultOrder('ipv4first')
await viaFetch('fetch ipv4first cold #1')
await viaFetch('fetch ipv4first #2')
await new Promise((r) => setTimeout(r, 8000))
await viaFetch('fetch ipv4first after 8s')

console.log('\n--- C: https.Agent keepAlive + family 4 ---')
const agent = new https.Agent({ keepAlive: true, keepAliveMsecs: 60000, maxSockets: 8, family: 4 })
await viaHttps('agent cold #1', agent)
await viaHttps('agent warm #2', agent)
await viaHttps('agent warm #3', agent)
await new Promise((r) => setTimeout(r, 8000))
await viaHttps('agent after 8s idle', agent)
agent.destroy()
