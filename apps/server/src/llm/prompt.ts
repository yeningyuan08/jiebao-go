import { pointToLabel } from '@jiebao/shared'
import type { Color, Move, MoveAnalysis, Point, Ruleset } from '@jiebao/shared'

/** 关键处筛选：KataGo 首选与本手胜率差阈值（3 个百分点） */
const KEY_MOVE_WINRATE_GAP = 0.03
/** 本手讲解的后续走向手数上限（控制 prompt 体积） */
const NEXT_MOVES_LIMIT = 5
/** 变着候选上限（首选之外） */
const EXTRA_CANDIDATES_LIMIT = 3

/** 黑视角胜率 → 四舍五入百分比字符串 */
function pct(w: number): string {
  return `${Math.round(w * 100)}%`
}

/** 黑视角目差 → 一位小数文案（黑好/白好/均势） */
function leadText(lead: number): string {
  if (lead > 0) return `黑好 ${lead.toFixed(1)} 目`
  if (lead < 0) return `白好 ${(-lead).toFixed(1)} 目`
  return '均势'
}

/** 坐标 → "Q16" 样式标签（pass 为虚手） */
function coordLabel(p: Point | null, size: number): string {
  if (!p) return '虚手'
  const l = pointToLabel(p, size)
  return `${l.h}${l.v}`
}

function colorText(c: Color): string {
  return c === 'B' ? '黑' : '白'
}

function rulesText(r: Ruleset): string {
  return r === 'chinese' ? '中国规则' : '日本规则'
}

/** 对局信息公共段（讲解数据一律黑视角 + config.komi 原值，M5 口径；贴目单位随规则） */
function gameInfoLines(info: {
  boardSize: number
  rules: Ruleset
  komi: number
  playerColor: Color
}): string[] {
  return [
    `- 棋盘大小：${info.boardSize} 路`,
    `- 规则：${rulesText(info.rules)}`,
    `- 贴 ${info.komi} ${info.rules === 'chinese' ? '子' : '目'}`,
    `- 人类执子：${colorText(info.playerColor)}`,
  ]
}

/**
 * 洁宝人设 + 反幻觉铁律（逐字落实简报）：职业九段「洁宝」，风趣谦和，向业余
 * 5 级–5 段棋手复盘；先总评、再关键处、最后逐手点评；只依据喂入数据讲解、
 * 数字只引用数据中出现的、只论棋不评判棋手、对 AI 推荐保持谦逊、全程中文 Markdown。
 */
export function buildSystemPrompt(): string {
  return [
    '你是「洁宝」，一名职业九段围棋棋手，风趣谦和，面向业余 5 级到 5 段的棋手复盘讲解。',
    '',
    '讲解结构：先总评，再关键处，最后逐手点评。',
    '',
    '铁律：',
    '1. 只依据喂入的棋谱与引擎数据讲解，绝不编造棋谱或数据中不存在的内容。',
    '2. 胜率与目数只引用数据中出现的数字；以上数据以外的数字不得出现在讲解中。',
    '3. 只论棋，不评判棋手。',
    '4. 对 AI 推荐保持谦逊（AI 意见仅供参考，并非绝对真理）。',
    '5. 全程使用中文，输出使用 Markdown 格式。',
  ].join('\n')
}

/** 单行逐手数据（黑视角归一化后的数字原样喂入，不派生新数字） */
function moveDataLine(analysis: MoveAnalysis, size: number): string {
  const { moveNumber, move, winrateFromBlackBefore, winrateFromBlackAfter, scoreLead, topMoves } = analysis
  if (!move) return '' // 初始局面（moveNumber=0）不在此渲染（调用方已过滤，防御）
  const head = `第 ${moveNumber} 手（${colorText(move.color)} ${coordLabel(move.point, size)}）`
  const winrate = `黑胜率 ${pct(winrateFromBlackBefore)} → ${pct(winrateFromBlackAfter)}`
  const lead = leadText(scoreLead)
  if (topMoves.length === 0) return `- ${head}：${winrate}，${lead}；无候选`
  const best = topMoves[0]!
  return (
    `- ${head}：${winrate}，${lead}；` +
    `KataGo 首选 ${coordLabel(best.move.point, size)}（黑胜率 ${pct(best.winrateFromBlack)}）`
  )
}

/** 关键处筛选：首选与本手坐标不同 且 胜率差 ≥3 个百分点（move 非空守卫作为类型谓词） */
function isKeyMove(analysis: MoveAnalysis): analysis is MoveAnalysis & { move: Move } {
  if (analysis.moveNumber < 1 || !analysis.move) return false
  const best = analysis.topMoves[0]
  if (!best) return false
  const played = analysis.move
  const samePoint =
    played.point === best.move.point ||
    (played.point !== null && best.move.point !== null && played.point.x === best.move.point.x && played.point.y === best.move.point.y)
  if (samePoint) return false
  return Math.abs(best.winrateFromBlack - analysis.winrateFromBlackAfter) >= KEY_MOVE_WINRATE_GAP
}

