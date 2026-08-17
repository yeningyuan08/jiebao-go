import { EventEmitter } from 'node:events'
import {
  Board,
  DIFFICULTIES,
  GameTree,
  firstPlayerFor,
  isLegalSetupPlacement,
  playMove,
  pointToSgf,
  sgfToPoint,
} from '@jiebao/shared'
import type {
  ClientMessage,
  Color,
  GameConfig,
  GameState,
  Move,
  MoveAnalysis,
  Phase,
  Point,
  ScoringResult,
  ServerMessage,
} from '@jiebao/shared'
import { playQuery, toBlackScoreLead, toBlackWinrate, visitsForLevel } from '../engine/queries.js'
import { KatagoQueryError } from '../engine/katago.js'
import type { KatagoProcess } from '../engine/katago.js'
import { applyDeadAndCompute, computeScoring } from './scoring.js'
import type { ScoringContext } from './scoring.js'
import { runAnalysis } from '../review/analyzer.js'
import type { ReviewOptions } from '../review/analyzer.js'
import type { AnalyzerContext } from '../review/analyzer.js'
import { runVariation } from '../review/variations.js'
import type { VariationData } from '../review/variations.js'

/** 非法手的中文提示（对应 rules.PlayError） */
const ILLEGAL_MESSAGES: Record<'occupied' | 'suicide' | 'ko', string> = {
  occupied: '此处已有棋子',
  suicide: '禁入点（自杀）',
  ko: '打劫需隔一手找劫材',
}

/**
 * 入门档「乱战人格」：开局随机抽取，整局恒定。
 * temperature 为选子软抽样温度（prior^(1/T)）；blunderRate 为每手手滑（恶手）概率。
 */
const BEGINNER_PERSONAS = [
  { label: '稳健派', temperature: 0.25, blunderRate: 0.02 },
  { label: '均衡派', temperature: 0.5, blunderRate: 0.05 },
  { label: '狂野派', temperature: 0.9, blunderRate: 0.09 },
] as const
type Persona = (typeof BEGINNER_PERSONAS)[number]

/** 手滑时的高温（候选近似均匀抽样 → 大概率选到差着） */
const BLUNDER_TEMPERATURE = 4

/** setup 阶段的兜底配置（GameState.config 必填） */
const DEFAULT_CONFIG: GameConfig = {
  boardSize: 19,
  komi: 7.5,
  rules: 'chinese',
  playerColor: 'B',
  engineLevel: 'beginner',
  initialStones: [],
  firstPlayer: 'B',
}

/** game.create 配置校验，非法时返回中文原因 */
export function validateConfig(config: GameConfig): string | null {
  if (![9, 13, 19].includes(config.boardSize)) {
    return `棋盘大小须为 9/13/19（收到 ${config.boardSize}）`
  }
  if (config.playerColor !== 'B' && config.playerColor !== 'W') return '执子颜色须为 B 或 W'
  if (config.rules !== 'chinese' && config.rules !== 'japanese') return '规则须为 chinese 或 japanese'
  if (!(config.engineLevel in DIFFICULTIES)) return `难度档位不存在：${config.engineLevel}`
  if (typeof config.komi !== 'number' || !Number.isFinite(config.komi)) return '贴目须为数字'
  // M4 审查 Minor 转交 1：非让子路径 firstPlayer 未校验（畸形客户端可注入 'X' 损坏状态机）
  if (config.firstPlayer !== 'B' && config.firstPlayer !== 'W') return '先手方须为 B 或 W'

  const seen = new Set<string>()
  let board: Board | null = null
  const stones: Array<{ color: Color; point: Point }> = []
  for (const { color, point } of config.initialStones ?? []) {
    if (!Number.isInteger(point?.x) || !Number.isInteger(point?.y)) return '摆子坐标须为整数'
    if (point.x < 0 || point.x >= config.boardSize || point.y < 0 || point.y >= config.boardSize) {
      return `摆子坐标越界：(${point.x}, ${point.y})`
    }
    if (color !== 'B' && color !== 'W') return '摆子颜色须为 B 或 W'
    const key = `${point.x},${point.y}`
    if (seen.has(key)) return `摆子重复：(${point.x}, ${point.y})`
    board ??= new Board(config.boardSize)
    if (!isLegalSetupPlacement(board, color, point)) return `摆子非法（会形成无气群）：(${point.x}, ${point.y})`
    seen.add(key)
    stones.push({ color, point })
    board = Board.fromStones(config.boardSize, stones)
  }
  return null
}

