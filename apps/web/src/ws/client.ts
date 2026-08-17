import type { ClientMessage, ServerMessage } from '@jiebao/shared'

export type WsStatus = 'connecting' | 'open' | 'closed'

export interface WsCallbacks {
  onMessage: (msg: ServerMessage) => void
  onStatus: (status: WsStatus) => void
}

const INITIAL_DELAY_MS = 1000
const MAX_DELAY_MS = 30000

let socket: WebSocket | null = null
let callbacks: WsCallbacks = { onMessage: () => {}, onStatus: () => {} }
let retryDelay = INITIAL_DELAY_MS
let reconnectTimer: ReturnType<typeof setTimeout> | null = null
let started = false
let closed = false
const queue: ClientMessage[] = []

/** 开发经 vite /ws 代理到 3001；生产同源直连 */
function wsUrl(): string {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:'
  return `${proto}//${location.host}/ws`
}

/** 建立连接（幂等）；断线指数退避重连，在线事件立即重试 */
export function connect(cb: WsCallbacks): void {
  callbacks = cb
  if (started) return
  started = true
  window.addEventListener('online', () => {
    if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) {
      return
    }
    retryDelay = INITIAL_DELAY_MS
    open()
  })
  open()
}

function open(): void {
  if (closed) return
  if (reconnectTimer) {
    clearTimeout(reconnectTimer)
    reconnectTimer = null
  }
  callbacks.onStatus('connecting')
  const ws = new WebSocket(wsUrl())
  socket = ws
  ws.onopen = () => {
    retryDelay = INITIAL_DELAY_MS
    callbacks.onStatus('open')
    // 服务端会主动推 game.state 恢复镜像；补发积压消息
    while (queue.length > 0) ws.send(JSON.stringify(queue.shift()))
  }
  ws.onmessage = (event) => {
    try {
      callbacks.onMessage(JSON.parse(event.data as string) as ServerMessage)
    } catch {
      console.warn('[ws] 无法解析服务端消息')
    }
  }
  ws.onclose = () => {
    callbacks.onStatus('closed')
    if (closed) return
    reconnectTimer = setTimeout(open, retryDelay)
    retryDelay = Math.min(retryDelay * 2, MAX_DELAY_MS)
  }
  ws.onerror = () => {
    ws.close()
  }
}

/** 发送；未连接时入队，连接建立后补发 */
export function send(msg: ClientMessage): void {
  if (socket && socket.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify(msg))
  } else {
    queue.push(msg)
  }
}

export function disconnect(): void {
  closed = true
  if (reconnectTimer) {
    clearTimeout(reconnectTimer)
    reconnectTimer = null
  }
  socket?.close()
}
