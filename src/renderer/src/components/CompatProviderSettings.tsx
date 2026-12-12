// Settings for MiniMax (an API key) and a self-hosted Qwen server (its address, an optional key and
// the model it serves). Keys are encrypted and kept in the main process, like the other providers.
import { useEffect, useState } from 'react'
import { NVIDIA_CHAT_MODELS } from '../../../../shared/modelCatalog'

type CompatProvider = 'minimax' | 'qwen' | 'nvidia'

interface Props {
  provider: CompatProvider
  RevealableApiKey: (props: { reveal: () => Promise<string | null>; onRemove: () => void }) => JSX.Element
}

export default function CompatProviderSettings({ provider, RevealableApiKey }: Props): JSX.Element {
  const [hasKey, setHasKey] = useState(false)
  const [key, setKey] = useState('')
  const [model, setModel] = useState('')
  const [baseUrl, setBaseUrl] = useState('')
  const [status, setStatus] = useState<{ ok: boolean; text: string } | null>(null)
  const [serverModels, setServerModels] = useState<string[]>([])

  useEffect(() => {
    void window.api.settings.getCompatConfig(provider).then((c) => {
      setHasKey(c.hasKey)
      setModel(c.model)
      setBaseUrl(c.baseUrl)
    })
  }, [provider])

  const save = async (patch: { key?: string | null; model?: string; baseUrl?: string }): Promise<void> => {
    await window.api.settings.setCompatConfig(provider, patch)
    const c = await window.api.settings.getCompatConfig(provider)
    setHasKey(c.hasKey)
  }

  const check = async (): Promise<void> => {
    setStatus({ ok: true, text: 'Checking…' })
    if (provider === 'minimax') {
      const r = await window.api.compat.checkMinimax()
      setStatus(r.ok ? { ok: true, text: 'Key works.' } : { ok: false, text: r.error ?? 'The check failed.' })
    } else if (provider === 'nvidia') {
      const r = await window.api.compat.checkNvidia()
      setStatus(
        r.ok ? { ok: true, text: 'Key works, and the model accepted the effort setting.' } : { ok: false, text: r.error ?? 'The check failed.' }
      )
    } else {
      const r = await window.api.compat.listQwenModels()
      setServerModels(r.models)
      if (r.ok && r.models.length && !r.models.includes(model)) {
        setModel(r.models[0])
        await save({ model: r.models[0] })
      }
      setStatus(r.ok ? { ok: true, text: `Server works — serving ${r.models.join(', ') || 'no models'}.` } : { ok: false, text: r.error ?? 'The check failed.' })
    }
  }

  const keyLabel =
    provider === 'minimax' ? 'MiniMax API Key' : provider === 'nvidia' ? 'NVIDIA API Key' : 'API Key (if your server needs one)'

  return (
    <>
      {provider === 'qwen' && (
        <div className="settings-field">
          <label>Server address</label>
          <input
            value={baseUrl}
            placeholder="http://localhost:8000/v1"
            onChange={(e) => setBaseUrl(e.target.value)}
            onBlur={() => void save({ baseUrl })}
          />
          <div className="description">
            An OpenAI-compatible server running Qwen3.8-27B, for example <code>vllm serve Qwen/Qwen3.8-27B</code> or SGLang.
            Qwen3.8-27B needs a capable GPU; check the model card for memory requirements. For Edit and Auto mode, start the
            server with tool calling turned on. The hosted Qwen Cloud API isn&apos;t available yet.
          </div>
        </div>
      )}

      <div className="settings-field">
        <label>{keyLabel}</label>
        {hasKey ? (
          <RevealableApiKey reveal={() => window.api.settings.revealCompatKey(provider)} onRemove={() => void save({ key: null })} />
        ) : (
          <div style={{ display: 'flex', gap: 8 }}>
            <input
              type="password"
              placeholder={provider === 'minimax' ? 'MiniMax API key' : provider === 'nvidia' ? 'nvapi-…' : 'Optional'}
              value={key}
              onChange={(e) => setKey(e.target.value)}
            />
            <button
              className="btn"
              disabled={!key.trim()}
              onClick={() => {
                void save({ key: key.trim() })
                setKey('')
              }}
            >
              Save
            </button>
          </div>
        )}
        <div className="description">
          Stored locally, encrypted with your OS keychain. Sent only to{' '}
          {provider === 'minimax' ? 'api.minimax.io' : provider === 'nvidia' ? 'integrate.api.nvidia.com' : 'the server address above'}.
          {provider === 'minimax' && ' Uses your MiniMax account’s pricing and limits.'}
          {provider === 'nvidia' && (
            <>
              {' '}
              Free with an NVIDIA Developer account: sign in at build.nvidia.com, open API Keys, and create a key (it starts
              with nvapi-). Free use is rate-limited (about 40 requests a minute) and meant for development and testing.
            </>
          )}
        </div>
      </div>

      <div className="settings-field">
        <label>Model</label>
        {provider === 'nvidia' ? (
          <select
            value={model}
            onChange={(e) => {
              setModel(e.target.value)
              void save({ model: e.target.value })
            }}
          >
            {[...new Set([model, ...NVIDIA_CHAT_MODELS])].filter(Boolean).map((m) => (
              <option key={m} value={m}>
                {m}
              </option>
            ))}
          </select>
        ) : provider === 'minimax' ? (
          <select
            value={model}
            onChange={(e) => {
              setModel(e.target.value)
              void save({ model: e.target.value })
            }}
          >
            <option value="MiniMax-M3.1-Flash">MiniMax-M3.1-Flash</option>
            <option value="MiniMax-M3">MiniMax-M3</option>
          </select>
        ) : serverModels.length > 0 ? (
          <select
            value={model}
            onChange={(e) => {
              setModel(e.target.value)
              void save({ model: e.target.value })
            }}
          >
            {serverModels.map((m) => (
              <option key={m} value={m}>
                {m}
              </option>
            ))}
          </select>
        ) : (
          <input value={model} onChange={(e) => setModel(e.target.value)} onBlur={() => void save({ model })} />
        )}
        <div className="description">
          {provider === 'nvidia'
            ? 'Kimi K3.1 Pro (Moonshot AI) is the strongest open-weights model on the Artificial Analysis Intelligence Index. It always reasons; effort is Low, High or Max. Its reasoning is never shown or saved.'
            : provider === 'minimax'
            ? 'M3.1-Flash always thinks before answering; choose Low effort for quick replies. Its reasoning is never shown or saved.'
            : 'Effort control (Low, Medium, Extra High) applies to the exact ID Qwen/Qwen3.8-27B. Any other name is treated as unverified, so no effort setting is sent.'}
        </div>
      </div>

      <div className="settings-field">
        <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
          <button className="btn-secondary btn" onClick={() => void check()}>
            {provider === 'qwen' ? 'Check server' : 'Check key'}
          </button>
          {status && <span style={{ color: status.ok ? 'var(--success)' : 'var(--danger)' }}>{status.text}</span>}
        </div>
      </div>
    </>
  )
}
