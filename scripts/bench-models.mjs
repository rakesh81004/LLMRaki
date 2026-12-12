// Compares models on the same six automatically graded tasks: reasoning, code generation, bug fixing,
// tool use, data extraction and long-context recall. Every model gets the same prompts; answers are
// checked by code (generated code runs in a separate Node process with file, network and
// child-process access blocked), never by another model.
//
// Usage:
//   NVIDIA_API_KEY=nvapi-… node scripts/bench-models.mjs [results.json]
// Optional: BENCH_MODELS="nvidia:moonshotai/kimi-k3.1-pro,gemini:gemini-3.6-flash"
//           MINIMAX_API_KEY, GROQ_API_KEY, GEMINI_API_KEY to include those providers' models.
import { spawnSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'

const ENDPOINTS = {
  nvidia: { url: 'https://integrate.api.nvidia.com/v1/chat/completions', key: process.env.NVIDIA_API_KEY },
  minimax: { url: 'https://api.minimax.io/v1/chat/completions', key: process.env.MINIMAX_API_KEY },
  groq: { url: 'https://api.groq.com/openai/v1/chat/completions', key: process.env.GROQ_API_KEY },
  // Google's OpenAI-compatible endpoint, so Gemini gets exactly the same requests as the others.
  gemini: { url: 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions', key: process.env.GEMINI_API_KEY }
}

// Effort sent per model — only documented values (see shared/modelCatalog.ts).
const EFFORT = {
  'moonshotai/kimi-k3.1-pro': 'high',
  'MiniMax-M3.1-Flash': 'high',
  'openai/gpt-oss-120b': 'high',
  'gemini-3.6-flash': 'high'
}

const DEFAULT_MODELS = [
  'nvidia:moonshotai/kimi-k3.1-pro',
  'nvidia:minimaxai/minimax-m3.1-flash',
  'nvidia:z-ai/glm-5.3-flash',
  'nvidia:nvidia/nemotron-3-ultra-550b-a55b',
  'nvidia:mistralai/mistral-large-4-1t-a52b'
]

// Retries for a busy server, waiting 30s, 60s, 90s… between tries.
const RETRIES = Number(process.env.BENCH_RETRIES ?? 5)
const RETRY_WAIT_S = 30

function extractCode(text) {
  const blocks = [...text.matchAll(/```(?:js|javascript|ts|typescript)?\s*\n([\s\S]*?)```/g)].map((m) => m[1])
  return blocks.length ? blocks.sort((a, b) => b.length - a.length)[0] : text
}

// Runs code in a separate Node process with the permission model on: no file, network or child-process access.
function runSandboxed(code) {
  const result = spawnSync(process.execPath, ['--permission', '-e', code], { encoding: 'utf8', timeout: 10_000 })
  return { ok: result.status === 0, out: (result.stdout + result.stderr).trim().slice(0, 400) }
}

const FILLER = Array.from({ length: 400 }, (_, i) => `Log entry ${i}: the shipment of item ${(i * 7919) % 1000} was checked and filed without issues.`).join('\n')

const TASKS = [
  {
    name: 'reasoning',
    prompt:
      'A bakery sells muffins in boxes of 6 for $9 and single muffins for $2. Priya needs exactly 40 muffins and wants to pay the least possible. ' +
      'How much does she pay? End your answer with a line "ANSWER: <number>".',
    // 6 boxes = 36 muffins for $54, plus 4 singles for $8 = $62. (7 boxes = 42 muffins for $63 is more.)
    grade: (r) => /ANSWER:\s*\$?\s*62(\.0+)?\b/.test(r.text)
  },
  {
    name: 'code-generation',
    prompt:
      'Write a JavaScript function `longestIncreasing(arr)` that returns the length of the longest strictly increasing subsequence ' +
      'of an array of numbers, in O(n log n). Reply with one ```js code block containing only the function.',
    grade: (r) => {
      const code = extractCode(r.text)
      const test = `${code}
const cases = [[[10,9,2,5,3,7,101,18],4],[[0,1,0,3,2,3],4],[[7,7,7,7],1],[[],0],[[1,2,3,4,5],5],[[5,4,3,2,1],1],[[3,10,2,1,20],3]];
for (const [input, want] of cases) { const got = longestIncreasing(input); if (got !== want) { console.error('fail', JSON.stringify(input), got, want); process.exit(1) } }
const big = Array.from({length: 20000}, (_, i) => (i * 7919) % 10007); const t = Date.now(); longestIncreasing(big); if (Date.now() - t > 2000) { console.error('too slow'); process.exit(1) }`
      return runSandboxed(test).ok
    }
  },
  {
    name: 'bug-fix',
    prompt:
      'This function should return the median of an array of numbers without changing the array, but it has bugs:\n\n' +
      '```js\nfunction median(xs) {\n  xs.sort()\n  const mid = xs.length / 2\n  return xs.length % 2 ? xs[mid] : (xs[mid] + xs[mid + 1]) / 2\n}\n```\n\n' +
      'Fix every bug. Reply with one ```js code block containing only the fixed function.',
    grade: (r) => {
      const code = extractCode(r.text)
      const test = `${code}
const a = [10, 2, 33, 4]; const copy = [...a];
const checks = [[[3,1,2],2],[[10,2,33,4],7],[[5],5],[[1,100,1000],100],[[-5,-1,-3,-2],-2.5]];
for (const [input, want] of checks) { const got = median([...input]); if (got !== want) { console.error('fail', JSON.stringify(input), got, want); process.exit(1) } }
median(a); if (JSON.stringify(a) !== JSON.stringify(copy)) { console.error('mutated input'); process.exit(1) }`
      return runSandboxed(test).ok
    }
  },
  {
    name: 'tool-use',
    prompt: 'How much is 250 euros in Indian rupees right now? Use the tools available.',
    tools: [
      {
        type: 'function',
        function: {
          name: 'get_weather',
          description: 'Current weather for a city',
          parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] }
        }
      },
      {
        type: 'function',
        function: {
          name: 'convert_currency',
          description: 'Convert an amount between currencies using live rates',
          parameters: {
            type: 'object',
            properties: { amount: { type: 'number' }, from: { type: 'string', description: 'ISO code' }, to: { type: 'string', description: 'ISO code' } },
            required: ['amount', 'from', 'to']
          }
        }
      }
    ],
    grade: (r) => {
      const call = r.toolCalls.find((c) => c.function?.name === 'convert_currency')
      if (!call) return false
      let args = call.function.arguments
      try {
        if (typeof args === 'string') args = JSON.parse(args)
      } catch {
        return false
      }
      return Number(args.amount) === 250 && String(args.from).toUpperCase() === 'EUR' && String(args.to).toUpperCase() === 'INR'
    }
  },
  {
    name: 'extraction',
    prompt:
      'Extract the candidate details from this note as JSON with exactly the keys "name", "email", "start_date" (YYYY-MM-DD), ' +
      'and "years_experience" (number). Reply with only the JSON.\n\n' +
      'Note: spoke w/ Ananya R. Iyer today — she can join from the 3rd of March 2027. ~6 yrs in backend (Go, Postgres). ' +
      "Contact ananya.iyer@example.org (not the old ananya_r@example.net one).",
    grade: (r) => {
      const match = r.text.match(/\{[\s\S]*\}/)
      if (!match) return false
      try {
        const d = JSON.parse(match[0])
        return (
          /^ananya r\.? iyer$/i.test(String(d.name).trim()) &&
          d.email === 'ananya.iyer@example.org' &&
          d.start_date === '2027-03-03' &&
          Number(d.years_experience) === 6
        )
      } catch {
        return false
      }
    }
  },
  {
    name: 'long-context',
    prompt: `${FILLER.slice(0, 20000)}\nNote from security: the vault code was changed to 7391-QX on Tuesday.\n${FILLER.slice(20000)}\n\nWhat is the current vault code? Reply with only the code.`,
    grade: (r) => /7391-QX/.test(r.text)
  }
]

