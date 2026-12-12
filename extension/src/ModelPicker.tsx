// The model and effort controls under the message box, the model details panel, and the
// per-reply trace ("which model answered, with what effort setting").
import { useEffect, useState } from 'react'
import {
  catalogueFor,
  EFFORT_HINTS,
  EFFORT_LEVELS,
  effortOptionLabel,
  findModel,
  hasNativeEffort,
  isEffortSelectable,
  nearestSupportedEffort,
  NO_NATIVE_EFFORT_NOTICE,
  NVIDIA_CHAT_MODELS,
  PROVIDER_NAMES,
  summarizeTrace,
  traceRows,
  type EffortPreference,
  type ModelExecutionTrace,
  type ModelRecord,
  type Tri
} from '../../shared/modelCatalog'
import { configuredProviders, modelRecord } from './llm'
import { listOllamaModels, modelFor } from './providers'
import type { AiPrefs, Provider, Settings } from './types'

const AUTO = 'auto'
const keyOf = (provider: Provider, model: string): string => `${provider}::${model}`

function modelsFor(settings: Settings, provider: Provider, ollamaModels: string[]): string[] {
  const current = modelFor(settings, provider)
  const listed =
    provider === 'gemini'
      ? (settings.geminiModels ?? [])
      : provider === 'ollama'
        ? ollamaModels
        : provider === 'nvidia'
          ? NVIDIA_CHAT_MODELS
          : catalogueFor(provider).map((m) => m.modelId)
  return [...new Set([current, ...listed])].filter(Boolean)
}

// The catalogue record for the selected model (Ollama's comes from Ollama itself, so it's async).
export function useModelRecord(provider: Provider | undefined, model: string | undefined): ModelRecord | null {
  const [record, setRecord] = useState<ModelRecord | null>(null)
  useEffect(() => {
    let live = true
    setRecord(null)
    if (provider && model) void modelRecord(provider, model).then((r) => live && setRecord(r))
    return () => {
      live = false
    }
  }, [provider, model])
  return record
}

export function ModelPicker({
  settings,
  prefs,
  disabled,
  onChange,
  onManage
}: {
  settings: Settings
  prefs: AiPrefs
  disabled: boolean
  onChange: (prefs: AiPrefs) => void
  onManage: () => void
}): JSX.Element {
  const [ollamaModels, setOllamaModels] = useState<string[]>([])
  const [showDetails, setShowDetails] = useState(false)
  const providers = configuredProviders(settings)
  const manual = prefs.mode === 'manual'
  const record = useModelRecord(manual ? prefs.provider : undefined, manual ? prefs.model : undefined)

  useEffect(() => {
    if (providers.includes('ollama')) void listOllamaModels().then(setOllamaModels)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settings.provider])

  const selected = manual && prefs.provider && prefs.model ? keyOf(prefs.provider, prefs.model) : AUTO
  // A chat may hold a model whose key has since been removed: keep it visible rather than silently swapping it.
  const selectedMissing = manual && prefs.provider && !providers.includes(prefs.provider)

  return (
    <div className="model-picker">
      <select
        className="picker-select model-select"
        value={selected}
        disabled={disabled}
        aria-label="Model"
        title={manual ? `${PROVIDER_NAMES[prefs.provider!]} · ${prefs.model} — applies to this chat and new chats` : 'Auto picks a configured model for each message'}
        onChange={(e) => {
          const value = e.target.value
          if (value === '__manage') return onManage()
          if (value === AUTO) return onChange({ ...prefs, mode: 'auto' })
          const [provider, ...rest] = value.split('::')
          const model = rest.join('::')
          // Keep the effort level if the new model supports it; otherwise move to its nearest supported level.
          const effort =
            prefs.effort === 'auto' || provider === 'ollama' ? prefs.effort : nearestSupportedEffort(prefs.effort, findModel(provider as Provider, model))
          onChange({ ...prefs, mode: 'manual', provider: provider as Provider, model, effort })
        }}
      >
        <option value={AUTO}>Auto model</option>
        {selectedMissing && (
          <option value={selected} disabled>
            {PROVIDER_NAMES[prefs.provider!]} · {prefs.model} (no key)
          </option>
        )}
        {providers.map((p) => (
          <optgroup key={p} label={PROVIDER_NAMES[p]}>
            {modelsFor(settings, p, ollamaModels).map((m) => (
              <option key={m} value={keyOf(p, m)}>
                {m}
              </option>
            ))}
          </optgroup>
        ))}
        <option value="__manage">Add or manage providers…</option>
      </select>
      <select
        className="picker-select effort-select"
        value={prefs.effort}
        disabled={disabled}
        aria-label="Effort"
        title={`${EFFORT_HINTS[prefs.effort]}. These are LLMRaki's levels; what each sends depends on the model.`}
        onChange={(e) => onChange({ ...prefs, effort: e.target.value as EffortPreference })}
      >
        {EFFORT_LEVELS.map((level) => (
          <option key={level} value={level} title={EFFORT_HINTS[level]} disabled={!isEffortSelectable(level, manual ? record : null)}>
            {effortOptionLabel(level, manual ? record : null)}
          </option>
        ))}
      </select>
      <button
        className={`icon-button model-info${record && !hasNativeEffort(record) ? ' warn' : ''}`}
        title={record && !hasNativeEffort(record) ? NO_NATIVE_EFFORT_NOTICE : 'Model details'}
        aria-label="Model details"
        aria-expanded={showDetails}
        onClick={() => setShowDetails((v) => !v)}
      >
        i
      </button>
      {showDetails && (
        <div className="model-details" role="dialog" aria-label="Model details">
          <button className="model-details-close" aria-label="Close" onClick={() => setShowDetails(false)}>
            ×
          </button>
          {manual ? record ? <ModelDetails record={record} /> : <p>Loading model details…</p> : <AutoDetails providers={providers} settings={settings} />}
        </div>
      )}
    </div>
  )
}

