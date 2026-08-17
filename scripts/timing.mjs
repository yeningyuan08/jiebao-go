// 空盘查询计时 + analysis JSON 协议验证（M0 验收）
// 用法: node scripts/timing.mjs [modelPath] [configPath]
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { performance } from 'node:perf_hooks'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const model = process.argv[2] ?? `${root}/data/models/kata1-b20c256x2-s5303129600-d1228401921.bin.gz`
const config = process.argv[3] ?? `${root}/data/analysis.cfg`

const engine = spawn('katago', ['analysis', '-model', model, '-config', config], {
  stdio: ['pipe', 'pipe', 'inherit'],
})

const pending = new Map()
let querySeq = 0
const rl = createInterface({ input: engine.stdout })

rl.on('line', (line) => {
  if (!line.startsWith('{')) return
  let msg
  try { msg = JSON.parse(line) } catch { return }
  if (msg.id && pending.has(msg.id)) {
    const p = pending.get(msg.id)
    pending.delete(msg.id)
    p.resolve({ msg, ms: performance.now() - p.sentAt })
  }
})

function query(payload) {
  const id = `t${++querySeq}`
  const sentAt = performance.now()
  const promise = new Promise((resolve) => pending.set(id, { resolve, sentAt }))
  engine.stdin.write(JSON.stringify({ id, ...payload }) + '\n')
  return promise
}

await new Promise((res) => setTimeout(res, 2500)) // 等引擎启动+模型加载

const base = { moves: [], rules: 'chinese', komi: 7.5, boardXSize: 19, boardYSize: 19 }

console.log('== 顺序 50-visit 空盘查询 ×10 ==')
const times = []
for (let i = 0; i < 10; i++) {
  const { msg, ms } = await query({ ...base, analyzeTurns: [0], maxVisits: 50 })
  if (!msg.moveInfos || !msg.moveInfos[0]) {
    console.error('协议错误: 响应缺少 moveInfos', JSON.stringify(msg).slice(0, 200))
    process.exit(1)
  }
  times.push(ms)
}
times.sort((a, b) => a - b)
const avg = times.reduce((s, t) => s + t, 0) / times.length
console.log(`平均 ${avg.toFixed(0)}ms  最小 ${times[0].toFixed(0)}ms  最大 ${times.at(-1).toFixed(0)}ms`)
console.log(`门槛判定: ${avg < 100 ? 'PASS (<100ms)' : 'FAIL (≥100ms)'}`)

console.log('== 并发 4 × 250-visit（复盘吞吐参考） ==')
const t0 = performance.now()
const results = await Promise.all(
  [0, 1, 2, 3].map((k) => query({ ...base, analyzeTurns: [k], maxVisits: 250 }))
)
const wall = performance.now() - t0
console.log(`4 个 250-visit 查询并发完成: ${wall.toFixed(0)}ms (每查询平均 ${(wall / 4).toFixed(0)}ms)`)
console.log(`估算: 250 手 × 250 visits 全盘复盘 ≈ ${((250 * 250) / (4 * 250) * (wall / 1000)).toFixed(0)}s`)

engine.stdin.end()
process.exit(0)