/**
 * 单局权威状态机：setup → playing → scoring（review 由 M6 接管）。
 * handle() 同步分发；引擎落子循环异步进行，结果经 'broadcast' 事件推给连接层。
 * 代际计数：undo/create 递增，作废在途引擎查询响应。
 */
export class GameSession extends EventEmitter {
  private readonly engine: KatagoProcess
  private readonly log: (line: string) => void
  private phase: Phase = 'setup'
  private config: GameConfig | null = null
  private tree: GameTree | null = null
  private tipId: string | null = null
  private board: Board | null = null
  private captures: { B: number; W: number } = { B: 0, W: 0 }
  private turn: Color = 'B'
  private lastMove: Move | null = null
  private engineThinking = false
  private bothPassed = false
  private generation = 0
  /** 复盘分析进行中（重复 review.request 拒绝；create/代际作废时复位） */
  private reviewing = false
  /** 变着结果缓存（同 path 30s 内复用；新对局清空） */
  private readonly variationCache = new Map<string, { at: number; data: VariationData }>()
  /** 前一手之前的盘面（劫判定基准：回提恢复它即非法） */
  private koBoard: Board | null = null
  /** 点目快照（resume/再次 finish 时作废重建） */
  private scoringSnapshot: ScoringResult | null = null
  /** 最近一次完整复盘结果（重连/刷新补发；新对局清空） */
  private lastReview: MoveAnalysis[] | null = null
  /** 分析在途已收批（重连时补发 partial，避免新旧混合曲线；M6 残留 1/3） */
  private lastReviewPartial: MoveAnalysis[] = []
  /** 本次复盘局面总数（partial 补发 progress 用） */
  private reviewTotal = 0
  /** 本次复盘参数（M8 两档：缺省 full 250 visits/4 批；quick 100/8） */
  private reviewOpts: ReviewOptions = { maxVisits: 250, batches: 4 }
  /** 变着请求代际：仅最新请求的响应广播（旧在途响应作废） */
  private variationGen = 0
  /** LLM 讲解流（M7）：会话只持有生命周期，请求处理在 llm/commentary.ts */
  private llmController: AbortController | null = null
  /** 入门档本局人格（开局抽取，整局恒定）；其余难度 null */
  private persona: Persona | null = null
  /** 随机源（人格抽取/手滑掷骰/选子抽样；可注入保测试确定性） */
  private readonly random: () => number

  constructor(engine: KatagoProcess, log: (line: string) => void = () => {}, random: () => number = Math.random) {
    super()
    this.engine = engine
    this.log = log
    this.random = random
  }

  /** 当前局面快照 */
  get state(): GameState {
    return {
      phase: this.phase,
      config: this.config ?? DEFAULT_CONFIG,
      moves: this.currentMoves(),
      captures: { ...this.captures },
      turn: this.turn,
      lastMove: this.lastMove,
      engineThinking: this.engineThinking,
      bothPassed: this.bothPassed,
      engineStyle: this.persona?.label ?? null,
    }
  }

  handle(msg: ClientMessage): void {
    switch (msg.type) {
      case 'game.create':
        this.create(msg.config)
        break
      case 'move.play':
        this.humanPlay(msg.point)
        break
      case 'move.pass':
        this.humanPass()
        break
      case 'move.undo':
        this.undo()
        break
      case 'game.finish':
        this.finish()
        break
      case 'game.resume':
        this.resume()
        break
      case 'scoring.toggleDead':
        this.toggleDead(msg.point)
        break
      case 'review.request':
        this.startReview(msg.mode ?? 'full')
        break
      case 'variation.request':
        this.variation(msg.moves)
        break
      case 'game.new':
        this.newGame()
        break
      default:
        // llm.* 类型由 ws/handler 拦截，此处兜底
        this.emitError('not_implemented', `消息类型 ${(msg as { type: string }).type} 尚未实现`)
    }
  }

  // ---------- 开局 ----------