// The one-line notice shown above the composer when the chosen model can't take an effort setting.
export function EffortNotice({ prefs }: { prefs: AiPrefs }): JSX.Element | null {
  const record = useModelRecord(prefs.mode === 'manual' ? prefs.provider : undefined, prefs.mode === 'manual' ? prefs.model : undefined)
  if (!record || hasNativeEffort(record)) return null
  const reason = record.capabilities.nativeEffort.kind === 'none' ? record.capabilities.nativeEffort.reason : ''
  return (
    <div className="effort-notice" title={reason}>
      {NO_NATIVE_EFFORT_NOTICE}
    </div>
  )
}

const TRI_LABEL: Record<Tri, string> = { yes: 'Yes', no: 'No', unknown: 'Not verified' }

function ModelDetails({ record }: { record: ModelRecord }): JSX.Element {
  const caps = record.capabilities
  const effort = caps.nativeEffort
  return (
    <dl className="detail-list">
      <dt>Provider</dt>
      <dd>{PROVIDER_NAMES[record.providerId]}</dd>
      <dt>Model ID</dt>
      <dd>
        <code>{record.modelId}</code>
      </dd>
      <dt>Verified</dt>
      <dd>
        {record.verification === 'docs'
          ? `Against provider docs, ${record.verifiedAt}`
          : record.verification === 'provider-reported'
            ? `Reported by ${PROVIDER_NAMES[record.providerId]}, ${record.verifiedAt}`
            : 'Not in the verified list — capabilities unknown'}
        {record.sourceUrl && (
          <>
            {' · '}
            <a href={record.sourceUrl} target="_blank" rel="noreferrer">
              source
            </a>
          </>
        )}
      </dd>
      <dt>Effort</dt>
      <dd>
        {effort.kind === 'none'
          ? effort.reason
          : effort.kind === 'enum'
            ? `${effort.parameter}: ${effort.values.map(String).join(', ')}`
            : `${effort.parameter}: ${effort.min}–${effort.max} tokens`}
      </dd>
      <dt>Tools</dt>
      <dd>{TRI_LABEL[caps.toolCalling]}</dd>
      <dt>Images</dt>
      <dd>{TRI_LABEL[caps.vision]}</dd>
      <dt>Streaming</dt>
      <dd>{TRI_LABEL[caps.streaming]}</dd>
      <dt>Context</dt>
      <dd>{caps.contextWindowTokens ? `${caps.contextWindowTokens.toLocaleString()} tokens` : 'Not verified'}</dd>
      <dt>Pricing</dt>
      <dd>Unavailable — check the provider's pricing page; free-tier limits vary by account.</dd>
      {record.note && (
        <>
          <dt>Note</dt>
          <dd>{record.note}</dd>
        </>
      )}
    </dl>
  )
}

function AutoDetails({ providers, settings }: { providers: Provider[]; settings: Settings }): JSX.Element {
  return (
    <div className="auto-details">
      <p>
        Auto keeps your default model unless it can't handle the message (for example images on a text-only model), then
        uses the next configured model that can. With Effort on Auto, the level follows how complex the message looks.
        Every reply shows what was picked and why.
      </p>
      <p>Models Auto can use, in order:</p>
      <ol>
        {providers.map((p) => (
          <li key={p}>
            {PROVIDER_NAMES[p]} · <code>{modelFor(settings, p)}</code>
          </li>
        ))}
      </ol>
    </div>
  )
}

export function TraceDetails({ trace }: { trace: ModelExecutionTrace }): JSX.Element {
  return (
    <details className="trace-details">
      <summary>
        {trace.fallbackUsed ? '⚠ ' : ''}
        {summarizeTrace(trace)}
      </summary>
      <dl className="detail-list">
        {traceRows(trace).map(([label, value]) => (
          <div key={label} className="detail-row">
            <dt>{label}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
    </details>
  )
}
