// Settings for MiniMax (an API key) and a self-hosted Qwen server (its address, an optional key and the model it serves).
import { useState } from 'react'
import { NVIDIA_CHAT_MODELS } from '../../shared/modelCatalog'
import { checkMinimaxKey, checkNvidiaKey, checkQwenServer, qwenBase } from './llm'
import type { Settings } from './types'

type Check = { ok: true; models: string[] } | { ok: false; error: string } | 'checking' | null

function CheckLine({ check, okText }: { check: Check; okText: (models: string[]) => string }): JSX.Element | null {
  if (!check) return null
  return (
    <span className={check === 'checking' ? 'field-hint' : check.ok ? 'field-hint ok' : 'setup-error'}>
      {check === 'checking' ? 'Checking…' : check.ok ? okText(check.models) : check.error}
    </span>
  )
}

function SecretInput({ value, placeholder, onChange }: { value: string; placeholder: string; onChange: (v: string) => void }): JSX.Element {
  const [visible, setVisible] = useState(false)
  return (
    <div className="field-row">
      <input
        type={visible ? 'text' : 'password'}
        value={value}
        placeholder={placeholder}
        spellCheck={false}
        autoComplete="off"
        onChange={(e) => onChange(e.target.value.trim())}
      />
      <button type="button" className="ghost-button" onClick={() => setVisible((v) => !v)}>
        {visible ? 'Hide' : 'Show'}
      </button>
    </div>
  )
}

export function MinimaxSection({ draft, update }: { draft: Settings; update: (patch: Partial<Settings>) => void }): JSX.Element {
  const [check, setCheck] = useState<Check>(null)
  return (
    <div className="key-section">
      <label className="field">
        <span className="field-label">MiniMax API key</span>
        <SecretInput
          value={draft.minimaxKey}
          placeholder="MiniMax API key"
          onChange={(minimaxKey) => {
            update({ minimaxKey })
            setCheck(null)
          }}
        />
      </label>
      <div className="field-row">
        <a href="https://platform.minimax.io" target="_blank" rel="noreferrer" className="primary-link grow">
          Get a key from the MiniMax platform
        </a>
        <button
          type="button"
          className="ghost-button"
          disabled={!draft.minimaxKey || check === 'checking'}
          onClick={() => {
            setCheck('checking')
            void checkMinimaxKey(draft.minimaxKey, draft.minimaxModel).then(setCheck)
          }}
        >
          Check key
        </button>
      </div>
      <CheckLine check={check} okText={() => 'Key works.'} />
      <label className="field">
        <span className="field-label">Model</span>
        <select value={draft.minimaxModel} onChange={(e) => update({ minimaxModel: e.target.value })}>
          <option value="MiniMax-M3.1-Flash">MiniMax-M3.1-Flash</option>
          <option value="MiniMax-M3">MiniMax-M3</option>
        </select>
      </label>
      <span className="field-hint">
        M3.1-Flash always thinks before answering; choose Low effort for quick replies. Its reasoning is never shown or saved.
        Uses your MiniMax account's pricing and limits.
      </span>
    </div>
  )
}