  private create(config: GameConfig): void {
    const invalid = validateConfig(config)
    if (invalid) {
      this.emitError('invalid_config', invalid)
      return
    }
    // 先手方服务端权威派生：无摆子黑先（执白时洁宝先落一子）；摆子局对手（引擎）先行
    const firstPlayer: Color = firstPlayerFor(config.playerColor, config.initialStones.length)
    this.generation++ // 作废旧引擎响应（含在途复盘/变着）
    this.reviewing = false
    this.variationCache.clear()
    this.llmController?.abort() // 中断在途 LLM 讲解流（M7）
    this.llmController = null
    this.engineThinking = false
    // 入门档开局掷「乱战人格」：棋风+手滑率整局恒定
    this.persona =
      config.engineLevel === 'beginner'
        ? BEGINNER_PERSONAS[Math.floor(this.random() * BEGINNER_PERSONAS.length)]!
        : null
    this.phase = 'playing'
    this.config = { ...config, initialStones: [...config.initialStones], firstPlayer }
    this.tree = new GameTree(this.config.initialStones, this.config.boardSize)
    this.tipId = this.tree.root.id
    this.board = Board.fromStones(this.config.boardSize, this.config.initialStones)
    this.captures = { B: 0, W: 0 }
    this.turn = firstPlayer
    this.lastMove = null
    this.bothPassed = false
    this.koBoard = null
    this.scoringSnapshot = null
    this.lastReview = null
    this.lastReviewPartial = []
    this.log(
      `新对局：${this.config.boardSize} 路 ${this.config.playerColor === 'B' ? '执黑' : '执白'}，` +
        `${this.config.initialStones.length} 颗摆子，先手 ${firstPlayer}` +
        (this.persona ? `，棋风 ${this.persona.label}（手滑率 ${Math.round(this.persona.blunderRate * 100)}%）` : ''),
    )
    this.broadcastState()
    if (firstPlayer !== this.config.playerColor) void this.engineLoop()
  }

  // ---------- 新对局（I-2） ----------

  /**
   * 任意 phase 复位回开局设置：复用 create 的作废路径（代际/LLM/复盘/点目/变着缓存），
   * 但不建新局——phase='setup' 广播 game.state，在途引擎响应由代际丢弃兜底。
   */
  private newGame(): void {
    this.generation++ // 作废在途引擎/复盘/变着/讲解响应
    this.llmController?.abort()
    this.llmController = null
    this.reviewing = false
    this.variationCache.clear()
    this.engineThinking = false
    this.persona = null
    this.phase = 'setup'
    this.config = null
    this.tree = null
    this.tipId = null
    this.board = null
    this.captures = { B: 0, W: 0 }
    this.turn = 'B'
    this.lastMove = null
    this.bothPassed = false
    this.koBoard = null
    this.scoringSnapshot = null
    this.lastReview = null
    this.lastReviewPartial = []
    this.log('返回开局设置（新对局）')
    this.broadcastState()
  }

  // ---------- 人类落子 ----------

  /** move.play / move.pass 公共守卫 */
  private moveGuard(): { code: string; message: string } | null {
    if (this.phase !== 'playing') return { code: 'wrong_phase', message: '当前阶段不可落子' }
    if (this.engineThinking) return { code: 'engine_thinking', message: '引擎正在思考，请稍候' }
    if (this.turn !== this.config!.playerColor) return { code: 'not_your_turn', message: '还没轮到你落子' }
    return null
  }

  private humanPlay(point: Point): void {
    const guard = this.moveGuard()
    if (guard) {
      this.emitError(guard.code, guard.message)
      return
    }
    const config = this.config!
    if (
      !Number.isInteger(point?.x) ||
      !Number.isInteger(point?.y) ||
      point.x < 0 ||
      point.x >= config.boardSize ||
      point.y < 0 ||
      point.y >= config.boardSize
    ) {
      this.emitError('illegal_move', '坐标越界')
      return
    }
    const result = playMove(this.board!, config.playerColor, point, this.koBoard ?? undefined)
    if ('error' in result) {
      this.emitError('illegal_move', ILLEGAL_MESSAGES[result.error])
      return
    }
    this.applyMove({ color: config.playerColor, point }, result.board, result.captured, this.lastMove)
    this.broadcastState()
    void this.engineLoop()
  }

