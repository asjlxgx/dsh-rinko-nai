// 冒烟测试：假 ctx 跑 apply()，不联网、不需要 Key。
// 覆盖两种 profile：
//   A. 完整（有 webServer + systemPrompt）→ 工具/路由/系统提示都挂上
//   B. headless/tui（只有 tools）→ 不能崩，工具照常挂上，路由/提示跳过
// 用法：node scripts/smoke.mjs   （或 npm run smoke）
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'rinko-smoke-'))
const mod = await import('../lib/index.js')

function makeCtx(services) {
  const tools = []
  const registry = {}
  const routes = []
  let spName = null
  const ctx = {
    tools: { register(t) { tools.push(t.name); registry[t.name] = t; return () => {} } },
    logger: { info() {}, warn() {} },
    effect(fn) { fn(); return () => {} },
  }
  if (services.webServer) ctx.webServer = { register(r) { routes.push(r.kind + ' ' + r.path); return () => {} } }
  if (services.systemPrompt) ctx.systemPrompt = { context(o) { spName = o && o.name; return () => {} } }
  // 模拟 Cordis 的可选作用域注入：依赖都在才跑回调，否则跳过（不抛错）
  ctx.inject = (deps, cb) => {
    if (deps.every((d) => ctx[d])) cb(ctx)
  }
  return { ctx, tools, registry, routes, getSp: () => spName }
}

let ok = true
function check(label, pass) { console.log((pass ? '✓ ' : '✗ ') + label); if (!pass) ok = false }

// A. 完整 profile
const A = makeCtx({ webServer: true, systemPrompt: true })
mod.apply(A.ctx)
check('A 工具 rinko_nai_image', A.tools.includes('rinko_nai_image'))
check('A 工具 rinko_nai_studio（v1.2.5 角色卡）', A.tools.includes('rinko_nai_studio'))
check('A 工具 rinko_nai_status', A.tools.includes('rinko_nai_status'))
check('A 工具 rinko_nai_parallel', A.tools.includes('rinko_nai_parallel'))
check('A 工具 rinko_nai_img2img', A.tools.includes('rinko_nai_img2img'))
check('A 工具 rinko_nai_batch', A.tools.includes('rinko_nai_batch'))
check('A 同源路由 /api/rinko-nai', A.routes.some((r) => r.includes('/api/rinko-nai')))
check('A 系统提示 inline-display', A.getSp() === 'rinko-nai:inline-display')

// B. headless/tui：只有 tools
const B = makeCtx({})
let threw = null
try { mod.apply(B.ctx) } catch (e) { threw = e }
check('B headless 不抛错', !threw)
check('B 工具仍挂上', B.tools.includes('rinko_nai_image') && B.tools.includes('rinko_nai_studio') && B.tools.includes('rinko_nai_status'))
check('B 无路由（跳过）', B.routes.length === 0)
check('B 无系统提示（跳过）', B.getSp() === null)

// inject 只声明必需项：webServer/systemPrompt 不应出现在必需 inject 里
check('inject 只含 tools（webServer 可选）', Array.isArray(mod.inject) && mod.inject.includes('tools') && !mod.inject.includes('webServer'))

// C. v1.2.6 提速改动：render 里带耗时拆解（纯本地，不联网）
const imgTool = A.registry.rinko_nai_image
const fakeResult = {
  ok: true,
  paths: ['C:/tmp/x/rinko-1.png'],
  count: 1,
  prompt: 'scene, girl',
  cost_gems: 0,
  model: 'nai-diffusion-4-5-full',
  seed: 12345,
  job_id: 'job-1',
  timings: { quote_ms: 0, quote_cached: true, render_ms: 8700, write_ms: 3, total_ms: 8703 },
}
let rendered = ''
try { rendered = imgTool.output.render({}, fakeResult).map((b) => b.text).join('\n') } catch (e) { rendered = 'render 抛错：' + e.message }
check('C render 带 ⏱ 耗时行', rendered.includes('⏱'))
check('C 缓存命中显示 0ms', rendered.includes('询价缓存命中'))
check('C 站点耗时渲染成 8.7s', rendered.includes('8.7s'))
check('C 仍带 present 交付提示', rendered.includes('present'))
const noTiming = imgTool.output.render({}, { ok: true, paths: ['a.png'], count: 1, timings: null }).map((b) => b.text).join('\n')
check('C 无 timings 时不输出 ⏱ 行', !noTiming.includes('⏱'))
const studioTimed = A.registry.rinko_nai_studio.output.render({}, Object.assign({}, fakeResult, { timings: { quote_ms: 1600, quote_cached: false, render_ms: 9100, write_ms: 4, total_ms: 10704 } })).map((b) => b.text).join('\n')
check('C studio 也带 ⏱ 行', studioTimed.includes('⏱') && studioTimed.includes('1.6s'))
check('C package 版本 ≥ 1.2.6', (() => { try { return Number(JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version.split('.').join('')) >= 126 } catch { return false } })())

console.log(ok ? 'smoke ok' : 'smoke FAILED')
if (!ok) process.exit(1)
