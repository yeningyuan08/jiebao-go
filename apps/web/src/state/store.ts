import { create } from 'zustand'
import { Board, playMove } from '@jiebao/shared'
import type {
  ClientMessage,
  GameConfig,
  GameState,
  Move,
  MoveAnalysis,
  Point,
  ScoringResult,
  ServerMessage,
} from '@jiebao/shared'
import { send as wsSend } from '../ws/client'
import type { WsStatus } from '../ws/client'

/** 变着状态：path=请求的主谱前缀（变着节点=终局面）、候选与应用中的候选下标 */
export interface VariationState {
  path: Move[]
  candidates: MoveAnalysis['topMoves']
  appliedCandidateIndex: number | null
  /** 请求序号（variation.data 到达时与最新请求序号比对，不匹配丢弃） */
  seq: number
}

export interface EngineMoveInfo {
  move: Move
  winrateFromBlack: number
  scoreLead: number
  visits: number
  pv: Move[]
  latencyMs: number
}

/** LLM 讲解流状态（id 在首帧 token 到达前为 null） */
export interface LlmStreaming {
  id: string | null
  scope: 'game' | 'move'
  text: string
  /** scope=move 时的手数 */
  moveNumber?: number
}

/** 全盘讲解的 JSON 结构（服务端 prompt 约定） */
export interface LlmGameCommentary {
  summary: string
  turningPoints: Array<{ moveNumber: number; reason: string }>
  moveComments: Array<{ moveNumber: number; comment: string }>
}

/** 全盘讲解结果：原始全文 + 结构化解析（parse 失败为 null，降级纯文本渲染） */
export interface LlmGameResult {
  text: string
  parsed: LlmGameCommentary | null
}

/**
 * 讲解 JSON 解析（防御：坏条目跳过、缺 summary 视为解析失败）。
 * totalMoves = 主谱总手数：moveNumber 须为整数且落在 [1, totalMoves]（M7 审查 Minor 1：
 * LLM 自由输出须过滤范围外手数，否则跳转按钮触发「该手分析中…」误导态）。
 */
export function parseGameCommentary(text: string, totalMoves: number): LlmGameCommentary | null {
  try {
    const parsed: unknown = JSON.parse(text)
    if (typeof parsed !== 'object' || parsed === null) return null
    const rec = parsed as Record<string, unknown>
    if (typeof rec['summary'] !== 'string') return null
    const inRange = (n: unknown): n is number =>
      typeof n === 'number' && Number.isInteger(n) && n >= 1 && n <= totalMoves
    const turningPoints: LlmGameCommentary['turningPoints'] = []
    if (Array.isArray(rec['turningPoints'])) {
      for (const item of rec['turningPoints']) {
        const r = item as Record<string, unknown>
        if (!inRange(r?.['moveNumber']) || typeof r?.['reason'] !== 'string') continue
        turningPoints.push({ moveNumber: r['moveNumber'], reason: r['reason'] })
      }
    }
    const moveComments: LlmGameCommentary['moveComments'] = []
    if (Array.isArray(rec['moveComments'])) {
      for (const item of rec['moveComments']) {
        const r = item as Record<string, unknown>
        if (!inRange(r?.['moveNumber']) || typeof r?.['comment'] !== 'string') continue
        moveComments.push({ moveNumber: r['moveNumber'], comment: r['comment'] })
      }
    }
    return { summary: rec['summary'], turningPoints, moveComments }
  } catch {
    return null
  }
}

/** llm 相关错误码（到达时清空乐观置位的流状态；wrong_phase 复用面广，不在此列） */
const LLM_ERROR_CODES = new Set(['llm_failed', 'no_api_key', 'no_review_data', 'llm_in_progress', 'invalid_move'])

/** 从 config + 主谱重放构建盘面（历史手均合法，服务端权威；防御性跳过非法手） */
export function replayBoard(config: GameConfig, moves: Move[]): Board {
  let board = Board.fromStones(config.boardSize, config.initialStones)
  for (const m of moves) {
    if (!m.point) continue // pass
    const result = playMove(board, m.color, m.point)
    if ('error' in result) break
    board = result.board
  }
  return board
}

/**
 * ownership 线格式 → Float32Array：JSON 序列化把 TypedArray 变成 {0:v,1:v,...} 对象，
 * 客户端按 size 重建；原生 TypedArray/数组/缺失均兼容（防御）。
 */