  private humanPass(): void {
    const guard = this.moveGuard()
    if (guard) {
      this.emitError(guard.code, guard.message)
      return
    }
    this.applyMove({ color: this.config!.playerColor, point: null }, this.board!, [], this.lastMove)
    this.broadcastState()
    void this.engineLoop()
  }

  // ---------- 悔棋 ----------

  private undo(): void {
    if (this.phase !== 'playing') {
      this.emitError('wrong_phase', '当前阶段不可悔棋')
      return
    }
    const config = this.config!
    const moves = this.currentMoves()
    if (moves.length === 0) {
      this.emitError('nothing_to_undo', '没有可悔的棋')
      return
    }
    // 回退最近两手（引擎一手+人类一手）；引擎思考中或末手为人类（如引擎报错后）只退一手并作废在途查询
    const lastMove = moves[moves.length - 1]!
    const remove = this.engineThinking || lastMove.color === config.playerColor ? 1 : 2
    this.generation++
    this.engineThinking = false
    const remaining = moves.slice(0, Math.max(0, moves.length - remove))
    this.rebuild(remaining)
    this.log(`悔棋：回退 ${moves.length - remaining.length} 手，剩 ${remaining.length} 手`)
    this.broadcastState()
    if (this.turn !== config.playerColor) void this.engineLoop()
  }

  // ---------- 终局 / 继续 ----------

  private finish(): void {
    if (this.phase !== 'playing') {
      this.emitError('wrong_phase', '仅对弈中可终局计算')
      return
    }
    if (this.engineThinking) {
      // 思考中终局会导致在途响应入谱到 scoring 局面
      this.emitError('engine_thinking', '引擎正在思考，请稍候')
      return
    }
    this.phase = 'scoring'
    this.engineThinking = true // 点目计算中（复用标志拒绝 move.*/toggleDead）
    this.log('进入点目（scoring）')
    this.broadcastState()
    void this.computeScoringAsync()
  }

  private resume(): void {
    if (this.phase !== 'scoring') {
      this.emitError('wrong_phase', '仅点目中可继续对局')
      return
    }
    this.generation++ // 作废在途点目查询
    this.engineThinking = false
    this.scoringSnapshot = null // 新落子作废旧点目快照
    this.phase = 'playing'
    this.bothPassed = false
    this.log('继续对局')
    this.broadcastState()
  }

  // ---------- 点目 ----------

  /** 死子标记切换：仅 scoring 且不在计算中；空点/越界忽略（无广播） */
  private toggleDead(point: Point): void {
    if (this.phase !== 'scoring') {
      this.emitError('wrong_phase', '仅点目中可标记死子')
      return
    }
    if (this.engineThinking) {
      this.emitError('engine_thinking', '点目计算中，请稍候')
      return
    }
    if (!this.scoringSnapshot) return // 计算失败无快照：静默
    const config = this.config!
    if (
      !Number.isInteger(point?.x) ||
      !Number.isInteger(point?.y) ||
      point.x < 0 ||
      point.x >= config.boardSize ||
      point.y < 0 ||
      point.y >= config.boardSize
    ) {
      return
    }
    const next = applyDeadAndCompute(this.scoringSnapshot, this.scoringContext(), point)
    if (!next) return // 空点忽略
    this.scoringSnapshot = next
    this.emitBroadcast({ type: 'scoring.result', result: next })
  }

  /** 异步终局点目：成功广播 scoring.result，失败 error scoring_failed；代际/阶段不符则丢弃 */
  private async computeScoringAsync(): Promise<void> {
    const gen = this.generation
    try {
      const result = await computeScoring(this.engine, this.scoringContext())
      if (gen !== this.generation || this.phase !== 'scoring') return
      this.scoringSnapshot = result
      this.emitBroadcast({ type: 'scoring.result', result })
    } catch (err) {
      if (gen !== this.generation || this.phase !== 'scoring') return
      const message =
        err instanceof KatagoQueryError
          ? `点目查询被拒绝（字段 ${err.field ?? '未知'}）：${err.message}`
          : `点目计算失败：${err instanceof Error ? err.message : String(err)}`
      this.emitError('scoring_failed', message)
    } finally {
      if (gen === this.generation && this.phase === 'scoring') {
        this.engineThinking = false
        this.broadcastState()
      }
    }
  }

