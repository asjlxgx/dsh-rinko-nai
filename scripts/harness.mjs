// 假宿主 harness：不需要启动 DSH 就能验证插件的工具与 HTTP 路由。
//
// 关键：在 import 插件之前把 DSH_HOME 指到一个临时目录，
// 插件在模块顶层读这个变量，所以测试全程读写的是临时配置，**碰不到你真实的 config.json**。
//
// 用法：node scripts/harness.mjs
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const TEST_HOME = mkdtempSync(join(tmpdir(), 'rinko-nai-harness-'))
process.env.DSH_HOME = TEST_HOME
process.env.RINKO_NAI_HARNESS = '1'

const PLUGIN = new URL('../lib/index.js', import.meta.url).href

const tools = new Map()
let captured = null
const webServer = { register(def) { captured = def } }

const ctx = {
  logger: { info: () => {} },
  inject(deps, fn) { try { fn(ctx) } catch { /* 缺服务就跳过 */ } },
  tools: { register(tool) { if (tool && tool.name) tools.set(tool.name, tool) } },
  effect(fn) { try { fn() } catch { /* ignore */ } },
  get(name) { return name === 'connection' ? null : undefined },
  webServer,
  systemPrompt: { context: () => () => {} },
  slots: { inject() {}, register() { return {} } },
}

const mod = await import(PLUGIN)
try { mod.apply(ctx) } catch (e) { console.log('apply 抛错：' + e.message) }

console.log('临时 DSH_HOME：' + TEST_HOME)
console.log('已注册工具：' + [...tools.keys()].join(', '))

let failed = 0
async function check(label, fn, expect) {
  let ok = false
  let detail = ''
  try {
    const value = await fn()
    detail = JSON.stringify(value && value.changed
      ? { changed: value.changed, activeSite: value.config && value.config.activeSite }
      : value).slice(0, 180)
    ok = expect(value)
  } catch (e) {
    detail = 'THREW: ' + e.message
  }
  if (!ok) failed += 1
  console.log((ok ? '  ✓ ' : '  ✘ ') + label + ' · ' + detail)
}

const tool = tools.get('rinko_nai_config')
if (!tool) {
  console.log('✘ rinko_nai_config 没注册上')
  rmSync(TEST_HOME, { recursive: true, force: true })
  process.exit(1)
}

console.log('\n--- rinko_nai_config ---')
await check('不传参数 = 只读', () => tool.execute({}),
  (v) => v.ok === true && Array.isArray(v.changed) && v.changed.length === 0)

await check('设 Key（换站点前先写）', () => tool.execute({ apiKey: 'ynai-harness-dummy-key-000' }),
  (v) => v.ok === true && v.changed.includes('apiKey'))

await check('render 里 Key 只回掩码，不回显完整值', async () => {
  const value = await tool.execute({})
  const text = tool.output.render({}, value).map((p) => p.text).join('\n')
  return { ok: !/ynai-harness-dummy-key-000/.test(text), text: text.split('\n')[2] }
}, (v) => v.ok === true)

await check('改默认参数', () => tool.execute({ sampler: 'k_dpmpp_2m', steps: 28, width: 1216, height: 832 }),
  (v) => v.ok === true && ['sampler', 'steps', 'width', 'height'].every((k) => v.changed.includes(k)))

await check('切站点 activeSite=ynai', () => tool.execute({ activeSite: 'ynai' }),
  (v) => v.ok === true && v.config.activeSite === 'ynai')

await check('图生图开关 img2img=true', () => tool.execute({ img2img: true }),
  (v) => v.ok === true && v.changed.includes('img2img'))

await check('proxy 显式传空串 = 回到直连（不能被静默忽略）', () => tool.execute({ proxy: '' }),
  (v) => v.ok === true && v.changed.includes('proxy'))

await check('非法 activeSite 不会把配置搞坏', () => tool.execute({ activeSite: 'nope' }),
  (v) => v.ok === true && ['nai', 'ynai', 'custom'].includes(v.config.activeSite))

console.log('\n--- HTTP 路由 ---')
function call(method, url, body) {
  return new Promise((resolve) => {
    if (!captured) { resolve({ status: 0, text: 'NO ROUTE' }); return }
    const req = new EventEmitter()
    req.method = method
    req.url = url
    req.headers = { host: '127.0.0.1:0', 'x-rinko-client': '1' }
    const res = {
      statusCode: 200,
      setHeader() {},
      end(payload) { resolve({ status: this.statusCode, text: typeof payload === 'string' ? payload : String(payload || '') }) },
    }
    const pending = captured.handler(req, res)
    if (body !== undefined) {
      const buf = Buffer.from(JSON.stringify(body), 'utf8')
      for (let off = 0; off < buf.length; off += 65536) req.emit('data', buf.subarray(off, off + 65536))
    }
    req.emit('end')
    Promise.resolve(pending).catch((e) => resolve({ status: 0, text: 'THREW: ' + e.message }))
  })
}

const state = await call('GET', '/api/rinko-nai/state')
let stateOk = false
try {
  const d = JSON.parse(state.text)
  stateOk = state.status === 200 && d.ok === true
  console.log((stateOk ? '  ✓ ' : '  ✘ ') + 'GET /state → HTTP ' + state.status + ' · ' + JSON.stringify({ activeSite: d.config && d.config.activeSite }))
} catch {
  console.log('  ✘ GET /state → HTTP ' + state.status + ' · ' + state.text.slice(0, 120))
}
if (!stateOk) failed += 1

// 写操作必须带同源头
const noHeader = await new Promise((resolve) => {
  const req = new EventEmitter()
  req.method = 'POST'
  req.url = '/api/rinko-nai/config'
  req.headers = { host: '127.0.0.1:0' }
  const res = { statusCode: 200, setHeader() {}, end(p) { resolve({ status: this.statusCode, text: String(p || '') }) } }
  captured.handler(req, res)
  req.emit('end')
})
const csrfOk = noHeader.status === 403
if (!csrfOk) failed += 1
console.log((csrfOk ? '  ✓ ' : '  ✘ ') + 'POST /config 缺 x-rinko-client → HTTP ' + noHeader.status)

rmSync(TEST_HOME, { recursive: true, force: true })
console.log('\n临时目录已清理')
if (failed > 0) { console.log('✘ ' + failed + ' 条不符合预期'); process.exit(1) }
console.log('ok: 全部用例通过')