export function ownershipToFloat32(raw: unknown, size: number): Float32Array {
  const out = new Float32Array(size * size)
  if (raw == null || typeof raw !== 'object') return out
  const src = raw as Record<number, number>
  for (let i = 0; i < out.length; i++) {
    const v = src[i]
    out[i] = typeof v === 'number' && Number.isFinite(v) ? v : 0
  }
  return out
}

interface GameStore {
  /** 服务端状态镜像 */
  gameState: GameState | null
  /** 由镜像重放出的盘面 */
  board: Board | null
  hover: Point | null
  lastError: { code: string; message: string } | null
  /** 禁入点抖动提示（短暂置位后自动清除） */
  forbiddenFlash: Point | null
  lastEngineMove: EngineMoveInfo | null
  wsStatus: WsStatus
  /** 最近一次 move.play 的坐标（illegal_move 时用于定位抖动） */
  pendingPlayPoint: Point | null
  /** 点目结果快照（离开 scoring 阶段即清空） */
  scoringResult: ScoringResult | null
  /** 点目计算中（结果卡加载态） */
  scoringLoading: boolean
  /** 复盘分析（按 moveNumber 索引，分批合并；0=初始局面） */
  reviewAnalyses: MoveAnalysis[]
  /** 复盘进度（done===total 完成；面板自行隐藏） */
  reviewProgress: { done: number; total: number } | null
  /** 复盘档位（M8 两档：默认快速档；分析中切换下次生效） */
  reviewMode: 'quick' | 'full'
  /** 本次分析实际档位（requestReview 时置位；结果区标注用） */
  reviewDataMode: 'quick' | 'full' | null
  /** 复盘已请求、首批数据未到（M6 残留 2：期间隐藏按钮显示「分析启动中…」） */
  reviewRequested: boolean
  /** 选中手序号（0=初始局面） */
  selectedMove: number
  /** 变着状态（回到实战/离开 review 清空） */
  variation: VariationState | null
  /** LLM 讲解流（llm.token 追加；llm.done/错误/离开 review 清空） */
  llmStreaming: LlmStreaming | null
  /** 全盘讲解结果（结构化渲染；解析失败降级纯文本） */
  llmGameResult: LlmGameResult | null
  /** 逐手讲解（moveNumber → 全文，离开 review 清空） */
  moveComments: Record<number, string>
  /** DeepSeek API key 掩码（GET/POST /api/settings 回显；null=未配置） */
  deepseekKeyMasked: string | null
  /** 设置是否已从服务端加载（加载前讲解按钮不禁用，避免闪烁） */
  settingsLoaded: boolean
  setHover: (p: Point | null) => void
  applyServerMessage: (msg: ServerMessage) => void
  send: (msg: ClientMessage) => void
  /** 点目死子标记切换（有子点） */
  toggleDead: (point: Point) => void
  /** 请求复盘（scoring 完成或 review 中重开）；显式 mode 优先，否则用当前档位 */
  requestReview: (mode?: 'quick' | 'full') => void
  /** 切换复盘档位（分析中切换下次生效） */
  setReviewMode: (mode: 'quick' | 'full') => void
  /** 请求变着（主谱前缀；变着节点=path.length） */
  requestVariation: (path: Move[]) => void
  /** 选中手序号（0=初始局面；离开变着节点时收起虚子） */
  selectMove: (n: number) => void
  /** 应用候选 pv 为虚子（null 不应用） */
  applyVariationCandidate: (index: number | null) => void
  /** 回到实战：清空变着状态 */
  clearVariation: () => void
  /** 请求 LLM 讲解（move 用当前 selectedMove） */
  requestLlmCommentary: (scope: 'game' | 'move') => void
  /** 放弃当前对局返回开局设置（I-2；确认弹窗在面板层） */
  requestNewGame: () => void
  /** WS 状态变更（App 接线）；重连成功（open）清讲解流防 spinner 常驻（M-2） */
  handleWsStatus: (status: WsStatus) => void
  /** 加载设置（App 挂载时调用） */
  loadSettings: () => Promise<void>
  /** 保存 API key（POST /api/settings），返回结果 */
  saveSettingsKey: (key: string) => Promise<{ ok: boolean; error?: string }>
}

let flashTimer: ReturnType<typeof setTimeout> | null = null
/** 变着请求序号（模块级递增；响应到达时与 VariationState.seq 比对） */
let variationSeq = 0
/** 已接受过响应的请求序号（同序号重复响应帧丢弃） */
let variationAcceptedSeq = 0

