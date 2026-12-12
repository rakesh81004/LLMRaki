// Unit tests for the model catalogue, effort mapping, Auto routing, precedence and traces.
// Run with: npm run test:models
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  classifyTask,
  effortForTask,
  findModel,
  mapEffort,
  MODEL_CATALOGUE,
  newTrace,
  ollamaRecord,
  recordCall,
  resolvePreference,
  routeModel,
  isEffortRejection,
  isEffortSelectable,
  fallbackModelsFor,
  isBusyStatus,
  nearestSupportedEffort,
  stripThinking,
  supportedEfforts,
  ThinkingFilter,
  unsupportedEffortError,
  unverifiedRecord,
  withEffort
} from './modelCatalog.ts'
import { safeArgs, toChatConversation, toChatTools } from '../src/main/ipc/chatTranslate.ts'

const APP_DEFAULT = { mode: 'manual', providerId: 'gemini', modelId: 'gemini-3.6-flash', effort: 'medium', allowFallback: true } as const

test('every catalogue record has a unique exact model ID, a source and a verification date', () => {
  const keys = MODEL_CATALOGUE.map((m) => `${m.providerId}::${m.modelId}`)
  assert.equal(new Set(keys).size, keys.length)
  for (const m of MODEL_CATALOGUE) {
    assert.ok(m.sourceUrl?.startsWith('https://'), m.modelId)
    assert.match(m.verifiedAt ?? '', /^\d{4}-\d{2}-\d{2}$/)
    assert.ok(m.verification === 'docs' || m.verification === 'provider-reported', m.modelId)
  }
})

test('unknown model IDs get an unverified record with every capability unknown and no effort', () => {
  const r = findModel('gemini', 'gemini-9-imaginary')
  assert.equal(r.verification, 'unverified')
  assert.equal(r.capabilities.toolCalling, 'unknown')
  assert.equal(r.capabilities.vision, 'unknown')
  assert.equal(r.capabilities.nativeEffort.kind, 'none')
})

test('aliases never get an effort mapping', () => {
  const r = findModel('mistral', 'mistral-small-latest')
  assert.equal(r.capabilities.nativeEffort.kind, 'none')
  assert.match((r.capabilities.nativeEffort as { reason: string }).reason, /alias/)
})

test('Gemini 3.6 Flash maps levels to its documented thinkingLevel values', () => {
  const r = findModel('gemini', 'gemini-3.6-flash')
  const { body, applied } = withEffort({ contents: [] }, r, 'high')
  assert.deepEqual(body, { contents: [], generationConfig: { thinkingConfig: { thinkingLevel: 'HIGH' } } })
  assert.equal(applied.nativeEffortApplied, true)
  // Levels map only to values of the same name: Gemini documents no MAX, so Max isn't supported.
  assert.equal(mapEffort('max', r.capabilities.nativeEffort).nativeEffortApplied, false)
  assert.equal(mapEffort('xhigh', findModel('gemini', 'gemini-4-hydrogen').capabilities.nativeEffort).value, 'XHIGH')
  assert.equal(mapEffort('max', findModel('gemini', 'gemini-4-hydrogen').capabilities.nativeEffort).nativeEffortApplied, false)
})

test('an existing generationConfig is kept when the thinking level is added', () => {
  const { body } = withEffort({ generationConfig: { maxOutputTokens: 5 } }, findModel('gemini', 'gemini-3.6-flash'), 'low')
  assert.deepEqual(body, { generationConfig: { maxOutputTokens: 5, thinkingConfig: { thinkingLevel: 'LOW' } } })
})

test('a level the model does not document is not sent', () => {
  // Gemini 3 Pro preview documents only low and high.
  const r = findModel('gemini', 'gemini-3-pro-preview')
  const { body, applied } = withEffort({ contents: [] }, r, 'medium')
  assert.deepEqual(body, { contents: [] })
  assert.equal(applied.nativeEffortApplied, false)
  assert.ok(applied.reason)
})

