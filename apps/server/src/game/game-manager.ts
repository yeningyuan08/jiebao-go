import { readdirSync } from 'node:fs'
import path from 'node:path'
import type { WebSocket } from 'ws'
import type { ServerMessage } from '@jiebao/shared'
import { defaultEngineOptions, probeKatago, resolveModelPath } from '../engine/config.js'
import { KatagoProcess } from '../engine/katago.js'
import { readSettingsCached } from '../settings.js'
import { dispatchClientMessage, parseClientMessage } from '../ws/handler.js'
import { GameSession } from './game-session.js'

export type EngineStatus = 'loading' | 'ready' | 'error'

/**
 * 单局注册 + 连接管理 + 引擎生命周期：
 * 启动时 probeKatago + 预热；session 广播转发给所有连接；
 * 引擎未 ready 时 game.create → engine_not_ready。
 */
export class GameManager {
  private readonly session: GameSession
  private readonly engine: KatagoProcess
  private readonly root: string
  private readonly clients = new Set<WebSocket>()
  private status: EngineStatus = 'loading'
  readonly engineVersion: string
  readonly backend: string
  readonly model: string
  readonly models: string[]

  constructor(root: string) {
    this.root = root
    try {
      const info = probeKatago()
      this.engineVersion = info.version
      this.backend = info.backend
    } catch (err) {
      this.engineVersion = 'unknown'
      this.backend = 'unknown'
      console.error(`[engine] ${err instanceof Error ? err.message : String(err)}`)
    }
    this.model = path.basename(resolveModelPath(root))
    this.models = (() => {
      try {
        return readdirSync(path.join(root, 'data', 'models')).filter((f) => f.endsWith('.bin.gz'))
      } catch {
        return []
      }
    })()
    this.engine = new KatagoProcess(defaultEngineOptions(root))
    this.engine.ready().then(
      () => {
        this.status = 'ready'
        console.error(`[engine] 就绪（v${this.engineVersion} / ${this.backend} / ${this.model}）`)
      },
      (err: Error) => {
        this.status = 'error'
        console.error(`[engine] 就绪失败: ${err.message}`)
      },
    )
    this.engine.on('engineError', (err: Error) => {
      this.status = 'error'
      console.error(`[engine] 不可用: ${err.message}`)
    })
    this.session = new GameSession(this.engine, (line) => console.error(`[game] ${line}`))
    this.session.on('broadcast', (msg: ServerMessage) => this.broadcast(msg))
  }

  get engineStatus(): EngineStatus {
    return this.status
  }

  /** 新连接恢复补发（重连/刷新）：game.state + 复盘结果 / 点目快照；setup 返回空 */
  connectionReplay(): ServerMessage[] {
    return this.session.connectionReplay()
  }

  register(socket: WebSocket): void {
    this.clients.add(socket)
  }

  unregister(socket: WebSocket): void {
    this.clients.delete(socket)
  }

  handleMessage(socket: WebSocket, raw: string): void {
    const send = (m: ServerMessage) => {
      if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(m))
    }
    const msg = parseClientMessage(raw)
    if (!msg) {
      send({ type: 'error', code: 'bad_message', message: '无法解析消息' })
      return
    }
    if (msg.type === 'game.create' && this.status !== 'ready') {
      send({ type: 'error', code: 'engine_not_ready', message: '引擎尚未就绪，请稍候再试' })
      return
    }
    dispatchClientMessage(this.session, msg, send, {
      apiKey: readSettingsCached(this.root).deepseekApiKey,
    })
  }

  health(): Record<string, unknown> {
    return {
      engine: this.status,
      engineVersion: this.engineVersion,
      backend: this.backend,
      model: this.model,
      models: this.models,
    }
  }

  async close(): Promise<void> {
    await this.engine.close()
  }

  private broadcast(msg: ServerMessage): void {
    const data = JSON.stringify(msg)
    for (const client of this.clients) {
      if (client.readyState === client.OPEN) client.send(data)
    }
  }
}
