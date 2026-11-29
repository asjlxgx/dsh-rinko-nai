/**
 * 实测：走插件真实代码路径跑两次出图，打印每段的耗时与 render 输出。
 *
 * 与 v1.2.5 的差别就在这条路径上：
 *   · 询价（免费档守卫）第一次真询、第二次命中缓存 → 0ms
 *   · JSON 接口走 node:https 长连接 + IPv4 优先 → 不再白等 IPv6 连接超时
 *
 * 跑法：node scripts/bench-live.mjs
 * 注意：会真的在免费档出 2 张图（0 Gems），落在 $DSH_HOME/media/rinko-nai。
 */
import { apply } from '../lib/index.js'

const registry = {}
const ctx = {
  tools: { register(t) { registry[t.name] = t; return () => {} } },
  logger: { info() {}, warn() {} },
  effect(fn) { fn(); return () => {} },
  inject(deps, cb) { if (deps.every((d) => ctx[d])) cb(ctx) },
}
apply(ctx)

const tool = registry.rinko_nai_image
if (!tool) { console.error('工具没挂上'); process.exit(1) }

const args = {
  scene: '1girl, upper body, forest background, warm sunset light, looking at viewer',
  character_1: 'silver hair, long hair, red eyes, white dress',
  prompt: 'masterpiece, best quality',
  name: 'bench-live',
}

for (let i = 1; i <= 2; i++) {
  const t0 = performance.now()
  const v = await tool.execute(args)
  const wall = performance.now() - t0
  if (v.ok === false) { console.log(`第 ${i} 次失败：` + v.message); process.exit(1) }
  console.log(`\n第 ${i} 次 · 墙钟 ${(wall / 1000).toFixed(2)}s`)
  console.log(tool.output.render(args, v).map((b) => b.text).join('\n'))
  if (v.timings) {
    console.log('  raw timings: ' + JSON.stringify(v.timings))
    const t = v.timings
    console.log('  拆解：询价 ' + (t.quote_cached ? '0ms(缓存命中)' : t.quote_ms + 'ms') +
      ' · 站点出图 ' + t.render_ms + 'ms · 落盘 ' + t.write_ms + 'ms')
  }
}
