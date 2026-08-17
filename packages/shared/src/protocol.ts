import type { ScoreResult } from './scoring.js'
import type { Color, Difficulty, GameConfig, Move, Phase, Point } from './types.js'
import type { MoveAnalysis } from './game-tree.js'

/** 客户端 → 服务端 WS 消息 */
export type ClientMessage =
  | { type: 'game.create'; config: GameConfig }
  /** 放弃当前对局返回开局设置（任意 phase；服务端复位回 setup 不建新局） */
  | { type: 'game.new' }
  | { type: 'move.play'; point: Point }
  | { type: 'move.pass' }
  | { type: 'move.undo' }
  /** 用户触发终局计算 */
  | { type: 'game.finish' }
  /** 点目后继续下 */
  | { type: 'game.resume' }
  | { type: 'scoring.toggleDead'; point: Point }
  /** mode 缺省 = 'full'（旧实现收不到 mode 即按 full，向后兼容） */
  | { type: 'review.request'; mode?: 'quick' | 'full' }
  | { type: 'variation.request'; moves: Move[] }
  | { type: 'llm.commentary'; scope: 'game' | 'move'; moveNumber?: number }

/** 服务端 → 客户端 WS 消息 */
export type ServerMessage =
  | { type: 'game.state'; state: GameState }
  | {
      type: 'engine.move'
      move: Move
      winrateFromBlack: number
      /** 引擎自评目差（黑方视角，负=黑落后；服务端已归一化，客户端直接展示） */
      scoreLead: number
      visits: number
      pv: Move[]
      latencyMs: number
    }
  | { type: 'scoring.result'; result: ScoringResult }
  | { type: 'review.data'; moves: MoveAnalysis[] }
  | { type: 'review.progress'; done: number; total: number }
  /** 逐手点评补发（重连/连接时随复盘快照推送；键 = 手数） */
  | { type: 'review.comments'; moveComments: Record<number, string> }
  | { type: 'variation.data'; candidates: MoveAnalysis['topMoves']; partial: boolean }
  | { type: 'llm.token'; id: string; delta: string }
  | { type: 'llm.done'; id: string; fullText: string }
  | { type: 'error'; code: string; message: string }

export interface GameState {
  phase: Phase
  config: GameConfig
  /** 主谱（含 pass） */
  moves: Move[]
  captures: { B: number; W: number }
  turn: Color
  lastMove: Move | null
  engineThinking: boolean
  /** 双方连续 pass（不自动终局，仅提示） */
  bothPassed: boolean
  /** 入门档本局棋风（洁宝人格标签），其余难度 null */
  engineStyle?: string | null
}

export interface ScoringResult {
  ownership: Float32Array
  dead: Point[]
  chinese: ScoreResult
  japanese: ScoreResult
  engineScoreLead: number
  /** 与引擎自评差 >3.5 点时 true（UI 黄色警示；阈值 M8 放宽 3→3.5） */
  discrepancy: boolean
}

export const DIFFICULTIES: Record<Exclude<Difficulty, 'custom'>, { label: string; maxVisits: number }> = {
  // 入门档乱战模式：2 是 KataGo 1.17.2 实测最低可用值（1 visit 返回空 moveInfos），
  // 「温度/恶手/风格」由服务端软抽样实现（见 game-session BEGINNER_PERSONAS）
  beginner: { label: '入门', maxVisits: 2 },
  amateur: { label: '业余', maxVisits: 15 },
  pro: { label: '职业', maxVisits: 50 },
  strongest: { label: '最强', maxVisits: 150 },
}
