#!/usr/bin/env node
// 洁宝一键启动（跨平台）：依赖检查 → 生产构建 → 本地服务 → 打开浏览器（可安装为 PWA 应用）
// macOS: ./scripts/start-app.sh（薄包装）；Windows: start-app.bat
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const IS_WIN = process.platform === 'win32'
const NPM = IS_WIN ? 'npm.cmd' : 'npm'
const URL = 'http://127.0.0.1:3001'

const fail = (msg) => {
  console.error(`❌ ${msg}`)
  process.exit(1)
}

/** 与 apps/server resolveKatagoBinary 同一优先级：KATAGO_BIN → engine/ 本地 → PATH */
function hasKatago() {
  const exe = IS_WIN ? 'katago.exe' : 'katago'
  if (process.env.KATAGO_BIN && existsSync(process.env.KATAGO_BIN)) return true
  if (existsSync(path.join(ROOT, 'engine', exe))) return true
  return !spawnSync(exe, ['version'], { stdio: 'ignore' }).error
}

function hasModel() {
  const dir = path.join(ROOT, 'data', 'models')
  return existsSync(dir) && readdirSync(dir).some((f) => f.endsWith('.bin.gz'))
}

function openBrowser(url) {
  const cmd = IS_WIN ? 'cmd' : process.platform === 'darwin' ? 'open' : 'xdg-open'
  const args = IS_WIN ? ['/c', 'start', '', url] : [url]
  spawn(cmd, args, { stdio: 'ignore', detached: true }).unref()
}

/** Windows 下 npm 是 .cmd，需 shell 包装；结束进程时用 taskkill /T 杀整棵树 */
function startServer() {
  return spawn(NPM, ['run', 'start', '-w', '@jiebao/server'], {
    cwd: ROOT,
    stdio: 'inherit',
    shell: IS_WIN,
  })
}

function killServer(proc) {
  if (!proc || proc.exitCode !== null) return
  if (IS_WIN) {
    spawnSync('taskkill', ['/pid', String(proc.pid), '/T', '/F'], { stdio: 'ignore' })
  } else {
    proc.kill('SIGTERM')
  }
}

async function waitHealthy(seconds) {
  for (let i = 0; i < seconds; i++) {
    try {
      const res = await fetch(`${URL}/api/health`, { signal: AbortSignal.timeout(2000) })
      if (res.ok) return true
    } catch {
      // 服务未就绪，继续轮询
    }
    await new Promise((r) => setTimeout(r, 1000))
  }
  return false
}

async function main() {
  const major = Number(process.versions.node.split('.')[0])
  if (major < 20) fail(`需要 Node.js ≥ 20（当前 v${process.versions.node}）`)

  if (process.argv.includes('--selfcheck')) {
    // CI 用：只验证脚本能在当前平台正常加载并输出环境信息，不做真实启动
    console.log(`selfcheck ok: platform=${process.platform} node=v${process.versions.node} npm=${NPM}`)
    return
  }

  if (!hasKatago()) {
    fail(
      IS_WIN
        ? '未找到 katago.exe：请先运行 node scripts/setup-windows.mjs（自动下载引擎与模型）'
        : '未找到 katago：请先运行 brew install katago',
    )
  }
  if (!hasModel()) fail('缺少模型权重：请先运行 node scripts/download-model.mjs')
  if (!existsSync(path.join(ROOT, 'node_modules'))) {
    console.log('安装依赖…')
    const r = spawnSync(NPM, ['install'], { cwd: ROOT, stdio: 'inherit', shell: IS_WIN })
    if (r.status !== 0) fail('npm install 失败')
  }

  console.log('构建中…')
  const build = spawnSync(NPM, ['run', 'build'], { cwd: ROOT, stdio: 'inherit', shell: IS_WIN })
  if (build.status !== 0) fail('构建失败')

  const server = startServer()
  const shutdown = () => {
    killServer(server)
    process.exit(0)
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)

  if (!(await waitHealthy(60))) {
    killServer(server)
    fail('服务启动超时，请检查上方日志')
  }

  openBrowser(URL)
  console.log(`✅ 洁宝已启动：${URL}`)
  console.log('   想安装成独立应用：')
  if (IS_WIN) {
    console.log('   Chrome/Edge：地址栏右侧「安装」按钮（Windows 会出现在开始菜单）')
  } else {
    console.log('   浏览器地址栏右侧「安装」按钮（Chrome/Edge/Safari 均支持）')
  }
  console.log('   停止服务：Ctrl+C')

  server.on('exit', (code) => {
    if (code !== 0 && code !== null) process.exit(code)
  })
}

main().catch((err) => {
  console.error(`❌ ${err.message}`)
  process.exit(1)
})