test('a model without native effort gets no parameter and says why', () => {
  const { body, applied } = withEffort({ model: 'gpt-4o-mini' }, findModel('openai', 'gpt-4o-mini'), 'high')
  assert.deepEqual(body, { model: 'gpt-4o-mini' })
  assert.equal(applied.nativeEffortApplied, false)
  assert.equal(applied.level, 'high')
})

test('OpenAI-format providers get reasoning_effort', () => {
  const { body } = withEffort({ model: 'openai/gpt-oss-120b' }, findModel('groq', 'openai/gpt-oss-120b'), 'low')
  assert.deepEqual(body, { model: 'openai/gpt-oss-120b', reasoning_effort: 'low' })
})

test('Ollama records come from the model’s own reported thinking values', () => {
  const levels = ollamaRecord('gpt-oss:20b', { thinking: { values: ['low', 'medium', 'high'] }, capabilities: ['completion', 'tools', 'thinking'] })
  assert.equal(mapEffort('medium', levels.capabilities.nativeEffort).value, 'medium')
  assert.equal(levels.capabilities.toolCalling, 'yes')
  assert.equal(levels.capabilities.vision, 'no')
  const onOff = ollamaRecord('qwen3', { thinking: { values: [true, false] } })
  assert.equal(mapEffort('high', onOff.capabilities.nativeEffort).value, true)
  assert.equal(mapEffort('max', onOff.capabilities.nativeEffort).nativeEffortApplied, false)
  assert.equal(mapEffort('low', onOff.capabilities.nativeEffort).value, false)
  assert.equal(mapEffort('medium', onOff.capabilities.nativeEffort).nativeEffortApplied, false)
  assert.equal(ollamaRecord('llama3.2', {}).capabilities.nativeEffort.kind, 'none')
})

test('effort rejections are recognised only when an effort value was sent', () => {
  const applied = mapEffort('high', findModel('gemini', 'gemini-3.6-flash').capabilities.nativeEffort)
  assert.equal(isEffortRejection(400, 'Invalid thinking level', applied), true)
  assert.equal(isEffortRejection(429, 'thinking', applied), false)
  assert.equal(isEffortRejection(400, 'Invalid thinking level', mapEffort('high', unverifiedRecord('gemini', 'x').capabilities.nativeEffort)), false)
})

test('precedence: request → conversation → project → user → app default', () => {
  const r = resolvePreference(
    {
      conversation: { effort: 'high', providerId: 'groq', modelId: 'openai/gpt-oss-120b' },
      project: { effort: 'low', mode: 'auto' },
      user: { effort: 'max', providerId: 'openai', modelId: 'gpt-5' }
    },
    APP_DEFAULT
  )
  assert.equal(r.effort, 'high')
  assert.equal(r.sources.effort, 'conversation')
  assert.equal(r.providerId, 'groq')
  assert.equal(r.mode, 'auto')
  assert.equal(r.sources.mode, 'project')
  const req = resolvePreference({ request: { effort: 'low' }, conversation: { effort: 'high' } }, APP_DEFAULT)
  assert.equal(req.effort, 'low')
  const none = resolvePreference({}, APP_DEFAULT)
  assert.equal(none.modelId, 'gemini-3.6-flash')
  assert.equal(none.sources.model, 'app')
})

test('a provider without a model in the same layer is ignored, so provider and model never mix layers', () => {
  const r = resolvePreference({ conversation: { providerId: 'groq' }, user: { providerId: 'openai', modelId: 'gpt-5' } }, APP_DEFAULT)
  assert.equal(r.providerId, 'openai')
  assert.equal(r.modelId, 'gpt-5')
})

test('invalid effort values in a layer are skipped', () => {
  const r = resolvePreference({ conversation: { effort: 'turbo' as never }, user: { effort: 'low' } }, APP_DEFAULT)
  assert.equal(r.effort, 'low')
})

