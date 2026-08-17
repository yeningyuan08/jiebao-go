import { useState } from 'react'
import { useGameStore } from '../state/store'

/**
 * DeepSeek API Key 设置对话框：输入 → POST /api/settings → 掩码回显（GET 返回值口径）。
 * 说明文案：key 仅存本机 data/settings.json。留空保存即清除。不做「测试连接」（YAGNI，M8 再说）。
 */
export function SettingsDialog({ onClose }: { onClose: () => void }) {
  const deepseekKeyMasked = useGameStore((s) => s.deepseekKeyMasked)
  const saveSettingsKey = useGameStore((s) => s.saveSettingsKey)
  const [input, setInput] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const save = async () => {
    setBusy(true)
    setError(null)
    const result = await saveSettingsKey(input)
    setBusy(false)
    if (!result.ok) {
      setError(result.error ?? '保存失败')
      return
    }
    setInput('')
  }

  return (
    <div className="settings-overlay" onClick={onClose}>
      <div className="settings-dialog" onClick={(e) => e.stopPropagation()}>
        <h3>设置</h3>
        <div className="settings-field">
          <label htmlFor="deepseek-key">DeepSeek API Key</label>
          <input
            id="deepseek-key"
            type="password"
            autoComplete="off"
            value={input}
            placeholder={deepseekKeyMasked ? `已配置（${deepseekKeyMasked}）` : 'sk-…'}
            onChange={(e) => setInput(e.target.value)}
          />
          <p className="settings-hint">
            密钥仅保存在本机 data/settings.json 文件，用于调用 DeepSeek 官方 API，不会发送到其他服务器。
          </p>
          {deepseekKeyMasked && !input && (
            <p className="settings-masked">当前已配置：{deepseekKeyMasked}。输入新 key 保存可替换；留空保存可清除。</p>
          )}
        </div>
        {error && <p className="setup-error">{error}</p>}
        <div className="game-actions">
          <button className="btn primary" disabled={busy} onClick={() => void save()}>
            保存
          </button>
          <button className="btn" onClick={onClose}>
            关闭
          </button>
        </div>
      </div>
    </div>
  )
}