  private scoringContext(): ScoringContext {
    const config = this.config!
    return {
      size: config.boardSize,
      moves: this.currentMoves(),
      rules: config.rules,
      komi: config.komi,
      captures: { ...this.captures },
      initialStones: config.initialStones,
      firstPlayer: config.firstPlayer,
    }
  }

  // ---------- 复盘 / 变着 ----------

  /**
   * scoring 中点「开始复盘」或 review 中重开：作废在途点目/旧复盘（代际模式），
   * 首次进入广播 phase=review 的 game.state，随后全量分批分析（progress done===total 即完成）。
   * mode（M8 两档）：'quick' → 100 visits/8 批；缺省 'full' → 250/4（协议向后兼容）。
   */
  private startReview(mode: 'quick' | 'full'): void {
    if (this.phase !== 'scoring' && this.phase !== 'review') {
      this.emitError('wrong_phase', '仅点目完成或复盘中可开始复盘')
      return
    }
    if (this.reviewing) {
      this.emitError('review_in_progress', '复盘分析进行中，请稍候')
      return
    }
    this.generation++ // 作废在途点目/旧复盘
    this.reviewing = true
    this.engineThinking = false
    this.reviewOpts = mode === 'quick' ? { maxVisits: 100, batches: 8 } : { maxVisits: 250, batches: 4 }
    this.lastReviewPartial = [] // 重新分析：重连只补新分析已收批
    this.reviewTotal = this.currentMoves().length + 1
    if (this.phase !== 'review') {
      this.phase = 'review'
      this.broadcastState()
    }
    void this.runReviewAsync()
  }

  private async runReviewAsync(): Promise<void> {
    const gen = this.generation
    try {
      const result = await runAnalysis(
        this.engine,
        this.reviewContext(),
        // M8 两档复盘：mode 映射在 startReview（缺省 full 250/4 批；quick 100/8 批）
        this.reviewOpts,
        (done, total) => {
          if (gen !== this.generation || this.phase !== 'review') return
          this.emitBroadcast({ type: 'review.progress', done, total })
        },
        (batch) => {
          if (gen !== this.generation || this.phase !== 'review') return
          this.lastReviewPartial.push(...batch) // 重连补发已收批
          this.emitBroadcast({ type: 'review.data', moves: batch })
        },
        () => gen !== this.generation || this.phase !== 'review',
      )
      if (result === null) return // 代际作废：静默
      this.lastReview = result // 供重连/刷新补发（下次完整分析覆盖）
    } catch (err) {
      if (gen !== this.generation || this.phase !== 'review') return
      const message =
        err instanceof KatagoQueryError
          ? `复盘查询被拒绝（字段 ${err.field ?? '未知'}）：${err.message}`
          : `复盘分析失败：${err instanceof Error ? err.message : String(err)}`
      this.emitError('review_failed', message)
    } finally {
      if (gen === this.generation && this.phase === 'review') {
        this.reviewing = false
      }
    }
  }

  /** 变着探索：仅 review；path 必须为主谱前缀（本任务不支持分支路径） */
  private variation(path: Move[]): void {
    if (this.phase !== 'review') {
      this.emitError('wrong_phase', '仅复盘中可探索变着')
      return
    }
    if (!this.isMainlinePrefix(path)) {
      this.emitError('invalid_variation', '变着路径不是主谱前缀')
      return
    }
    const gen = this.generation
    const vgen = ++this.variationGen // 旧在途请求响应作废：只广播最新请求的结果
    void runVariation(this.engine, this.reviewContext(), path, this.variationCache)
      .then((data) => {
        if (vgen !== this.variationGen || gen !== this.generation || this.phase !== 'review') return
        this.emitBroadcast({ type: 'variation.data', candidates: data.candidates, partial: data.partial })
      })
      .catch((err: unknown) => {
        if (vgen !== this.variationGen || gen !== this.generation || this.phase !== 'review') return
        const message =
          err instanceof KatagoQueryError
            ? `变着查询被拒绝（字段 ${err.field ?? '未知'}）：${err.message}`
            : `变着分析失败：${err instanceof Error ? err.message : String(err)}`
        this.emitError('variation_failed', message)
      })
  }

