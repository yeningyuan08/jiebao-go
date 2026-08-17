import { useCallback, useMemo, useRef, useState } from 'react'
import { Board, DIFFICULTIES, firstPlayerFor, isLegalSetupPlacement } from '@jiebao/shared'
import type { Color, Difficulty, Point, Ruleset } from '@jiebao/shared'
import { BoardView } from '../board/BoardView'
import type { BoardSize } from '../board/overlays'
import { useGameStore } from '../state/store'

type EngineLevel = Exclude<Difficulty, 'custom'>

interface PlacedStone {
  color: Color
  point: Point
}

/**
 * 让子标准摆位表（x,y 0 起，黑子；key = 让子数，按简报定义自 2 子起）。
 * 19 路：2 (15,3)(3,15) → 3 +(15,15) → 4 +(3,3) → 5 +(9,9) → 6 +(3,9)(15,9)
 *        → 7 +(9,3)(9,15) → 8 八星 → 9 八星+天元；
 * 13 路：四角→天元→四边中点；9 路：2-5 子标准位。
 */
const HANDICAP_STONES: Record<BoardSize, Record<number, Point[]>> = {
  9: {
    2: [{ x: 6, y: 2 }, { x: 2, y: 6 }],
    3: [{ x: 6, y: 2 }, { x: 2, y: 6 }, { x: 6, y: 6 }],
    4: [{ x: 6, y: 2 }, { x: 2, y: 6 }, { x: 6, y: 6 }, { x: 2, y: 2 }],
    5: [{ x: 6, y: 2 }, { x: 2, y: 6 }, { x: 6, y: 6 }, { x: 2, y: 2 }, { x: 4, y: 4 }],
  },
  13: {
    2: [{ x: 9, y: 3 }, { x: 3, y: 9 }],
    3: [{ x: 9, y: 3 }, { x: 3, y: 9 }, { x: 9, y: 9 }],
    4: [{ x: 9, y: 3 }, { x: 3, y: 9 }, { x: 9, y: 9 }, { x: 3, y: 3 }],
    5: [{ x: 9, y: 3 }, { x: 3, y: 9 }, { x: 9, y: 9 }, { x: 3, y: 3 }, { x: 6, y: 6 }],
    6: [{ x: 9, y: 3 }, { x: 3, y: 9 }, { x: 9, y: 9 }, { x: 3, y: 3 }, { x: 6, y: 6 }, { x: 6, y: 3 }],
    7: [{ x: 9, y: 3 }, { x: 3, y: 9 }, { x: 9, y: 9 }, { x: 3, y: 3 }, { x: 6, y: 6 }, { x: 6, y: 3 }, { x: 3, y: 6 }],
    8: [{ x: 9, y: 3 }, { x: 3, y: 9 }, { x: 9, y: 9 }, { x: 3, y: 3 }, { x: 6, y: 6 }, { x: 6, y: 3 }, { x: 3, y: 6 }, { x: 9, y: 6 }],
    9: [{ x: 9, y: 3 }, { x: 3, y: 9 }, { x: 9, y: 9 }, { x: 3, y: 3 }, { x: 6, y: 6 }, { x: 6, y: 3 }, { x: 3, y: 6 }, { x: 9, y: 6 }, { x: 6, y: 9 }],
  },
  19: {
    2: [{ x: 15, y: 3 }, { x: 3, y: 15 }],
    3: [{ x: 15, y: 3 }, { x: 3, y: 15 }, { x: 15, y: 15 }],
    4: [{ x: 15, y: 3 }, { x: 3, y: 15 }, { x: 15, y: 15 }, { x: 3, y: 3 }],
    5: [{ x: 15, y: 3 }, { x: 3, y: 15 }, { x: 15, y: 15 }, { x: 3, y: 3 }, { x: 9, y: 9 }],
    6: [{ x: 15, y: 3 }, { x: 3, y: 15 }, { x: 15, y: 15 }, { x: 3, y: 3 }, { x: 9, y: 9 }, { x: 3, y: 9 }, { x: 15, y: 9 }],
    7: [{ x: 15, y: 3 }, { x: 3, y: 15 }, { x: 15, y: 15 }, { x: 3, y: 3 }, { x: 9, y: 9 }, { x: 3, y: 9 }, { x: 15, y: 9 }, { x: 9, y: 3 }, { x: 9, y: 15 }],
    8: [{ x: 15, y: 3 }, { x: 3, y: 15 }, { x: 15, y: 15 }, { x: 3, y: 3 }, { x: 3, y: 9 }, { x: 15, y: 9 }, { x: 9, y: 3 }, { x: 9, y: 15 }],
    9: [{ x: 15, y: 3 }, { x: 3, y: 15 }, { x: 15, y: 15 }, { x: 3, y: 3 }, { x: 9, y: 9 }, { x: 3, y: 9 }, { x: 15, y: 9 }, { x: 9, y: 3 }, { x: 9, y: 15 }],
  },
}

