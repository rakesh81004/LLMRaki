// Translates the coding agent's Gemini-format conversation into OpenAI chat-completions messages
// and tools. Kept free of Electron imports so it can be unit-tested on its own.

interface Part {
  text?: string
  functionCall?: { name: string; args?: Record<string, unknown> }
  functionResponse?: { name: string; response: Record<string, unknown> }
  inlineData?: { mimeType: string; data: string }
  // The model's reasoning for this turn, kept only to be sent back to providers that require it.
  reasoningContent?: string
}

interface Content {
  role: string
  parts: Part[]
}

// Gemini schemas spell types in capitals ("OBJECT", "STRING"); JSON Schema wants lower case.
function toJsonSchema(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(toJsonSchema)
  if (!schema || typeof schema !== 'object') return schema
  return Object.fromEntries(
    Object.entries(schema as Record<string, unknown>).map(([k, v]) => [k, k === 'type' && typeof v === 'string' ? v.toLowerCase() : toJsonSchema(v)])
  )
}

export function toChatTools(tools: { functionDeclarations: unknown[] }[] | null): Record<string, unknown>[] | undefined {
  if (!tools) return undefined
  return tools.flatMap((t) =>
    (t.functionDeclarations as { name: string; description: string; parameters: unknown }[]).map((d) => ({
      type: 'function',
      function: { name: d.name, description: d.description, parameters: toJsonSchema(d.parameters) }
    }))
  )
}

// Gemini pairs tool results with calls by position; chat completions needs ids, so each call gets
// one and the results that follow are matched back to them in order.
export function toChatConversation(
  contents: Content[],
  systemInstruction: { parts: { text: string }[] } | undefined,
  replayReasoning = false
): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = []
  if (systemInstruction?.parts.length) out.push({ role: 'system', content: systemInstruction.parts.map((p) => p.text).join('\n\n') })
  let pending: { id: string; name: string }[] = []
  contents.forEach((content, turn) => {
    const parts: Part[] = content.parts ?? []
    if (content.role === 'model') {
      const text = parts.map((p) => p.text ?? '').join('')
      const calls = parts.filter((p) => p.functionCall)
      pending = calls.map((p, i) => ({ id: `call_${turn}_${i}`, name: p.functionCall!.name }))
      const reasoning = parts.map((p) => p.reasoningContent ?? '').join('')
      out.push({
        role: 'assistant',
        content: text || null,
        ...(replayReasoning && reasoning ? { reasoning_content: reasoning } : {}),
        ...(calls.length
          ? {
              tool_calls: calls.map((p, i) => ({
                id: pending[i].id,
                type: 'function',
                function: { name: p.functionCall!.name, arguments: JSON.stringify(p.functionCall!.args ?? {}) }
              }))
            }
          : {})
      })
      return
    }
    for (const p of parts.filter((x) => x.functionResponse)) {
      const index = pending.findIndex((c) => c.name === p.functionResponse!.name)
      const match = index === -1 ? pending.shift() : pending.splice(index, 1)[0]
      const result = p.functionResponse!.response
      out.push({
        role: 'tool',
        tool_call_id: match?.id ?? `call_${turn}_orphan`,
        content: typeof result?.result === 'string' ? result.result : JSON.stringify(result)
      })
    }
    const text = parts.map((p) => p.text ?? '').join('')
    const images = parts.filter((p) => p.inlineData)
    if (text || images.length) {
      out.push({
        role: 'user',
        content: images.length
          ? [
              ...(text ? [{ type: 'text', text }] : []),
              ...images.map((p) => ({ type: 'image_url', image_url: { url: `data:${p.inlineData!.mimeType};base64,${p.inlineData!.data}` } }))
            ]
          : text
      })
    }
  })
  return out
}

export function safeArgs(json: unknown): Record<string, unknown> {
  if (json && typeof json === 'object') return json as Record<string, unknown>
  try {
    return JSON.parse(String(json || '{}'))
  } catch {
    return {}
  }
}
