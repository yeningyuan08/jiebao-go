import type { ClientMessage, ServerMessage } from '@jiebao/shared'
import type { GameSession } from '../game/game-session.js'
import { handleLlmCommentary } from '../llm/commentary.js'

/** 已实现的客户端消息类型 */
const IMPLEMENTED = new Set([
  'game.create',
  'game.new',
  'move.play',
  'move.pass',
  'move.undo',
  'game.finish',
  'game.resume',
  'scoring.toggleDead',
  'review.request',
  'variation.request',
  'llm.commentary',
])

/** 文本帧解析；坏 JSON / 缺 type → null */
export function parseClientMessage(raw: string): ClientMessage | null {
  try {
    const msg = JSON.parse(raw) as ClientMessage
    if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string') return null
    return msg
  } catch {
    return null
  }
}

/** 分发到 GameSession；未实现类型回 not_implemented（send 直达请求连接） */
export function dispatchClientMessage(
  session: GameSession,
  msg: ClientMessage,
  send: (m: ServerMessage) => void,
  /** llm.commentary 依赖（apiKey 由 GameManager 读取设置注入；讲解错误/流走会话广播） */
  llm?: { apiKey: string | null },
): void {
  if (!IMPLEMENTED.has(msg.type)) {
    send({ type: 'error', code: 'not_implemented', message: `消息类型 ${msg.type} 尚未实现` })
    return
  }
  if (msg.type === 'llm.commentary') {
    // M7 审查 Minor 2：守卫/广播 emit 路径抛错须挂 catch，防未处理拒绝（Node ≥15 可能退出进程）
    void handleLlmCommentary(session, msg, llm?.apiKey ?? null).catch((err) => {
      console.error(`[ws] 讲解处理异常: ${err instanceof Error ? err.message : String(err)}`)
    })
    return
  }
  try {
    session.handle(msg)
  } catch (err) {
    // 畸形消息兜底：任何处理异常都不得沿 ws 'message' 回调冒泡成 uncaughtException
    console.error(`[ws] 消息处理异常（type=${msg.type}）: ${err instanceof Error ? err.message : String(err)}`)
    send({ type: 'error', code: 'bad_message', message: '消息格式错误，无法处理该请求' })
  }
}