  /** path 为主谱前缀（逐手比对颜色与坐标；畸形输入防御：非数组/项缺 point/项非对象 → false） */
  private isMainlinePrefix(path: Move[]): boolean {
    const moves = this.currentMoves()
    if (!Array.isArray(path)) return false
    if (path.length > moves.length) return false
    return path.every((m, i) => {
      const ref = moves[i]!
      if (!m || typeof m !== 'object' || (m.color !== 'B' && m.color !== 'W')) return false
      if (m.point == null) return ref.point === null
      if (ref.point == null) return false
      return (
        typeof m.point.x === 'number' &&
        typeof m.point.y === 'number' &&
        m.point.x === ref.point.x &&
        m.point.y === ref.point.y
      )
    })
  }

  private reviewContext(): AnalyzerContext {
    const config = this.config!
    const moves = this.currentMoves()
    return {
      size: config.boardSize,
      moves,
      rules: config.rules,
      komi: config.komi,
      initialStones: config.initialStones,
      initialPlayer: moves.length > 0 ? moves[0]!.color : config.firstPlayer,
    }
  }

  // ---------- 引擎落子循环 ----------

  private async engineLoop(): Promise<void> {
    if (this.engineThinking || this.phase !== 'playing') return
    this.engineThinking = true
    this.broadcastState()
    const gen = this.generation
    const t0 = performance.now()
    let resp: Record<string, unknown>
    try {
      resp = await this.engine.query(this.buildPlayQuery())
    } catch (err) {
      if (gen !== this.generation) return // 代际作废：静默丢弃
      this.engineThinking = false
      const message =
        err instanceof KatagoQueryError
          ? `引擎查询被拒绝（字段 ${err.field ?? '未知'}）：${err.message}`
          : `引擎查询失败：${err instanceof Error ? err.message : String(err)}`
      this.emitError('engine_error', message)
      this.broadcastState()
      return
    }
    if (gen !== this.generation) return // 代际作废：静默丢弃
    const latencyMs = performance.now() - t0
    const info = this.pickMoveInfo(resp.moveInfos as Array<Record<string, unknown>> | undefined)
    if (!info || typeof info.move !== 'string') {
      this.engineThinking = false
      this.emitError('engine_error', '引擎未返回有效落子')
      this.broadcastState()
      return
    }
    const color = this.turn
    if (info.move === 'pass') {
      this.applyMove({ color, point: null }, this.board!, [], this.lastMove)
    } else {
      let point: Point
      try {
        point = sgfToPoint(info.move, this.config!.boardSize)
      } catch {
        this.engineThinking = false
        this.emitError('engine_error', `引擎返回非法坐标：${info.move}`)
        this.broadcastState()
        return
      }
      // 防御校验（引擎理论合法；含劫基准）
      const result = playMove(this.board!, color, point, this.koBoard ?? undefined)
      if ('error' in result) {
        this.engineThinking = false
        this.emitError('engine_error', `引擎落子被规则拒绝（${ILLEGAL_MESSAGES[result.error]}）：${info.move}`)
        this.broadcastState()
        return
      }
      this.applyMove({ color, point }, result.board, result.captured, this.lastMove)
    }
    const move = this.lastMove!
    this.engineThinking = false
    const winrate = typeof info.winrate === 'number' ? info.winrate : 0.5
    this.emitBroadcast({
      type: 'engine.move',
      move,
      winrateFromBlack: toBlackWinrate(move.color, winrate),
      // M-3：黑视角归一化（客户端直接展示，不再按行棋方折算）
      scoreLead: toBlackScoreLead(move.color, typeof info.scoreLead === 'number' ? info.scoreLead : 0),
      visits: typeof info.visits === 'number' ? info.visits : 0,
      pv: this.parsePv(info.pv, move.color),
      latencyMs,
    })
    this.broadcastState()
  }

