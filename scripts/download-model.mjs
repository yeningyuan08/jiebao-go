#!/usr/bin/env node
// 从官方源下载 KataGo 权重（不使用任何第三方镜像）：
//   1. 权威清单: https://katagotraining.org/networks/（KataGo 官方训练站）
//   2. 下载 CDN: https://media.katagotraining.org/uploaded/networks/models/kata1/
//   3. 备选: KataGo GitHub 官方 release 资产（需手动给出文件名）
// 跨平台（macOS / Windows / Linux，Node ≥ 20）；download-model.sh 是它的薄包装。
import { createGunzip } from 'node:zlib'
import { createReadStream, createWriteStream, existsSync, mkdirSync, statSync } from 'node:fs'
import { rename } from 'node:fs/promises'
import { Writable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const REGISTRY = 'https://katagotraining.org/networks/'
const CDN = 'https://media.katagotraining.org/uploaded/networks/models/kata1/'
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const DEST_DIR = path.join(ROOT, 'data', 'models')
const UA = { 'user-agent': 'jiebao-download-model/1.0' }

const args = process.argv.slice(2)
const listOnly = args.includes('--list')
const MODEL = args.find((a) => !a.startsWith('--')) ?? 'b18c384nbt'

/** 从官方登记页找出指定网络的最新文件名 */
export async function findLatestNetwork(model = MODEL) {
  const res = await fetch(REGISTRY, { headers: UA, signal: AbortSignal.timeout(30_000) })
  if (!res.ok) throw new Error(`登记页请求失败（HTTP ${res.status}）`)
  const html = await res.text()
  // href 形如 https://media.katagotraining.org/uploaded/networks/models/kata1/kata1-b18c384nbt-s...-d....bin.gz
  const re = new RegExp(`kata1-${model}-s\\d+-d\\d+\\.bin\\.gz`, 'g')
  const names = [...new Set(html.match(re) ?? [])]
  if (names.length === 0) throw new Error(`官方登记页找不到 ${model} 网络`)
  // 按训练步数 s 取最新
  names.sort((a, b) => steps(b) - steps(a))
  return names[0]
}

function steps(name) {
  const m = /-s(\d+)-/.exec(name)
  return m ? Number(m[1]) : 0
}

/** gzip 完整性校验（等价 gunzip -t） */
export async function gunzipTest(file) {
  try {
    await pipeline(createReadStream(file), createGunzip(), new WritableDiscard())
    return true
  } catch {
    return false
  }
}

class WritableDiscard extends Writable {
  _write(_chunk, _enc, cb) {
    cb()
  }
}

function fmtBytes(n) {
  return n >= 1 << 30 ? `${(n / (1 << 30)).toFixed(2)}GB` : `${(n / (1 << 20)).toFixed(1)}MB`
}

async function download(url, dest) {
  const res = await fetch(url, { headers: UA })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const total = Number(res.headers.get('content-length') ?? 0)
  const tmp = `${dest}.part`
  let received = 0
  let lastPrinted = 0
  const ws = createWriteStream(tmp)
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
  await rename(tmp, dest)
}

async function main() {
  mkdirSync(DEST_DIR, { recursive: true })
  console.log(`== 从官方登记页查找最新 ${MODEL} 网络 ==`)
  const latest = await findLatestNetwork(MODEL)
  console.log(`官方最新: ${latest}`)
  if (listOnly) return

  const dest = path.join(DEST_DIR, latest)
  if (existsSync(dest) && (await gunzipTest(dest))) {
    console.log(`已存在且 gzip 校验通过，跳过下载: ${dest}`)
    return
  }

  const url = `${CDN}${latest}`
  console.log(`下载: ${url}`)
  for (let attempt = 1; ; attempt++) {
    try {
      await download(url, dest)
      break
    } catch (err) {
      if (attempt >= 3) throw new Error(`下载失败（第 ${attempt} 次）: ${err.message}`)
      console.error(`第 ${attempt} 次失败（${err.message}），5 秒后重试…`)
      await new Promise((r) => setTimeout(r, 5000))
    }
  }
  if (!(await gunzipTest(dest))) throw new Error(`gzip 校验失败: ${dest}`)
  console.log(`完成: ${dest}（${fmtBytes(statSync(dest).size)}）`)
}

main().catch((err) => {
  console.error(`错误：${err.message}`)
  process.exit(1)
})