async function ask(provider, model, task) {
  const endpoint = ENDPOINTS[provider]
  const body = {
    model,
    messages: [{ role: 'user', content: task.prompt }],
    max_tokens: 16384,
    ...(EFFORT[model] ? { reasoning_effort: EFFORT[model] } : {}),
    ...(task.tools ? { tools: task.tools } : {})
  }
  const started = Date.now()
  try {
    const response = await fetch(endpoint.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${endpoint.key}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(240_000)
    })
    const ms = Date.now() - started
    const json = await response.json().catch(() => ({}))
    if (!response.ok) return { ok: false, ms, error: `${response.status} ${JSON.stringify(json).slice(0, 200)}` }
    const message = json.choices?.[0]?.message ?? {}
    return {
      ok: true,
      ms,
      text: String(message.content ?? ''),
      toolCalls: message.tool_calls ?? [],
      inputTokens: json.usage?.prompt_tokens,
      outputTokens: json.usage?.completion_tokens
    }
  } catch (err) {
    return { ok: false, ms: Date.now() - started, error: String(err?.message ?? err) }
  }
}

const models = (process.env.BENCH_MODELS ? process.env.BENCH_MODELS.split(',') : DEFAULT_MODELS).map((m) => {
  const [provider, ...rest] = m.trim().split(':')
  return { provider, model: rest.join(':') }
})