export const useGameStore = create<GameStore>((set, get) => ({
  gameState: null,
  board: null,
  hover: null,
  lastError: null,
  forbiddenFlash: null,
  lastEngineMove: null,
  wsStatus: 'connecting',
  pendingPlayPoint: null,
  scoringResult: null,
  scoringLoading: false,
  reviewAnalyses: [],
  reviewProgress: null,
  reviewMode: 'quick',
  reviewDataMode: null,
  reviewRequested: false,
  selectedMove: 0,
  variation: null,
  llmStreaming: null,
  llmGameResult: null,
  moveComments: {},
  deepseekKeyMasked: null,
  settingsLoaded: false,

  setHover: (p) => set({ hover: p }),

  applyServerMessage: (msg) => {
    switch (msg.type) {
      case 'game.state': {
        const prevPhase = get().gameState?.phase
        set({
          gameState: msg.state,
          board: replayBoard(msg.state.config, msg.state.moves),
          pendingPlayPoint: null, // 落子已被接受
          // 离开 scoring（resume/新局）即清空点目快照；计算中加载态随 engineThinking
          ...(msg.state.phase === 'scoring'
            ? { scoringLoading: msg.state.engineThinking }
            : { scoringResult: null, scoringLoading: false }),
          // 离开 review（新对局）即清空复盘状态与 LLM 讲解状态
          ...(prevPhase === 'review' && msg.state.phase !== 'review'
            ? {
                reviewAnalyses: [],
                reviewProgress: null,
                reviewDataMode: null,
                reviewRequested: false,
                selectedMove: 0,
                variation: null,
                llmStreaming: null,
                llmGameResult: null,
                moveComments: {},
              }
            : {}),
        })
        break
      }
      case 'scoring.result': {
        const size = get().gameState?.config.boardSize
        set({
          scoringResult: {
            ...msg.result,
            ownership: size ? ownershipToFloat32(msg.result.ownership, size) : new Float32Array(0),
          },
          scoringLoading: false,
        })
        break
      }
      case 'review.data': {
        const { reviewAnalyses } = get()
        const merged = [...reviewAnalyses]
        for (const a of msg.moves) merged[a.moveNumber] = a
        // Before 归一化：Before[t] = After[t-1]（t=0 取自身 After）。批乱序到达时
        // 跨批占位值在邻接局面到达后重算修正
        const normalized = merged.map((a, t) =>
          a && t === 0 ? { ...a, winrateFromBlackBefore: a.winrateFromBlackAfter } : a,
        )
        for (let t = 1; t < normalized.length; t++) {
          const prev = normalized[t - 1]
          const cur = normalized[t]
          if (cur && prev) normalized[t] = { ...cur, winrateFromBlackBefore: prev.winrateFromBlackAfter }
        }
        set({ reviewAnalyses: normalized, reviewRequested: false }) // 首批数据到达：请求已受理
        break
      }
      case 'review.progress': {
        set({ reviewProgress: { done: msg.done, total: msg.total }, reviewRequested: false })
        break
      }
      case 'review.comments': {
        // 逐手点评补发（重连/连接时随复盘快照；M7 审查 C1）：合并入 moveComments
        set({ moveComments: { ...get().moveComments, ...msg.moveComments } })
        break
      }
      case 'variation.data': {
        const v = get().variation
        // 无请求状态（旧响应/离开 review 后）或非最新请求（序号不匹配/同序号已接受过）→ 丢弃
        if (!v || v.seq !== variationSeq || variationAcceptedSeq === v.seq) break
        variationAcceptedSeq = v.seq
        set({ variation: { ...v, candidates: msg.candidates } })
        break
      }
      case 'llm.token': {
        const s = get().llmStreaming
        if (s && (s.id === null || s.id === msg.id)) {
          set({ llmStreaming: { ...s, id: msg.id, text: s.text + msg.delta } })
        }
        break
      }
      case 'llm.done': {
        const s = get().llmStreaming
        if (!s || (s.id !== null && s.id !== msg.id)) break // 旧流/无请求状态：忽略
        if (s.scope === 'game') {
          set({
            llmStreaming: null,
            llmGameResult: {
              text: msg.fullText,
              parsed: parseGameCommentary(msg.fullText, get().gameState?.moves.length ?? 0),
            },
          })
        } else {
          const n = s.moveNumber
          set({
            llmStreaming: null,
            ...(typeof n === 'number' ? { moveComments: { ...get().moveComments, [n]: msg.fullText } } : {}),
          })
        }
        break
      }
      case 'engine.move': {
        const current = get().gameState
        set({
          lastEngineMove: msg,
          gameState: current ? { ...current, engineThinking: false } : current,
        })
        break
      }
      case 'error': {
        const point = get().pendingPlayPoint
        set({
          lastError: { code: msg.code, message: msg.message },
          pendingPlayPoint: null,
          ...(msg.code === 'scoring_failed' ? { scoringLoading: false } : {}),
          ...(msg.code === 'review_failed'
            ? { reviewProgress: null, reviewAnalyses: [], reviewRequested: false }
            : {}),
          // M10：复盘请求被拒（相位不符/进行中）→ 启动态清除，按钮恢复可点
          ...(msg.code === 'wrong_phase' || msg.code === 'review_in_progress'
            ? { reviewRequested: false }
            : {}),
          ...(LLM_ERROR_CODES.has(msg.code) ? { llmStreaming: null } : {}),
        })
        if (msg.code === 'illegal_move' && point) {
          if (flashTimer) clearTimeout(flashTimer)
          set({ forbiddenFlash: point })
          flashTimer = setTimeout(() => {
            flashTimer = null
            set({ forbiddenFlash: null })
          }, 300)
        }
        break
      }
      default:
        break // llm.* 由后续里程碑消费
    }
  },

  send: (msg) => {
    if (msg.type === 'move.play') set({ pendingPlayPoint: msg.point })
    wsSend(msg)
  },

  toggleDead: (point) => {
    wsSend({ type: 'scoring.toggleDead', point })
  },

  requestReview: (mode) => {
    // 重新分析：先清旧数据（服务端会重新全量分批广播），分析中断态一并清除
    const { lastError, reviewMode } = get()
    const used = mode ?? reviewMode
    set({
      reviewAnalyses: [],
      reviewProgress: null,
      reviewDataMode: used, // 结果区标注本次分析档位
      reviewRequested: true, // 首批 data/progress 到达前隐藏按钮（M6 残留 2）
      ...(lastError?.code === 'review_failed' ? { lastError: null } : {}),
    })
    wsSend({ type: 'review.request', mode: used })
  },

  setReviewMode: (mode) => set({ reviewMode: mode }),

  requestVariation: (path) => {
    const seq = ++variationSeq
    set({ variation: { path, candidates: [], appliedCandidateIndex: null, seq } })
    wsSend({ type: 'variation.request', moves: path })
  },

  selectMove: (n) => {
    const v = get().variation
    set({
      selectedMove: n,
      // 离开变着节点（path.length=终局面）即收起虚子
      ...(v && n !== v.path.length ? { variation: { ...v, appliedCandidateIndex: null } } : {}),
    })
  },

  applyVariationCandidate: (index) => {
    const v = get().variation
    if (!v) return
    set({ variation: { ...v, appliedCandidateIndex: index } })
  },

  clearVariation: () => set({ variation: null }),

  requestLlmCommentary: (scope) => {
    const n = get().selectedMove
    // M7 审查 I1：新请求取代旧讲解错误（失败→重试成功后结果不再被旧错误遮挡）
    const { lastError } = get()
    set({
      llmStreaming: { id: null, scope, text: '', moveNumber: scope === 'move' ? n : undefined },
      ...(lastError && LLM_ERROR_CODES.has(lastError.code) ? { lastError: null } : {}),
    })
    wsSend({ type: 'llm.commentary', scope, ...(scope === 'move' ? { moveNumber: n } : {}) })
  },

  requestNewGame: () => {
    wsSend({ type: 'game.new' })
  },

  handleWsStatus: (status) => {
    // 重连成功：旧讲解流的 token/done 已随断线丢失，清流防 spinner 常驻（M-2）
    set({ wsStatus: status, ...(status === 'open' ? { llmStreaming: null } : {}) })
  },

  loadSettings: async () => {
    try {
      const res = await fetch('/api/settings')
      const body = (await res.json()) as { deepseekApiKeyMasked?: unknown }
      set({
        deepseekKeyMasked: typeof body.deepseekApiKeyMasked === 'string' ? body.deepseekApiKeyMasked : null,
        settingsLoaded: true,
      })
    } catch {
      set({ settingsLoaded: true })
    }
  },

  saveSettingsKey: async (key) => {
    try {
      const res = await fetch('/api/settings', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ deepseekApiKey: key }),
      })
      const body = (await res.json()) as { deepseekApiKeyMasked?: unknown; error?: unknown }
      if (!res.ok) return { ok: false, error: typeof body.error === 'string' ? body.error : '保存失败' }
      set({
        deepseekKeyMasked: typeof body.deepseekApiKeyMasked === 'string' ? body.deepseekApiKeyMasked : null,
        settingsLoaded: true,
      })
      return { ok: true }
    } catch {
      return { ok: false, error: '网络错误，保存失败' }
    }
  },
}))