  /**
   * 入门档选子：每手掷手滑骰——正常手按本局人格温度、手滑按 BLUNDER_TEMPERATURE（近似均匀）
   * 对候选 prior 软抽样（prior^(1/T) 归一化；prior 缺失退化均匀）。
   * 其余难度/单候选直接取最强手 moveInfos[0]，不消耗随机数。
   */
  private pickMoveInfo(infos: Array<Record<string, unknown>> | undefined): Record<string, unknown> | undefined {
    if (!infos || infos.length === 0) return undefined
    if (!this.persona || infos.length === 1) return infos[0]
    const blunder = this.random() < this.persona.blunderRate
    const temperature = blunder ? BLUNDER_TEMPERATURE : this.persona.temperature
    const weights = infos.map((m) => {
      const prior = typeof m.prior === 'number' && m.prior > 0 ? m.prior : 1 / infos.length
      return Math.pow(prior, 1 / temperature)
    })
    const total = weights.reduce((a, b) => a + b, 0)
    let r = this.random() * total
    for (let i = 0; i < infos.length; i++) {
      r -= weights[i]!
      if (r <= 0) return infos[i]
    }
    return infos[infos.length - 1] // 浮点尾差兜底
  }

  private buildPlayQuery(): Record<string, unknown> {
    const config = this.config!
    // 契约：moves 含最新一手（pass → 空坐标，引擎层归一化为 KataGo 的 "pass"）；analyzeTurns 指向当前局面
    const moves = this.currentMoves().map(
      (m): [Color, string] => [m.color, m.point ? pointToSgf(m.point, config.boardSize) : ''],
    )
    return playQuery({
      size: config.boardSize,
      moves,
      rules: config.rules,
      komi: config.komi,
      maxVisits: visitsForLevel(config.engineLevel),
      initialStones: config.initialStones.map(
        ({ color, point }): [Color, string] => [color, pointToSgf(point, config.boardSize)],
      ),
    })
  }

  /** pv 坐标还原为 Point，颜色自引擎手起交替；非法项跳过 */
  private parsePv(pv: unknown, firstColor: Color): Move[] {
    if (!Array.isArray(pv)) return []
    const result: Move[] = []
    let color = firstColor
    for (const entry of pv) {
      if (typeof entry !== 'string') continue
      try {
        result.push({ color, point: sgfToPoint(entry, this.config!.boardSize) })
      } catch {
        // 跳过非法坐标
      }
      color = color === 'B' ? 'W' : 'B'
    }
    return result
  }

  // ---------- 内部 ----------

  /** 落子入主谱并更新盘面/提子/回合/bothPassed */
  private applyMove(move: Move, nextBoard: Board, captured: Point[], prevMove: Move | null): void {
    this.tipId = this.tree!.addChild(this.tipId!, move).id
    this.koBoard = this.board
    this.board = nextBoard
    if (captured.length > 0) {
      const victim: Color = move.color === 'B' ? 'W' : 'B'
      this.captures[victim] += captured.length
    }
    this.lastMove = move
    this.turn = move.color === 'B' ? 'W' : 'B'
    this.bothPassed = move.point === null && prevMove?.point === null
  }

  /** 主谱序列（含 pass） */
  private currentMoves(): Move[] {
    if (!this.tree) return []
    return this.tree.mainline().slice(1).map((n) => n.move!)
  }

  /** 从根重放重建盘面与 captures（历史手均合法） */
  private rebuild(remaining: Move[]): void {
    const config = this.config!
    this.tree = new GameTree(config.initialStones, config.boardSize)
    let board = Board.fromStones(config.boardSize, config.initialStones)
    const captures = { B: 0, W: 0 }
    let koBoard: Board | null = null
    let tipId = this.tree.root.id
    let lastMove: Move | null = null
    for (const move of remaining) {
      tipId = this.tree.addChild(tipId, move).id
      koBoard = board
      if (move.point) {
        const result = playMove(board, move.color, move.point)
        if ('error' in result) throw new Error('重放失败：历史手应全部合法')
        board = result.board
        if (result.captured.length > 0) {
          const victim: Color = move.color === 'B' ? 'W' : 'B'
          captures[victim] += result.captured.length
        }
      }
      lastMove = move
    }
    this.tipId = tipId
    this.board = board
    this.captures = captures
    this.koBoard = koBoard
    this.lastMove = lastMove
    this.turn = lastMove ? (lastMove.color === 'B' ? 'W' : 'B') : config.firstPlayer
    this.bothPassed =
      remaining.length >= 2 &&
      remaining[remaining.length - 1]!.point === null &&
      remaining[remaining.length - 2]!.point === null
  }