test('classifier output is well-formed and picks sensible complexities', () => {
  const short = classifyTask({ text: 'hi there', imageCount: 0, contextChars: 0, usesTools: false })
  assert.equal(short.complexity, 'low')
  assert.ok(short.confidence >= 0 && short.confidence <= 1)
  const sec = classifyTask({ text: 'Review this login handler for SQL injection', imageCount: 0, contextChars: 0, usesTools: false })
  assert.equal(sec.category, 'security-review')
  assert.equal(effortForTask(sec), 'high')
  const img = classifyTask({ text: 'look', imageCount: 1, contextChars: 0, usesTools: false })
  assert.equal(img.needsVision, true)
  const unclear = classifyTask({ text: 'x'.repeat(200), imageCount: 0, contextChars: 0, usesTools: false })
  assert.equal(effortForTask(unclear), 'medium')
})

test('router never picks an ineligible model and keeps the default when it can', () => {
  const groq = findModel('groq', 'openai/gpt-oss-120b') // vision: no
  const gemini = findModel('gemini', 'gemini-3.6-flash')
  const imageTask = classifyTask({ text: 'what is in this picture', imageCount: 1, contextChars: 0, usesTools: false })
  const d = routeModel([groq, gemini], imageTask, 100)
  assert.equal(d.model, gemini)
  assert.equal(d.excluded[0].model, groq)
  const textTask = classifyTask({ text: 'hello', imageCount: 0, contextChars: 0, usesTools: false })
  assert.equal(routeModel([groq, gemini], textTask, 100).model, groq)
  // Too large for the documented context window.
  assert.equal(routeModel([groq], textTask, 200_000).model, null)
  const disabled = { ...gemini, enabled: false }
  assert.equal(routeModel([disabled], textTask, 10).model, null)
})

test('fallback is recorded when a different model answers than planned', () => {
  const t = newTrace({ requestedProviderId: 'gemini', requestedModelId: 'gemini-3.6-flash', requestedEffort: 'high', resolvedEffort: 'high' })
  recordCall(t, 'gemini', 'gemini-3.6-flash')
  assert.equal(t.fallbackUsed, false)
  recordCall(t, 'groq', 'openai/gpt-oss-120b')
  assert.equal(t.fallbackUsed, true)
  assert.ok(t.fallbackReason)
  const auto = newTrace({ requestedProviderId: 'auto', requestedModelId: 'auto', requestedEffort: 'auto', resolvedEffort: 'low', plannedProviderId: 'groq', plannedModelId: 'openai/gpt-oss-120b' })
  recordCall(auto, 'groq', 'openai/gpt-oss-120b')
  assert.equal(auto.fallbackUsed, false)
})

test('Qwen3.8-27B: low, medium and xhigh only — no high and no max', () => {
  const qwen = findModel('qwen', 'Qwen/Qwen3.8-27B')
  assert.deepEqual(supportedEfforts(qwen), ['low', 'medium', 'xhigh'])
  assert.deepEqual(withEffort({}, qwen, 'xhigh').body, { reasoning_effort: 'xhigh' })
  assert.equal(mapEffort('max', qwen.capabilities.nativeEffort).nativeEffortApplied, false)
  assert.equal(mapEffort('high', qwen.capabilities.nativeEffort).nativeEffortApplied, false)
  assert.equal(isEffortSelectable('max', qwen), false)
  assert.equal(isEffortSelectable('xhigh', qwen), true)
  // A different name on the user's server is unverified: nothing is sent.
  assert.equal(findModel('qwen', 'qwen3.8-27b-awq').capabilities.nativeEffort.kind, 'none')
})

test('MiniMax M3.1-Flash: all five levels by their own names, never "none"', () => {
  const mm = findModel('minimax', 'MiniMax-M3.1-Flash')
  assert.deepEqual(supportedEfforts(mm), ['low', 'medium', 'high', 'xhigh', 'max'])
  assert.deepEqual(withEffort({}, mm, 'max').body, { reasoning_effort: 'max' })
  const values = (mm.capabilities.nativeEffort as { values: string[] }).values
  assert.ok(!values.includes('none'))
  // MiniMax-M3's effort values aren't documented.
  assert.equal(findModel('minimax', 'MiniMax-M3').capabilities.nativeEffort.kind, 'none')
})