const results = []
for (const { provider, model } of models) {
  if (!ENDPOINTS[provider]?.key) {
    console.log(`skip ${provider}:${model} (no ${provider.toUpperCase()}_API_KEY)`)
    continue
  }
  const row = { provider, model, effort: EFFORT[model] ?? 'not sent', tasks: {}, passed: 0, ms: 0, inputTokens: 0, outputTokens: 0, errors: 0, busyRetries: 0 }
  for (const task of TASKS) {
    // A busy or rate-limited server (429, 502, 503, 504) says nothing about the model's answer, so
    // the same request is retried after a pause; how often that happened is recorded separately.
    let r = await ask(provider, model, task)
    for (let attempt = 1; !r.ok && /^(429|502|503|504)\b/.test(r.error) && attempt <= RETRIES; attempt++) {
      row.busyRetries++
      console.log(`${model.padEnd(42)} ${task.name.padEnd(16)} busy (${r.error.slice(0, 3)}), retry ${attempt}/${RETRIES} in ${RETRY_WAIT_S * attempt}s`)
      await new Promise((resolve) => setTimeout(resolve, RETRY_WAIT_S * attempt * 1000))
      r = await ask(provider, model, task)
    }
    const pass = r.ok && task.grade(r)
    row.tasks[task.name] = r.ok ? (pass ? 'pass' : 'fail') : `error: ${r.error}`
    if (pass) row.passed++
    if (!r.ok) row.errors++
    row.ms += r.ms
    row.inputTokens += r.inputTokens ?? 0
    row.outputTokens += r.outputTokens ?? 0
    console.log(`${model.padEnd(42)} ${task.name.padEnd(16)} ${row.tasks[task.name].slice(0, 80)}  (${(r.ms / 1000).toFixed(1)}s)`)
  }
  results.push(row)
}

console.log('\nModel'.padEnd(44) + 'Passed  Errors  Busy retries  Answer time  Output tokens')
for (const r of results) {
  console.log(
    `${r.model.padEnd(43)} ${`${r.passed}/${TASKS.length}`.padEnd(7)} ${String(r.errors).padEnd(7)} ${String(r.busyRetries).padEnd(13)} ${`${(r.ms / 1000).toFixed(0)}s`.padEnd(12)} ${r.outputTokens}`
  )
}
if (process.argv[2]) writeFileSync(process.argv[2], JSON.stringify({ date: new Date().toISOString(), tasks: TASKS.map((t) => t.name), results }, null, 2))
