import { useEffect, useState } from 'react'
import { GamePanel } from './game/GamePanel'
import { SettingsDialog } from './settings/SettingsDialog'
import { useGameStore } from './state/store'
import { connect } from './ws/client'

const WS_STATUS_LABEL = {
  connecting: '连接中…',
  open: '已连接',
  closed: '重连中…',
} as const

function ConnectionStatus() {
  const wsStatus = useGameStore((s) => s.wsStatus)
  return <span className={`ws-status ws-${wsStatus}`}>{WS_STATUS_LABEL[wsStatus]}</span>
}

export default function App() {
  const [settingsOpen, setSettingsOpen] = useState(false)

  useEffect(() => {
    connect({
      onMessage: (msg) => useGameStore.getState().applyServerMessage(msg),
      onStatus: (status) => useGameStore.getState().handleWsStatus(status),
    })
    // 加载设置（DeepSeek key 掩码回显；讲解按钮据此禁用/引导）
    void useGameStore.getState().loadSettings()
  }, [])

  return (
    <div className="app">
      <header className="toolbar">
        <h1>洁宝 · 围棋 AI</h1>
        <ConnectionStatus />
        <button className="btn toolbar-settings" onClick={() => setSettingsOpen(true)}>
          设置
        </button>
      </header>
      <GamePanel />
      {settingsOpen && <SettingsDialog onClose={() => setSettingsOpen(false)} />}
    </div>
  )
}