test('a chosen level the model does not support is refused before sending', () => {
  const qwen = findModel('qwen', 'Qwen/Qwen3.8-27B')
  const message = unsupportedEffortError('max', qwen)
  assert.match(message ?? '', /doesn't support Max/)
  assert.match(message ?? '', /Low, Medium, Extra High/)
  assert.equal(unsupportedEffortError('medium', qwen), null)
  // A model with no effort control at all isn't refused — nothing is sent and the panel says so.
  assert.equal(unsupportedEffortError('max', findModel('openai', 'gpt-4o-mini')), null)
})

test('Auto moves to the nearest supported level (ties to the lower one)', () => {
  const qwen = findModel('qwen', 'Qwen/Qwen3.8-27B')
  assert.equal(nearestSupportedEffort('high', qwen), 'medium')
  assert.equal(nearestSupportedEffort('max', qwen), 'xhigh')
  assert.equal(nearestSupportedEffort('low', qwen), 'low')
  assert.equal(nearestSupportedEffort('high', findModel('gemini', 'gemini-3-pro-preview')), 'high')
  assert.equal(nearestSupportedEffort('medium', findModel('gemini', 'gemini-3-pro-preview')), 'low')
})

test('reasoning is kept out of the answer', () => {
  assert.equal(stripThinking('step 1… step 2…</think>\n\nThe answer is 4.'), 'The answer is 4.')
  assert.equal(stripThinking('<think>hmm</think>Hello'), 'Hello')
  assert.equal(stripThinking('Plain answer'), 'Plain answer')

  const f = new ThinkingFilter()
  let out = ''
  for (const chunk of ['Let me th', 'ink…', '</th', 'ink>\n\nHel', 'lo', ' world']) out += f.push(chunk)
  out += f.flush()
  assert.equal(out, 'Hello world')

  const plain = new ThinkingFilter()
  let text = plain.push('No ') + plain.push('reasoning here')
  text += plain.flush()
  assert.equal(text, 'No reasoning here')

  const parsed = new ThinkingFilter()
  parsed.separateReasoning()
  assert.equal(parsed.push('Clean'), 'Clean')
})

test('agent turns translate to chat-completions messages with matching tool-call ids', () => {
  const messages = toChatConversation(
    [
      { role: 'user', parts: [{ text: 'Fix the bug' }] },
      { role: 'model', parts: [{ text: 'Looking' }, { functionCall: { name: 'read_file', args: { path: 'a.ts' } } }, { functionCall: { name: 'search_files', args: { query: 'x' } } }] },
      {
        role: 'user',
        parts: [
          { functionResponse: { name: 'search_files', response: { result: 'found' } } },
          { functionResponse: { name: 'read_file', response: { result: '1: code' } } }
        ]
      },
      { role: 'user', parts: [{ text: 'see image' }, { inlineData: { mimeType: 'image/png', data: 'AAA' } }] }
    ],
    { parts: [{ text: 'You are a coding agent.' }] }
  ) as Array<Record<string, unknown>>
  assert.equal(messages[0].role, 'system')
  const assistant = messages[2] as { tool_calls: { id: string; function: { name: string; arguments: string } }[] }
  assert.equal(assistant.tool_calls.length, 2)
  assert.deepEqual(JSON.parse(assistant.tool_calls[0].function.arguments), { path: 'a.ts' })
  // Results are matched to their calls by name, even out of order.
  const toolMsgs = messages.filter((m) => m.role === 'tool') as { tool_call_id: string; content: string }[]
  assert.equal(toolMsgs[0].tool_call_id, assistant.tool_calls[1].id)
  assert.equal(toolMsgs[0].content, 'found')
  assert.equal(toolMsgs[1].tool_call_id, assistant.tool_calls[0].id)
  const last = messages[messages.length - 1] as { content: Array<{ type: string }> }
  assert.deepEqual(last.content.map((c) => c.type), ['text', 'image_url'])
})

test('Gemini tool schemas become lower-case JSON Schema', () => {
  const tools = toChatTools([
    {
      functionDeclarations: [
        { name: 'read_file', description: 'Read', parameters: { type: 'OBJECT', properties: { path: { type: 'STRING', description: 'Path' } }, required: ['path'] } }
      ]
    }
  ]) as Array<{ function: { parameters: { type: string; properties: { path: { type: string } } } } }>
  assert.equal(tools[0].function.parameters.type, 'object')
  assert.equal(tools[0].function.parameters.properties.path.type, 'string')
  assert.equal(toChatTools(null), undefined)
  assert.deepEqual(safeArgs('{"a":1}'), { a: 1 })
  assert.deepEqual(safeArgs('not json'), {})
})

test('Kimi K3.1 Pro on NVIDIA NIM: low, high and max — no medium; reasoning replayed; output floor', () => {
  const kimi = findModel('nvidia', 'moonshotai/kimi-k3.1-pro')
  assert.equal(kimi.verification, 'docs')
  assert.deepEqual(supportedEfforts(kimi), ['low', 'high', 'max'])
  assert.deepEqual(withEffort({}, kimi, 'max').body, { reasoning_effort: 'max' })
  assert.match(unsupportedEffortError('medium', kimi) ?? '', /Low, High, Max/)
  assert.equal(nearestSupportedEffort('medium', kimi), 'low')
  assert.equal(nearestSupportedEffort('xhigh', kimi), 'high')
  assert.equal(kimi.capabilities.replayReasoning, true)
  assert.ok((kimi.capabilities.minOutputTokens ?? 0) >= 16000)
  // Other NIM models are served but unverified: no effort setting is sent to them.
  assert.equal(findModel('nvidia', 'z-ai/glm-5.3-flash').capabilities.nativeEffort.kind, 'none')
})

test('reasoning is sent back on assistant turns only when the provider requires it', () => {
  const contents = [
    { role: 'user', parts: [{ text: 'Fix it' }] },
    { role: 'model', parts: [{ reasoningContent: 'I should read a.ts first' }, { functionCall: { name: 'read_file', args: { path: 'a.ts' } } }] },
    { role: 'user', parts: [{ functionResponse: { name: 'read_file', response: { result: 'code' } } }] }
  ]
  const withReplay = toChatConversation(contents, undefined, true) as Array<Record<string, unknown>>
  assert.equal(withReplay[1].reasoning_content, 'I should read a.ts first')
  assert.equal(withReplay[1].content, null)
  const without = toChatConversation(contents, undefined, false) as Array<Record<string, unknown>>
  assert.equal('reasoning_content' in without[1], false)
})

test('Kimi falls back to MiniMax M3.1-Flash on NVIDIA when busy; nothing else has a stand-in', () => {
  assert.deepEqual(fallbackModelsFor('nvidia', 'moonshotai/kimi-k3.1-pro'), ['minimaxai/minimax-m3.1-flash'])
  assert.deepEqual(fallbackModelsFor('nvidia', 'minimaxai/minimax-m3.1-flash'), [])
  assert.deepEqual(fallbackModelsFor('gemini', 'gemini-3.6-flash'), [])
  const mm = findModel('nvidia', 'minimaxai/minimax-m3.1-flash')
  assert.equal(mm.verification, 'provider-reported')
  assert.equal(mm.capabilities.nativeEffort.kind, 'none')
  assert.ok((mm.capabilities.minOutputTokens ?? 0) >= 16000)
  assert.equal(isBusyStatus(503), true)
  assert.equal(isBusyStatus(429), true)
  assert.equal(isBusyStatus(400), false)
})

test('a stand-in model answering is recorded and disclosed as a fallback', () => {
  const t = newTrace({ requestedProviderId: 'nvidia', requestedModelId: 'moonshotai/kimi-k3.1-pro', requestedEffort: 'high', resolvedEffort: 'high' })
  recordCall(t, 'nvidia', 'minimaxai/minimax-m3.1-flash', mapEffort('high', findModel('nvidia', 'minimaxai/minimax-m3.1-flash').capabilities.nativeEffort))
  assert.equal(t.fallbackUsed, true)
  assert.match(t.fallbackReason ?? '', /kimi-k3\.1-pro was busy/)
  assert.equal(t.nativeEffortApplied, false)
})
