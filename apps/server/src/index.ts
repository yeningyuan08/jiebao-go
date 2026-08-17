import 'dotenv/config'
import http from 'node:http'
import path from 'node:path'
import sirv from 'sirv'
import { WebSocket, WebSocketServer } from 'ws'
import { resolveProjectRoot } from './engine/config.js'
import { GameManager } from './game/game-manager.js'
import { SETTINGS_BODY_LIMIT, getDeepseekApiKey, maskApiKey, parseSettingsBody, readSettings, writeSettings } from './settings.js'

const HOST = '127.0.0.1'
const PORT = 3001
const HEARTBEAT_MS = 30_000

const root = resolveProjectRoot()
const manager = new GameManager(root)

// ---------- REST ----------

const server = http.createServer((req, res) => {
  const url = new URL(req.url ?? '/', `http://${HOST}`)
  const sendJson = (status: number, body: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify(body))
  }

  if (req.method === 'GET' && url.pathname === '/api/health') {
    sendJson(200, manager.health())
    return
  }
  if (req.method === 'GET' && url.pathname === '/api/settings') {
    sendJson(200, { deepseekApiKeyMasked: maskApiKey(getDeepseekApiKey(readSettings(root))) })
    return
  }
  if (req.method === 'POST' && url.pathname === '/api/settings') {
    // M4 Minor 5 修正：边收边计字节数，超限即丢弃（白名单/校验交给 parseSettingsBody）
    const chunks: Buffer[] = []
    let size = 0
    let tooLarge = false
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (tooLarge) return
      if (size > SETTINGS_BODY_LIMIT) {
        tooLarge = true
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (tooLarge) {
        sendJson(413, { error: '请求体过大' })
        return
      }
      // Buffer 合并后整体解码，避免多字节 UTF-8 字符跨 chunk 被切断
      const parsed = parseSettingsBody(Buffer.concat(chunks).toString('utf8'))
      if ('error' in parsed) {
        sendJson(parsed.status, { error: parsed.error })
        return
      }
      const updated = writeSettings(root, parsed.value)
      sendJson(200, { deepseekApiKeyMasked: maskApiKey(getDeepseekApiKey(updated)) })
    })
    return
  }
  if (process.env.NODE_ENV === 'production') {
    sirv(path.join(root, 'apps/web/dist'))(req, res)
    return
  }
  res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
  res.end('Not Found')
})

// ---------- WS ----------

// M-5：单条 WS 消息上限 64KB（畸形/恶意大帧直接拒绝，不占内存解析）
const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 })

server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url ?? '/', `http://${HOST}`)
  if (url.pathname !== '/ws') {
    socket.destroy()
    return
  }
  wss.handleUpgrade(req, socket, head, (ws) => {
    wss.emit('connection', ws, req)
  })
})

type AliveSocket = WebSocket & { isAlive?: boolean }

wss.on('connection', (ws) => {
  const alive = ws as AliveSocket
  alive.isAlive = true
  ws.on('pong', () => {
    alive.isAlive = true
  })
  manager.register(ws)
  // 重连/刷新恢复：活动局补发 game.state（+ 复盘结果 / 点目快照）
  for (const msg of manager.connectionReplay()) {
    ws.send(JSON.stringify(msg))
  }
  ws.on('message', (data) => manager.handleMessage(ws, data.toString()))
  ws.on('close', () => manager.unregister(ws))
  ws.on('error', () => {
    // 连接层错误不影响服务，close 会触发注销
  })
})

// 心跳：每 30s ping；连续 2 次未回 pong → terminate（浏览器自动回 pong）
const heartbeat = setInterval(() => {
  for (const ws of wss.clients) {
    const alive = ws as AliveSocket
    if (alive.isAlive === false) {
      ws.terminate()
      continue
    }
    alive.isAlive = false
    ws.ping()
  }
}, HEARTBEAT_MS)
wss.on('close', () => clearInterval(heartbeat))

// ---------- 启动 / 退出 ----------

server.listen(PORT, HOST, () => {
  console.error(`洁宝服务已启动: http://${HOST}:${PORT}`)
})

const shutdown = () => {
  console.error('正在关闭…')
  wss.close()
  void manager.close()
  server.close(() => process.exit(0))
  setTimeout(() => process.exit(0), 3000).unref()
}
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