  /**
   * 新连接恢复补发（重连/刷新）：game.state + 复盘结果 / 点目快照。
   * 顺序：先 game.state（客户端据此建 phase 状态），再补数据消息。
   * setup 态同样推 game.state（复位推送：新对局/服务重启后客户端回到开局面板，不再滞留旧面板）。
   * review 分析在途时只补已收批（M6 残留 1/3：避免新旧混合曲线）；完成后补全量。
   * 逐手点评（M7 讲解本手落库）随复盘快照补发 review.comments。
   */
  connectionReplay(): ServerMessage[] {
    const out: ServerMessage[] = []
    out.push({ type: 'game.state', state: this.state })
    if (this.phase === 'scoring' && this.scoringSnapshot) {
      out.push({ type: 'scoring.result', result: this.scoringSnapshot })
    }
    if (this.phase === 'review') {
      if (this.reviewing) {
        if (this.lastReviewPartial.length > 0) {
          out.push({ type: 'review.data', moves: this.lastReviewPartial })
          out.push({
            type: 'review.progress',
            done: this.lastReviewPartial.length,
            total: this.reviewTotal,
          })
        }
      } else if (this.lastReview) {
        out.push({ type: 'review.data', moves: this.lastReview })
        out.push({ type: 'review.progress', done: this.lastReview.length, total: this.lastReview.length })
      }
      const comments = this.moveComments()
      if (Object.keys(comments).length > 0) {
        out.push({ type: 'review.comments', moveComments: comments })
      }
    }
    return out
  }

  /** 主谱逐手点评收集（手数 → 文案；讲解本手落库于 GameNode.comment） */
  moveComments(): Record<number, string> {
    const out: Record<number, string> = {}
    if (!this.tree) return out
    this.tree
      .mainline()
      .slice(1) // 根节点无手数
      .forEach((node, i) => {
        if (node.comment !== undefined) out[i + 1] = node.comment
      })
    return out
  }

  // ---------- LLM 讲解（M7，由 llm/commentary.ts 驱动） ----------

  /** 当前代际（讲解广播前比对，不匹配静默丢弃） */
  get generationValue(): number {
    return this.generation
  }

  /** 最近一次完整复盘结果（讲解数据源） */
  get lastReviewResult(): MoveAnalysis[] | null {
    return this.lastReview
  }

  /** 点目快照（讲解引用结果文案） */
  get scoringSnapshotResult(): ScoringResult | null {
    return this.scoringSnapshot
  }

  /** LLM 讲解流进行中 */
  get llmBusy(): boolean {
    return this.llmController !== null
  }

  /** 开始新讲解流（作废旧流）；返回新 controller 供 streamChat 取消 */
  beginLlmStream(): AbortController {
    this.llmController?.abort()
    const controller = new AbortController()
    this.llmController = controller
    return controller
  }

  /** 结束讲解流（仅当仍是当前流时清位，防旧流 finally 误清新流） */
  endLlmStream(controller: AbortController): void {
    if (this.llmController === controller) this.llmController = null
  }

  /** 讲解广播：代际不匹配静默丢弃 */
  broadcastLlm(msg: ServerMessage, gen: number): void {
    if (gen !== this.generation) return
    this.emitBroadcast(msg)
  }

  /** 逐手讲解完成后挂到主谱节点 comment（M2 字段）；手数不在主谱范围（含根节点 0）返回 false */
  setMoveComment(moveNumber: number, text: string): boolean {
    if (!Number.isInteger(moveNumber) || moveNumber < 1) return false
    const node = this.tree?.mainline()[moveNumber]
    if (!node) return false
    node.comment = text
    return true
  }

  /** 读取主谱节点 comment（讲解本手落库读取；越界返回 null） */
  nodeCommentAt(moveNumber: number): string | null {
    return this.tree?.mainline()[moveNumber]?.comment ?? null
  }

  private broadcastState(): void {
    this.emitBroadcast({ type: 'game.state', state: this.state })
  }

  private emitError(code: string, message: string): void {
    this.emitBroadcast({ type: 'error', code, message })
  }

  private emitBroadcast(msg: ServerMessage): void {
    this.emit('broadcast', msg)
  }
}
