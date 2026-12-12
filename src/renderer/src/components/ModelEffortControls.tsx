// Model and effort controls for the chat toolbar, plus the per-reply trace view. Labels come from the
// shared catalogue; the main process decides what is actually sent to the provider.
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
  type ModelRecord
} from '../../../../shared/modelCatalog'

export type DesktopProvider = 'openai' | 'ollama' | 'gemini' | 'minimax' | 'qwen' | 'nvidia'

export interface ModelChoice {
  provider: DesktopProvider
  model: string
}

// Ollama's thinking support is reported by Ollama itself at request time, so in the toolbar it is
// shown as unknown until a reply's trace says what was applied.
function recordFor(choice: ModelChoice): ModelRecord | null {
  return choice.provider === 'ollama' ? null : findModel(choice.provider, choice.model)
}

export function ModelEffortControls({
  choice,
  effort,
  hasOpenAiKey,
  hasGeminiKey,
  hasMinimaxKey,
  hasNvidiaKey,
  disabled,
  onChoose,
  onEffort,
  onManage
}: {
  choice: ModelChoice
  effort: EffortPreference
  hasOpenAiKey: boolean
  hasGeminiKey: boolean
  hasMinimaxKey: boolean
  hasNvidiaKey: boolean
  disabled: boolean
  onChoose: (choice: ModelChoice) => void
  onEffort: (effort: EffortPreference) => void
  onManage: () => void
}): JSX.Element {
  const [geminiModels, setGeminiModels] = useState<string[]>([])
  const [ollamaModels, setOllamaModels] = useState<string[]>([])
  const [qwenModels, setQwenModels] = useState<string[]>([])

  useEffect(() => {
    if (hasGeminiKey) void window.api.gemini.listModels().then((list) => setGeminiModels(list.map((m) => m.id)))
    void window.api.ollama.listModels().then(setOllamaModels)
    // Only asked when Qwen is the chosen provider: the server may not be running otherwise.
    if (choice.provider === 'qwen') void window.api.compat.listQwenModels().then((r) => setQwenModels(r.models))
  }, [hasGeminiKey, choice.provider])

  const groups: { provider: DesktopProvider; models: string[] }[] = [
    ...(hasNvidiaKey ? [{ provider: 'nvidia' as const, models: NVIDIA_CHAT_MODELS }] : []),
    ...(hasGeminiKey ? [{ provider: 'gemini' as const, models: geminiModels }] : []),
    ...(hasOpenAiKey ? [{ provider: 'openai' as const, models: catalogueFor('openai').map((m) => m.modelId) }] : []),
    ...(hasMinimaxKey ? [{ provider: 'minimax' as const, models: catalogueFor('minimax').map((m) => m.modelId) }] : []),
    ...(choice.provider === 'qwen' ? [{ provider: 'qwen' as const, models: qwenModels }] : []),
    { provider: 'ollama' as const, models: ollamaModels }
  ].map((g) => ({ ...g, models: [...new Set([...(g.provider === choice.provider ? [choice.model] : []), ...g.models])] }))
  if (!groups.some((g) => g.provider === choice.provider)) groups.unshift({ provider: choice.provider, models: [choice.model] })

  const record = recordFor(choice)
  return (
    <div className="chat-model-controls">
      <select
        className="chat-model-pill chat-model-select"
        value={`${choice.provider}::${choice.model}`}
        disabled={disabled}
        aria-label="Model"
        title={`${PROVIDER_NAMES[choice.provider]} · ${choice.model}`}
        onChange={(e) => {
          if (e.target.value === '__manage') return onManage()
          const [provider, ...rest] = e.target.value.split('::')
          const next = { provider: provider as DesktopProvider, model: rest.join('::') }
          onChoose(next)
          // Keep the effort level if the new model supports it; otherwise move to its nearest supported level.
          const nextRecord = recordFor(next)
          if (nextRecord && effort !== 'auto') {
            const nearest = nearestSupportedEffort(effort, nextRecord)
            if (nearest !== effort) onEffort(nearest)
          }
        }}
      >
        {groups.map((g) => (
          <optgroup key={g.provider} label={PROVIDER_NAMES[g.provider]}>
            {g.models.map((m) => (
              <option key={m} value={`${g.provider}::${m}`}>
                {m}
              </option>
            ))}
          </optgroup>
        ))}
        <option value="__manage">Add or manage providers…</option>
      </select>
      <select
        className="chat-model-pill chat-effort-select"
        value={effort}
        disabled={disabled}
        aria-label="Effort"
        title={`${EFFORT_HINTS[effort]}. These are LLMRaki's levels; what each sends depends on the model.`}
        onChange={(e) => onEffort(e.target.value as EffortPreference)}
      >
        {EFFORT_LEVELS.map((level) => (
          <option key={level} value={level} disabled={!isEffortSelectable(level, record)}>
            {effortOptionLabel(level, record)}
          </option>
        ))}
      </select>
    </div>
  )
}

export function EffortNotice({ choice }: { choice: ModelChoice }): JSX.Element | null {
  const record = recordFor(choice)
  if (!record || hasNativeEffort(record)) return null
  const effort = record.capabilities.nativeEffort
  return (
    <div className="chat-effort-notice" title={effort.kind === 'none' ? effort.reason : ''}>
      {NO_NATIVE_EFFORT_NOTICE}
    </div>
  )
}

export function TraceDetails({ trace }: { trace: ModelExecutionTrace }): JSX.Element {
  return (
    <details className="chat-trace">
      <summary>
        {trace.fallbackUsed ? '⚠ ' : ''}
        {summarizeTrace(trace)}
      </summary>
      <dl>
        {traceRows(trace).map(([label, value]) => (
          <div key={label} className="chat-trace-row">
            <dt>{label}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
    </details>
  )
}