export function QwenSection({ draft, update }: { draft: Settings; update: (patch: Partial<Settings>) => void }): JSX.Element {
  const [check, setCheck] = useState<Check>(null)

  const runCheck = async (): Promise<void> => {
    setCheck('checking')
    // A server address outside the ones the extension ships with needs the browser's permission first.
    try {
      const origin = new URL(qwenBase(draft)).origin
      const granted = await chrome.permissions.contains({ origins: [`${origin}/*`] })
      if (!granted && !(await chrome.permissions.request({ origins: [`${origin}/*`] }))) {
        return setCheck({ ok: false, error: `LLMRaki needs permission to talk to ${origin}.` })
      }
    } catch {
      return setCheck({ ok: false, error: 'That address isn’t a valid URL. It should look like http://localhost:8000/v1.' })
    }
    const result = await checkQwenServer(draft)
    setCheck(result)
    if (result.ok && !result.models.includes(draft.qwenModel)) update({ qwenModel: result.models[0] })
  }

  return (
    <div className="key-section">
      <label className="field">
        <span className="field-label">Qwen server address</span>
        <input
          value={draft.qwenBaseUrl}
          placeholder="http://localhost:8000/v1"
          spellCheck={false}
          onChange={(e) => {
            update({ qwenBaseUrl: e.target.value.trim() })
            setCheck(null)
          }}
        />
      </label>
      <label className="field">
        <span className="field-label">API key (if your server needs one)</span>
        <SecretInput value={draft.qwenKey} placeholder="Optional" onChange={(qwenKey) => update({ qwenKey })} />
      </label>
      <div className="field-row">
        <span className="field-hint grow">
          Run Qwen3.8-27B with an OpenAI-compatible server, e.g. <code>vllm serve Qwen/Qwen3.8-27B</code>. For Edit and Auto
          mode, start it with tool calling turned on.
        </span>
        <button type="button" className="ghost-button" disabled={!draft.qwenBaseUrl || check === 'checking'} onClick={() => void runCheck()}>
          Check server
        </button>
      </div>
      <CheckLine check={check} okText={(models) => `Server works — serving ${models.join(', ')}.`} />
      <label className="field">
        <span className="field-label">Model ID</span>
        {check && check !== 'checking' && check.ok ? (
          <select value={draft.qwenModel} onChange={(e) => update({ qwenModel: e.target.value })}>
            {check.models.map((m) => (
              <option key={m} value={m}>
                {m}
              </option>
            ))}
          </select>
        ) : (
          <input value={draft.qwenModel} spellCheck={false} onChange={(e) => update({ qwenModel: e.target.value.trim() })} />
        )}
      </label>
      <span className="field-hint">
        Effort control (Low, Medium, Extra High) applies to the exact ID <code>Qwen/Qwen3.8-27B</code>. A different name on
        your server is treated as unverified, so no effort setting is sent. The free Groq backup also offers{' '}
        <code>qwen/qwen3.8-27b</code>.
      </span>
    </div>
  )
}

export function NvidiaSection({ draft, update }: { draft: Settings; update: (patch: Partial<Settings>) => void }): JSX.Element {
  const [check, setCheck] = useState<Check>(null)
  return (
    <div className="key-section">
      <label className="field">
        <span className="field-label">NVIDIA API key</span>
        <SecretInput
          value={draft.nvidiaKey}
          placeholder="nvapi-…"
          onChange={(nvidiaKey) => {
            update({ nvidiaKey })
            setCheck(null)
          }}
        />
      </label>
      <div className="field-row">
        <a href="https://build.nvidia.com" target="_blank" rel="noreferrer" className="primary-link grow">
          Get a free key at build.nvidia.com (API Keys)
        </a>
        <button
          type="button"
          className="ghost-button"
          disabled={!draft.nvidiaKey || check === 'checking'}
          onClick={() => {
            setCheck('checking')
            void checkNvidiaKey(draft.nvidiaKey, draft.nvidiaModel).then(setCheck)
          }}
        >
          Check key
        </button>
      </div>
      <CheckLine check={check} okText={() => 'Key works, and the model accepted the effort setting.'} />
      <label className="field">
        <span className="field-label">Model</span>
        <select value={draft.nvidiaModel} onChange={(e) => update({ nvidiaModel: e.target.value })}>
          {[...new Set([draft.nvidiaModel, ...NVIDIA_CHAT_MODELS])].filter(Boolean).map((m) => (
            <option key={m} value={m}>
              {m}
            </option>
          ))}
        </select>
      </label>
      <span className="field-hint">
        Kimi K3.1 Pro (Moonshot AI) is the strongest open-weights model on the Artificial Analysis Intelligence Index. It
        always reasons; effort is Low, High or Max, and its reasoning is never shown or saved. Free use needs an NVIDIA
        Developer account (no card), is limited to about 40 requests a minute, and is meant for development and testing.
      </span>
    </div>
  )
}
