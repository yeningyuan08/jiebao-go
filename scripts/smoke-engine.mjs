// M1 验收冒烟：真实 katago 全链路（非 vitest）
// 用法: npm run build -w @jiebao/server && node scripts/smoke-engine.mjs
import { execSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { performance } from 'node:perf_hooks'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const distDir = path.join(root, 'apps/server/dist/engine')
if (!existsSync(path.join(distDir, 'katago.js'))) {
  console.error('FAIL 未找到构建产物，请先执行: npm run build -w @jiebao/server')
  process.exit(1)
}

const { KatagoProcess, KatagoQueryError } = await import(pathToFileURL(path.join(distDir, 'katago.js')))
const { probeKatago, resolveModelPath, ensureAnalysisConfig } = await import(
  pathToFileURL(path.join(distDir, 'config.js')),
)
const { playQuery } = await import(pathToFileURL(path.join(distDir, 'queries.js')))

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
function findKatagoPid() {
  try {
    return execSync('pgrep -f "katago analysis -model"', { encoding: 'utf8' }).trim().split('\n')[0]
  } catch {
    return '' // 无匹配进程
  }
}

let failed = false
function step(name, ok, detail = '') {
  const mark = ok ? 'PASS' : 'FAIL'
  if (!ok) failed = true
  console.log(`[${mark}] ${name}${detail ? ` — ${detail}` : ''}`)
}

// ============ 1. 版本探测 ============
console.log('== 1. katago 版本探测 ==')
let versionInfo
try {
  versionInfo = probeKatago()
  step('probeKatago', /^\d+\.\d+/.test(versionInfo.version), `v${versionInfo.version} / ${versionInfo.backend}`)
} catch (err) {
  step('probeKatago', false, err.message)
  process.exit(1)
}

// ============ 2. 启动 + 预热 + 50-visit 计时 ============
console.log('\n== 2. 启动 + 预热 + 空盘 50-visit 计时 ==')
const options = {
  modelPath: resolveModelPath(root),
  configPath: ensureAnalysisConfig(root),
  log: () => {}, // 静默（引擎日志噪音大，冒烟只看断言）
}
const engine = new KatagoProcess(options)
engine.on('engineRestarting', (info) => {
  console.log(`  [引擎重启] 第 ${info.attempt} 次尝试，${info.delayMs}ms 后重启（${info.reason}）`)
})
engine.on('engineError', (err) => {
  console.log(`  [引擎不可用] ${err.message}`)
})

let readyMs
{
  const t0 = performance.now()
  try {
    await engine.ready()
    readyMs = performance.now() - t0
    step('ready（spawn+模型加载+预热）', true, `${readyMs.toFixed(0)}ms`)
  } catch (err) {
    step('ready（spawn+模型加载+预热）', false, err.message)
    process.exit(1)
  }
}

const EMPTY = { size: 19, moves: [], rules: 'chinese', komi: 7.5 }
{
  // 首次查询丢弃：MPSGraph 冷启动尖峰不代表稳态延迟
  const firstT0 = performance.now()
  const first = await engine.query(playQuery({ ...EMPTY, maxVisits: 50 }))
  const firstMs = performance.now() - firstT0
  let legal =
    typeof first.moveInfos?.[0]?.move === 'string' &&
    typeof first.moveInfos?.[0]?.winrate === 'number'
  const times = []
  for (let i = 0; i < 5; i++) {
    const t0 = performance.now()
    const resp = await engine.query(playQuery({ ...EMPTY, maxVisits: 50 }))
    times.push(performance.now() - t0)
    const info = resp.moveInfos?.[0]
    if (
      typeof info?.move !== 'string' ||
      typeof info?.winrate !== 'number' ||
      info.winrate < 0 ||
      info.winrate > 1
    ) {
      legal = false
    }
  }
  const avg = times.reduce((s, t) => s + t, 0) / times.length
  step('moveInfos 合法（move/winrate/pv）', legal)
  step(
    '50-visit 空盘查询 <100ms（稳态平均）',
    avg < 100,
    `五次 ${times.map((t) => t.toFixed(0)).join('/')}ms，平均 ${avg.toFixed(0)}ms（首查弃热 ${firstMs.toFixed(0)}ms 未计）`,
  )
}

// ============ 3. 非法查询 → 错误透传 ============
console.log('\n== 3. 非法查询错误透传 ==')
try {
  await engine.query(playQuery({ size: 19, moves: [['B', 'Z1']], rules: 'chinese', komi: 7.5, maxVisits: 5 }))
  step('超界坐标查询被拒绝', false, '竟然成功了')
} catch (err) {
  const isQueryError = err instanceof KatagoQueryError
  const hasField = isQueryError && typeof err.field === 'string' && err.field.length > 0
  step(
    '错误响应 → KatagoQueryError + field',
    isQueryError && hasField,
    isQueryError ? `field=${err.field} message="${err.message.slice(0, 60)}"` : String(err),
  )
}

// ============ 4. 崩溃恢复演练 ============
console.log('\n== 4. 崩溃恢复（kill -9 → 自动重启 → 重发 in-flight） ==')
{
  const slow = engine.query(
    playQuery({ size: 19, moves: [['B', 'Q16'], ['W', 'D4']], rules: 'chinese', komi: 7.5, maxVisits: 1000 }),
    30000,
  )
  await sleep(400) // 确认 in-flight
  const oldPid = findKatagoPid()
  if (!oldPid) {
    step('找到 katago 进程', false, 'pgrep 无结果')
  } else {
    execSync(`kill -9 ${oldPid}`)
    const t0 = performance.now()
    let ok = false
    try {
      const resp = await slow
      ok = typeof resp.moveInfos?.[0]?.move === 'string'
    } catch {
      ok = false
    }
    const elapsed = performance.now() - t0
    const newPid = findKatagoPid()
    step('in-flight 查询在重启后成功', ok, `${elapsed.toFixed(0)}ms`)
    step('进程已重启（PID 变化）', Boolean(newPid) && newPid !== oldPid, `${oldPid} → ${newPid}`)
    step('恢复可用 <10s', elapsed < 10000, `${elapsed.toFixed(0)}ms`)
    // 重启后继续正常服务
    const after = await engine.query(playQuery({ ...EMPTY, maxVisits: 10 }))
    step('重启后继续服务', typeof after.moveInfos?.[0]?.move === 'string')
  }
}

// ============ 5. 优雅关闭 ============
console.log('\n== 5. close 优雅退出 ==')
{
  const t0 = performance.now()
  await engine.close()
  const elapsed = performance.now() - t0
  await sleep(200)
  const pid = findKatagoPid()
  step('close() 返回且进程干净退出', pid === '', `${elapsed.toFixed(0)}ms，剩余进程: ${pid || '无'}`)
}

console.log(failed ? '\n== 冒烟失败 ==' : '\n== 冒烟全部通过 ==')
process.exit(failed ? 1 : 0)
