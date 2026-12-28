// The assistant on a Venice.ai model instead of Claude: Venice's OpenAI-style chat API (https://docs.venice.ai), paid per use from
// the user's own Venice account (their API key, kept in data.json, never sent to the page). Same instructions and the same tools
// as with Claude; here the app runs the tool loop itself: the model asks for a tool, the app answers, until it writes its reply.
const BASE = () => process.env.SUBS_VENICE_URL || 'https://api.venice.ai/api/v1'
const MAX_ROUNDS = 20
const isClaude = (id) => /claude/i.test(String(id))

let listCache = null // { at, models }

/** The Venice models that can be the assistant: they can call tools. Claude is never used through Venice (it runs on the subscription). */
export async function veniceModels({ fresh = false } = {}) {
  if (!fresh && listCache && Date.now() - listCache.at < 3600 * 1000) return listCache.models
  const res = await fetch(`${BASE()}/models?type=text`, { signal: AbortSignal.timeout(15000) })
  if (!res.ok) throw new Error(`Venice answered HTTP ${res.status} for its model list.`)
  const models = ((await res.json()).data ?? [])
    .filter((m) => {
      const c = m?.model_spec?.capabilities ?? {}
      return c.supportsFunctionCalling && !m.model_spec.offline && !/^e2ee-/.test(m.id) && !isClaude(m.id)
    })
    .map((m) => {
      const { capabilities: c, pricing: p, name, availableContextTokens } = m.model_spec
      return {
        id: m.id,
        name: name ?? m.id,
        price: p?.input?.usd >= 0 && p?.output?.usd >= 0 ? { input: p.input.usd, output: p.output.usd } : null,
        vision: !!c.supportsVision,
        effort: c.supportsReasoningEffort === true,
        context: availableContextTokens ?? null,
      }
    })
    .sort((a, b) => a.name.localeCompare(b.name))
  listCache = { at: Date.now(), models }
  return models
}

export const knownVeniceModel = (id) => listCache?.models.find((m) => m.id === id) ?? null

/** Reads the streamed answer: its text, and the tool calls it asks for. */
async function readStream(res, onText) {
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let text = ''
  const calls = []
  let usage = null
  for (;;) {
    const { value, done } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
    let nl
    while ((nl = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, nl).trim()
      buffer = buffer.slice(nl + 1)
      if (!line.startsWith('data:')) continue
      const data = line.slice(5).trim()
      if (data === '[DONE]') continue
      let msg
      try {
        msg = JSON.parse(data)
      } catch {
        continue
      }
      if (msg.usage) usage = msg.usage
      const delta = msg.choices?.[0]?.delta ?? {}
      if (typeof delta.content === 'string' && delta.content) {
        text += delta.content
        onText(delta.content)
      }
      for (const tc of delta.tool_calls ?? []) {
        const i = tc.index ?? calls.length
        calls[i] ??= { id: '', name: '', args: '' }
        if (tc.id) calls[i].id = tc.id
        if (tc.function?.name) calls[i].name += tc.function.name
        if (tc.function?.arguments) calls[i].args += tc.function.arguments
      }
    }
  }
  return { text, calls: calls.filter(Boolean), usage }
}

/**
 * One reply. history: the conversation so far as [{ role: 'user' | 'assistant', content }]; tools: MCP-style { name, description,
 * inputSchema }; callTool(name, args) => { text, isError }. onEvent receives { type: 'text', text } and { type: 'tool', name, input, at }
 * like Claude's runner. Resolves to { text, tools, cost }.
 */
export async function runVenice({ key, model, system, history = [], prompt, images = [], tools, callTool, onEvent = () => {}, signal }) {
  if (!key) throw new Error('No Venice API key yet: add yours in Settings › Assistant (venice.ai › Settings › API).')
  const info = knownVeniceModel(model)
  if (images.length && info && !info.vision) throw new Error(`${info.name} can't look at pictures: pick a model marked "sees pictures" in Settings › Assistant, or send the message without them.`)
  const userContent = images.length ? [{ type: 'text', text: prompt }, ...images.map((i) => ({ type: 'image_url', image_url: { url: `data:${i.mediaType};base64,${i.data}` } }))] : prompt
  const messages = [{ role: 'system', content: system }, ...history, { role: 'user', content: userContent }]
  const fnTools = tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.inputSchema } }))
  let text = ''
  const used = []
  let cost = 0
  const say = (s) => {
    text += s
    onEvent({ type: 'text', text: s })
  }
  for (let round = 0; round < MAX_ROUNDS; round++) {
    const res = await fetch(`${BASE()}/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model,
        messages,
        tools: fnTools,
        stream: true,
        stream_options: { include_usage: true },
        ...(info?.effort ? { reasoning_effort: 'medium' } : {}),
        venice_parameters: { include_venice_system_prompt: false, strip_thinking_response: true },
      }),
      signal,
    }).catch((err) => {
      throw new Error(err.name === 'AbortError' ? 'Stopped.' : `Venice could not be reached: ${err.message}`)
    })
    if (!res.ok) {
      const body = await res.text().catch(() => '')
      let said = body
      try {
        said = JSON.parse(body).error?.message ?? JSON.parse(body).error ?? body
      } catch {}
      if (res.status === 401) throw new Error('Venice refused the API key: check it in Settings › Assistant.')
      if (res.status === 402) throw new Error('Your Venice account has no credit left for this.')
      throw new Error(`Venice answered ${res.status}: ${String(said).slice(0, 300)}`)
    }
    if (text && !text.endsWith('\n\n')) say('\n\n')
    const before = text.length
    const out = await readStream(res, say)
    if (out.usage && info?.price) cost += ((out.usage.prompt_tokens ?? 0) * info.price.input + (out.usage.completion_tokens ?? 0) * info.price.output) / 1e6
    // Some models write their reasoning in <think> tags even when asked not to.
    const cleaned = text.slice(before).replace(/<think>[\s\S]*?<\/think>\s*/g, '')
    if (cleaned !== text.slice(before)) text = text.slice(0, before) + cleaned
    if (!out.calls.length) break
    messages.push({ role: 'assistant', content: out.text || null, tool_calls: out.calls.map((c) => ({ id: c.id, type: 'function', function: { name: c.name, arguments: c.args || '{}' } })) })
    for (const c of out.calls) {
      let args = {}
      let bad = null
      try {
        args = c.args ? JSON.parse(c.args) : {}
      } catch {
        bad = 'The arguments were not valid JSON: send them again.'
      }
      used.push({ name: c.name, at: text.trim().length })
      onEvent({ type: 'tool', name: c.name, input: args, at: text.length })
      const r = bad ? { text: bad, isError: true } : await callTool(c.name, args)
      messages.push({ role: 'tool', tool_call_id: c.id, content: r.text })
    }
    if (round === MAX_ROUNDS - 1) say('\n\n(Stopped after too many tool calls in one reply.)')
  }
  return { text: text.trim(), tools: used, cost }
}