/** 让子数可选项：0（自由摆子）+ 表内档位 */
function handicapOptions(size: BoardSize): number[] {
  return [0, ...Object.keys(HANDICAP_STONES[size]).map(Number)]
}

const KOMI_DEFAULT: Record<Ruleset, number> = { chinese: 7.5, japanese: 6.5 }

const SIZES: BoardSize[] = [9, 13, 19]
const COLORS: Color[] = ['B', 'W']

/** 引用稳定空常量（保 BoardView 各层 memo 生效） */
const EMPTY_DEAD: Set<string> = new Set()
const EMPTY_GHOSTS: Array<{ point: Point; color: Color; opacity: number }> = []
const EMPTY_SUGGESTIONS: Point[] = []

/** 开局设置面板：大小/规则/执子/难度/让子 + 摆子编辑器 */
export function SetupPanel() {
  const send = useGameStore((s) => s.send)
  // M4 审查 Minor 转交 3：setup 阶段服务端错误（如 engine_not_ready）对用户可见
  const lastError = useGameStore((s) => s.lastError)

  const [boardSize, setBoardSize] = useState<BoardSize>(19)
  const [rules, setRules] = useState<Ruleset>('chinese')
  const [komi, setKomi] = useState<number>(KOMI_DEFAULT.chinese)
  const [playerColor, setPlayerColor] = useState<Color>('B')
  const [engineLevel, setEngineLevel] = useState<EngineLevel>('beginner')
  const [handicap, setHandicap] = useState(0)
  const [stones, setStones] = useState<PlacedStone[]>([])
  const [placeColor, setPlaceColor] = useState<Color>('B')
  const [placementError, setPlacementError] = useState<string | null>(null)
  const [hover, setHover] = useState<Point | null>(null)

  const board = useMemo(() => Board.fromStones(boardSize, stones), [boardSize, stones])
  const handicapChoices = handicapOptions(boardSize)

  const changeSize = useCallback(
    (s: BoardSize) => {
      setBoardSize(s)
      // 换盘路时让子位按新棋盘重新生成；无对应档位则退回 0 并清空
      const entry = handicap > 0 ? HANDICAP_STONES[s][handicap] : undefined
      if (entry) setStones(entry.map((point) => ({ color: 'B', point })))
      else {
        setHandicap(0)
        setStones([])
      }
      setPlacementError(null)
    },
    [handicap],
  )

  const changeHandicap = useCallback(
    (n: number) => {
      setHandicap(n)
      if (n > 0) {
        // 让子局：让子恒为黑、人类执黑、引擎执白先行；用户后续可自由调整
        setStones(HANDICAP_STONES[boardSize][n]!.map((point) => ({ color: 'B', point })))
        setPlayerColor('B')
      }
      // 调回 0 保留当前摆子（让子数只是初始生成快捷方式）
      setPlacementError(null)
    },
    [boardSize],
  )

  const changeRules = useCallback((r: Ruleset) => {
    setRules(r)
    setKomi(KOMI_DEFAULT[r]) // 贴目随规则默认值，可手输
  }, [])

  // ref 同步当前摆子：同一渲染帧内的连续点击（快击）不丢更早的摆子
  const stonesRef = useRef(stones)
  stonesRef.current = stones

  const handlePointClick = useCallback(
    (p: Point) => {
      const current = stonesRef.current
      const existing = current.find((s) => s.point.x === p.x && s.point.y === p.y)
      if (existing) {
        const next = current.filter((s) => s !== existing)
        stonesRef.current = next
        setStones(next)
        setPlacementError(null)
        return
      }
      const color: Color = handicap > 0 ? 'B' : placeColor
      if (!isLegalSetupPlacement(Board.fromStones(boardSize, current), color, p)) {
        setPlacementError('此处不可摆子：会形成无气群')
        return
      }
      const next = [...current, { color, point: p }]
      stonesRef.current = next
      setStones(next)
      setPlacementError(null)
    },
    [boardSize, handicap, placeColor],
  )

  const start = () => {
    send({
      type: 'game.create',
      config: {
        boardSize,
        komi,
        rules,
        playerColor,
        engineLevel,
        initialStones: stones,
        firstPlayer: firstPlayerFor(playerColor, stones.length),
      },
    })
  }

  return (
    <div className="setup-panel">
      <div className="setup-board">
        <BoardView
          size={boardSize}
          board={board}
          phase="setup"
          lastMove={null}
          deadMarks={EMPTY_DEAD}
          ownership={null}
          ghostStones={EMPTY_GHOSTS}
          suggestionPoints={EMPTY_SUGGESTIONS}
          hover={hover}
          interactive
          coordLabels="letters"
          forbiddenFlash={null}
          onPointClick={handlePointClick}
          onPointHover={setHover}
        />
      </div>

      <form className="setup-form" onSubmit={(e) => e.preventDefault()}>
        <div className="setup-field">
          <label>棋盘大小</label>
          <div className="setup-group" role="group" aria-label="棋盘大小">
            {SIZES.map((s) => (
              <button
                key={s}
                type="button"
                className={boardSize === s ? 'btn active' : 'btn'}
                onClick={() => changeSize(s)}
              >
                {s} 路
              </button>
            ))}
          </div>
        </div>

        <div className="setup-field">
          <label>规则</label>
          <div className="setup-group" role="group" aria-label="规则">
            {(['chinese', 'japanese'] as Ruleset[]).map((r) => (
              <button
                key={r}
                type="button"
                className={rules === r ? 'btn active' : 'btn'}
                onClick={() => changeRules(r)}
              >
                {r === 'chinese' ? '中国规则' : '日本规则'}
              </button>
            ))}
          </div>
        </div>

        <div className="setup-field">
          <label htmlFor="setup-komi">贴目</label>
          <input
            id="setup-komi"
            type="number"
            step="0.5"
            value={komi}
            onChange={(e) => {
              const v = Number(e.target.value)
              if (Number.isFinite(v)) setKomi(v)
            }}
          />
        </div>

        <div className="setup-field">
          <label>执子</label>
          <div className="setup-group" role="group" aria-label="执子">
            {COLORS.map((c) => (
              <button
                key={c}
                type="button"
                className={playerColor === c ? 'btn active' : 'btn'}
                disabled={handicap > 0}
                onClick={() => setPlayerColor(c)}
              >
                {c === 'B' ? '黑' : '白'}
              </button>
            ))}
          </div>
          {handicap > 0 && <p className="setup-hint">让子局：让子恒为黑、人类执黑、洁宝执白先行</p>}
        </div>

        <div className="setup-field">
          <label htmlFor="setup-level">难度</label>
          <select
            id="setup-level"
            value={engineLevel}
            onChange={(e) => setEngineLevel(e.target.value as EngineLevel)}
          >
            {(Object.entries(DIFFICULTIES) as Array<[EngineLevel, { label: string }]>).map(([key, v]) => (
              <option key={key} value={key}>
                {v.label}
              </option>
            ))}
          </select>
        </div>

        <div className="setup-field">
          <label htmlFor="setup-handicap">让子数</label>
          <select
            id="setup-handicap"
            value={handicap}
            onChange={(e) => changeHandicap(Number(e.target.value))}
          >
            {handicapChoices.map((n) => (
              <option key={n} value={n}>
                {n === 0 ? '无（自由摆子）' : `${n} 子`}
              </option>
            ))}
          </select>
        </div>

        {handicap === 0 && (
          <div className="setup-field">
            <label>摆子颜色</label>
            <button
              type="button"
              className="btn"
              onClick={() => setPlaceColor(placeColor === 'B' ? 'W' : 'B')}
            >
              当前摆子：{placeColor === 'B' ? '黑' : '白'}
            </button>
            <p className="setup-hint">点击空点摆子、点击已有子移除；不轮替、不提子</p>
          </div>
        )}

        {placementError && <p className="setup-error">{placementError}</p>}
        {lastError && <p className="setup-error">{lastError.message}</p>}

        <button type="button" className="btn primary" onClick={start}>
          开始对局
        </button>
      </form>
    </div>
  )
}
