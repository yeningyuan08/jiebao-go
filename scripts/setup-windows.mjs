#!/usr/bin/env node
// 洁宝 Windows 一键安装：Node 检查 → KataGo 引擎（官方 release 资产）→ 模型权重 → npm 依赖
// 运行：node scripts/setup-windows.mjs（或双击 setup-windows.bat）
import { spawnSync } from 'node:child_process'
import { createWriteStream, existsSync, mkdirSync, copyFileSync } from 'node:fs'
import { readdir, rm, stat } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const ENGINE_DIR = path.join(ROOT, 'engine')
const EXE_PATH = path.join(ENGINE_DIR, 'katago.exe')
// v1.16.0 是最后一个提供 OpenCL Windows 构建的官方版本（v1.17 起 Windows 仅有 TensorRT/CUDA 构建）；
// OpenCL 兼容 NVIDIA/AMD/Intel 全部主流显卡，无需特定驱动版本
const KATAGO_RELEASE = 'v1.16.0'
const UA = { 'user-agent': 'jiebao-setup-windows/1.0' }

const fail = (msg) => {
  console.error(`❌ ${msg}`)
  process.exit(1)
}

function hasKatago() {
  if (process.env.KATAGO_BIN && existsSync(process.env.KATAGO_BIN)) return true
  if (existsSync(EXE_PATH)) return true
  return !spawnSync('katago.exe', ['version'], { stdio: 'ignore' }).error
}

function fmtBytes(n) {
  return n >= 1 << 30 ? `${(n / (1 << 30)).toFixed(2)}GB` : `${(n / (1 << 20)).toFixed(1)}MB`
}

async function download(url, dest) {
  const res = await fetch(url, { headers: UA })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const total = Number(res.headers.get('content-length') ?? 0)
  let received = 0
  let lastPrinted = 0
  const ws = createWriteStream(dest)
  for await (const chunk of res.body) {
    received += chunk.length
    ws.write(chunk)
    if (total > 0 && received - lastPrinted >= 4 << 20) {
      process.stdout.write(`\r下载中… ${fmtBytes(received)} / ${fmtBytes(total)}`)
      lastPrinted = received
    }
  }
  ws.end()
  await new Promise((r) => ws.once('close', r))
  if (received > 0) process.stdout.write('\n')
}

/** 从 KataGo 官方 release 找到标准 OpenCL Windows 构建（排除 +bs50 变体） */
async function findOpenclAsset() {
  const res = await fetch(
    `https://api.github.com/repos/lightvector/KataGo/releases/tags/${KATAGO_RELEASE}`,
    { headers: UA, signal: AbortSignal.timeout(30_000) },
  )
  if (!res.ok) throw new Error(`GitHub API 请求失败（HTTP ${res.status}）`)
  const release = await res.json()
  const asset = release.assets?.find(
    (a) => /opencl-windows-x64\.zip$/i.test(a.name) && !a.name.includes('bs'),
  )
  if (!asset) throw new Error(`${KATAGO_RELEASE} 未找到 OpenCL Windows 构建资产`)
  return asset
}

/** 递归找 katago.exe，并把同目录 DLL 一并拷到 engine/（Windows 按 exe 所在目录查找 DLL） */
async function installEngine(zipPath) {
  const extractDir = path.join(ENGINE_DIR, '.extract')
  mkdirSync(extractDir, { recursive: true })
  console.log('解压中…')
  const r = spawnSync(
    'powershell',
    [
      '-NoProfile',
      '-Command',
      `Expand-Archive -LiteralPath '${zipPath}' -DestinationPath '${extractDir}' -Force`,
    ],
    { stdio: 'inherit' },
  )
  if (r.status !== 0) fail('解压失败（需要 Windows 自带 PowerShell，无需管理员权限）')

  let exeDir = null
  const walk = async (dir) => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) await walk(full)
      else if (entry.name.toLowerCase() === 'katago.exe') exeDir = dir
    }
  }
  await walk(extractDir)
  if (!exeDir) fail('解压结果中未找到 katago.exe')

  mkdirSync(ENGINE_DIR, { recursive: true })
  for (const entry of await readdir(exeDir)) {
    const src = path.join(exeDir, entry)
    if ((await stat(src)).isFile()) copyFileSync(src, path.join(ENGINE_DIR, entry))
  }
  await rm(extractDir, { recursive: true, force: true })
  await rm(zipPath, { force: true })
}

async function main() {
  if (process.argv.includes('--selfcheck')) {
    // CI 用：验证脚本能在当前平台加载并输出环境信息，不做真实安装
    console.log(`selfcheck ok: platform=${process.platform} node=v${process.versions.node}`)
    return
  }
  if (process.platform !== 'win32') fail('本脚本仅用于 Windows；macOS 请用 brew install katago')

  const major = Number(process.versions.node.split('.')[0])
  if (major < 20) fail(`需要 Node.js ≥ 20（当前 v${process.versions.node}）：https://nodejs.org 下载 LTS 版`)
  console.log(`✅ Node.js v${process.versions.node}`)

  if (!hasKatago()) {
    console.log(`== 下载 KataGo ${KATAGO_RELEASE} OpenCL Windows 构建（官方 GitHub release）==`)
    const asset = await findOpenclAsset()
    console.log(`资产: ${asset.name}（${fmtBytes(asset.size)}）`)
    const zipPath = path.join(ENGINE_DIR, 'katago.zip')
    mkdirSync(ENGINE_DIR, { recursive: true })
    await download(asset.browser_download_url, zipPath)
    await installEngine(zipPath)
  }
  const probe = spawnSync(EXE_PATH, ['version'], { encoding: 'utf8' })
  if (probe.error) fail(`katago.exe 校验失败: ${probe.error.message}`)
  const text = `${probe.stdout ?? ''}\n${probe.stderr ?? ''}`
  const version = /KataGo v([\d.]+)/.exec(text)?.[1] ?? 'unknown'
  console.log(`✅ KataGo v${version} → engine/katago.exe`)

  console.log('== 下载模型权重（官方源，首次约 90-100MB）==')
  const model = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'download-model.mjs'), 'b20c256x2'], {
    cwd: ROOT,
    stdio: 'inherit',
  })
  if (model.status !== 0) fail('模型下载失败，可重试本脚本')

  if (!existsSync(path.join(ROOT, 'node_modules'))) {
    console.log('== 安装 npm 依赖（首次需几分钟）==')
    const r = spawnSync('npm.cmd', ['install'], { cwd: ROOT, stdio: 'inherit' })
    if (r.status !== 0) fail('npm install 失败')
  }

  console.log('')
  console.log('✅ 安装完成！启动洁宝：')
  console.log('   setup-windows.bat 同级目录双击 start-app.bat')
  console.log('   或命令行：node scripts/start-app.mjs')
  console.log('')
  console.log('提示：OpenCL 构建需要显卡驱动（NVIDIA/AMD/Intel 均可）；无独立显卡时会退回 CPU 计算（较慢）')
}

main().catch((err) => {
  console.error(`❌ ${err.message}`)
  process.exit(1)
})