/** 全盘 user prompt：对局信息 + 逐手数据 + 关键处 + JSON 输出要求 */
export function buildGamePrompt(info: {
  boardSize: number
  rules: Ruleset
  komi: number
  playerColor: Color
  /** 点目结果文案（有则附） */
  result?: string
  analyses: MoveAnalysis[]
}): string {
  const lines: string[] = ['对局信息：', ...gameInfoLines(info)]
  if (info.result) lines.push(`- 点目结果：${info.result}`)
  lines.push('')
  lines.push('逐手数据（黑视角：胜率为黑方胜率；目差为正表示黑好）：')
  for (const a of info.analyses) {
    if (a.moveNumber < 1 || !a.move) continue // 初始局面（第 0 手）无实战手，不列入
    lines.push(moveDataLine(a, info.boardSize))
  }

  const keyMoves = info.analyses.filter(isKeyMove)
  if (keyMoves.length > 0) {
    lines.push('')
    lines.push(`关键处（实战与 KataGo 首选差异 ≥ ${Math.round(KEY_MOVE_WINRATE_GAP * 100)}% 的手）：`)
    for (const a of keyMoves) {
      const best = a.topMoves[0]!
      lines.push(
        `- 第 ${a.moveNumber} 手：实战 ${coordLabel(a.move.point, info.boardSize)} 后黑胜率 ${pct(a.winrateFromBlackAfter)}；` +
          `KataGo 首选 ${coordLabel(best.move.point, info.boardSize)}（黑胜率 ${pct(best.winrateFromBlack)}）`,
      )
    }
  }

  lines.push('')
  lines.push('请基于以上数据输出讲解，要求：')
  lines.push('1. 输出一个 JSON 对象（不要用 Markdown 代码块包裹），结构为：')
  lines.push('{"summary": "全局总评", "turningPoints": [{"moveNumber": 1, "reason": "……"}], "moveComments": [{"moveNumber": 1, "comment": "……"}]}')
  lines.push('2. summary 为全局总评；turningPoints 列出关键胜负处（moveNumber 为手数）；moveComments 为逐手点评（可只点评重要手）。')
  lines.push('3. 铁律提醒：胜率与目数只引用以上数据中出现的数字，以上数据以外的数字不得出现在讲解中。')
  return lines.join('\n')
}

/** 本手 user prompt：聚焦该手（前后胜率、AI 首选、变着候选）+ 后续走向，要求 3-6 句纯文本 */
export function buildMovePrompt(info: {
  boardSize: number
  rules: Ruleset
  komi: number
  playerColor: Color
  moveNumber: number
  move: Move
  analysis: MoveAnalysis
  /** 后续几手走向（有则附，最多 NEXT_MOVES_LIMIT 手） */
  nextAnalyses: MoveAnalysis[]
}): string {
  const { moveNumber, move, analysis } = info
  const lines: string[] = ['对局信息：', ...gameInfoLines(info), '']
  lines.push(`本手数据（第 ${moveNumber} 手，${colorText(move.color)} ${coordLabel(move.point, info.boardSize)}）：`)
  lines.push(`- 落子前黑胜率 ${pct(analysis.winrateFromBlackBefore)}`)
  lines.push(`- 落子后黑胜率 ${pct(analysis.winrateFromBlackAfter)}`)
  lines.push(`- ${leadText(analysis.scoreLead)}（黑视角目差）`)
  if (analysis.topMoves.length === 0) {
    lines.push('- 无候选')
  } else {
    const best = analysis.topMoves[0]!
    lines.push(`- KataGo 首选：${coordLabel(best.move.point, info.boardSize)}（黑胜率 ${pct(best.winrateFromBlack)}）`)
    const extra = analysis.topMoves.slice(1, 1 + EXTRA_CANDIDATES_LIMIT)
    if (extra.length > 0) {
      lines.push(`- 其他候选：${extra.map((t) => `${coordLabel(t.move.point, info.boardSize)}（黑胜率 ${pct(t.winrateFromBlack)}）`).join('、')}`)
    }
  }

  const next = info.nextAnalyses
    .filter((a): a is MoveAnalysis & { move: Move } => a.moveNumber > moveNumber && a.move !== null)
    .slice(0, NEXT_MOVES_LIMIT)
  if (next.length > 0) {
    lines.push('')
    lines.push('后续走向：')
    for (const a of next) {
      lines.push(`- 第 ${a.moveNumber} 手（${colorText(a.move.color)} ${coordLabel(a.move.point, info.boardSize)}）：落子后黑胜率 ${pct(a.winrateFromBlackAfter)}`)
    }
  }

  lines.push('')
  lines.push(`请点评第 ${moveNumber} 手，用 3-6 句自然语言输出，纯文本即可（不要 JSON、不要 Markdown 代码块）。`)
  lines.push('铁律提醒：只依据以上数据讲解；胜率与目数只引用以上数据中出现的数字，以上数据以外的数字不得出现在讲解中。')
  return lines.join('\n')
}
