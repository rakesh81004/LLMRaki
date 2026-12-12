// Decides, for one message, which model answers and at what effort level — from the chat's own
// choice, then the defaults in Settings — and starts the trace that records what actually happened.
import {
  classifyTask,
  effortForTask,
  EFFORT_LABELS,
  nearestSupportedEffort,
  newTrace,
  resolvePreference,
  routeModel,
  unsupportedEffortError,
  type AiPreference,
  type ModelExecutionTrace,
  type TaskInput
} from '../../shared/modelCatalog'
import { configuredProviders, modelRecord } from './llm'
import { activeModel, modelFor, withProviderModel } from './providers'
import { DEFAULT_SETTINGS, type AiPrefs, type Settings } from './types'

export interface RunPlan {
  // The settings to send this message with: the chosen provider/model and the resolved effort level.
  settings: Settings
  trace: ModelExecutionTrace
}

function toPreference(ai: AiPrefs | undefined): AiPreference | undefined {
  if (!ai) return undefined
  return { mode: ai.mode, effort: ai.effort, ...(ai.provider && ai.model ? { providerId: ai.provider, modelId: ai.model } : {}) }
}

// The chat's model and effort choice with Settings filling the gaps — what the picker shows.
export function effectivePrefs(settings: Settings, ai: AiPrefs | undefined): AiPrefs {
  const resolved = resolvePreference(
    {
      conversation: toPreference(ai),
      user: { mode: settings.modelMode, providerId: settings.provider, modelId: activeModel(settings), effort: settings.effort }
    },
    {
      mode: DEFAULT_SETTINGS.modelMode,
      providerId: DEFAULT_SETTINGS.provider,
      modelId: activeModel(DEFAULT_SETTINGS),
      effort: DEFAULT_SETTINGS.effort,
      allowFallback: DEFAULT_SETTINGS.fallback
    }
  )
  return { mode: resolved.mode, provider: resolved.providerId, model: resolved.modelId, effort: resolved.effort }
}

export async function planRun(settings: Settings, ai: AiPrefs | undefined, input: TaskInput): Promise<RunPlan> {
  const prefs = effectivePrefs(settings, ai)
  const task = classifyTask(input)
  const base = withProviderModel(settings, prefs.provider!, prefs.model!)

  let chosen = { provider: prefs.provider!, model: prefs.model! }
  let modelReason: string | undefined
  if (prefs.mode === 'auto') {
    // Candidates in the user's order: the default model first, then each other configured provider's model.
    const providers = configuredProviders(base)
    const records = await Promise.all(providers.map((p) => modelRecord(p, modelFor(base, p))))
    const estimatedTokens = Math.ceil((input.text.length + input.contextChars) / 4)
    const decision = routeModel(records, task, estimatedTokens)
    if (!decision.model) throw new Error(decision.reason)
    chosen = { provider: decision.model.providerId, model: decision.model.modelId }
    modelReason = decision.reason
  }

  // A level the user picked must be one the model supports — refused here, before anything is sent.
  // Auto's own pick moves to the nearest level the model supports instead.
  const record = await modelRecord(chosen.provider, chosen.model)
  let resolvedEffort = prefs.effort === 'auto' ? effortForTask(task) : prefs.effort
  let effortReason: string | undefined
  // When Auto picked the model, the user didn't choose that model, so its nearest level is used too.
  if (prefs.effort === 'auto' || prefs.mode === 'auto') {
    const nearest = nearestSupportedEffort(resolvedEffort, record)
    if (nearest !== resolvedEffort) effortReason = `${EFFORT_LABELS[resolvedEffort]} isn't supported by ${record.displayName}, so ${EFFORT_LABELS[nearest]} was used`
    resolvedEffort = nearest
  } else {
    const problem = unsupportedEffortError(resolvedEffort, record)
    if (problem) throw new Error(problem)
  }

  const trace = newTrace({
    requestedProviderId: prefs.mode === 'auto' ? 'auto' : prefs.provider!,
    requestedModelId: prefs.mode === 'auto' ? 'auto' : prefs.model!,
    requestedEffort: prefs.effort,
    resolvedEffort,
    plannedProviderId: chosen.provider,
    plannedModelId: chosen.model,
    ...(prefs.mode === 'auto' || prefs.effort === 'auto'
      ? {
          routing: {
            category: task.category,
            complexity: task.complexity,
            confidence: task.confidence,
            reason: task.reason,
            ...(modelReason || effortReason ? { modelReason: [modelReason, effortReason].filter(Boolean).join('. ') } : {})
          }
        }
      : {})
  })
  return { settings: { ...withProviderModel(base, chosen.provider, chosen.model), runEffort: resolvedEffort }, trace }
}
