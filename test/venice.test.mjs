// The assistant on a Venice model, against a fake Venice (free, offline): the model list, the tool loop, the key and the history.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createStore } from '../lib/store.mjs'

const sse = (res, chunks) => {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' })
  for (const c of chunks) res.write(`data: ${JSON.stringify(c)}\n\n`)
  res.end('data: [DONE]\n\n')
}

test('a Venice model answers with the app tools, through the key and the setting', async () => {
  const requests = []
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (d) => (body += d))
    req.on('end', () => {
      if (req.url.startsWith('/models')) {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        return res.end(
          JSON.stringify({
            data: [
              { id: 'fake-tools', model_spec: { name: 'Fake Tools', capabilities: { supportsFunctionCalling: true, supportsVision: false }, pricing: { input: { usd: 1 }, output: { usd: 2 } } } },
              { id: 'fake-no-tools', model_spec: { name: 'No tools', capabilities: { supportsFunctionCalling: false } } },
              { id: 'claude-sonnet-5-6', model_spec: { name: 'Claude via Venice', capabilities: { supportsFunctionCalling: true } } },
            ],
          }),
        )
      }
      const b = JSON.parse(body)
      requests.push({ auth: req.headers.authorization, body: b })
      if (requests.length === 1)
        return sse(res, [
          { choices: [{ delta: { content: 'Let me look. ' } }] },
          { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'list_subscriptions', arguments: '{"include' } }] } }] },
          { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '_ended":true}' } }] } }] },
          { usage: { prompt_tokens: 1000, completion_tokens: 100 }, choices: [] },
        ])
      return sse(res, [{ choices: [{ delta: { content: 'You have **one** subscription: Netflix.' } }] }, { usage: { prompt_tokens: 2000, completion_tokens: 50 }, choices: [] }])
    })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  process.env.SUBS_VENICE_URL = `http://127.0.0.1:${server.address().port}`
  const dir = mkdtempSync(join(tmpdir(), 'subs-venice-'))
  try {
    const { veniceModels } = await import('../lib/venice.mjs')
    const list = await veniceModels({ fresh: true })
    assert.deepEqual(list.map((m) => m.id), ['fake-tools']) // only models that call tools, never Claude through Venice

    const { createAssistant } = await import('../lib/assistant.mjs')
    const store = createStore(dir)
    store.saveSub({ name: 'Netflix', price: 13.99, currency: 'EUR', every: 1, unit: 'month', anchor: '2099-01-05' })
    store.saveSettings({ aiModel: 'fake-tools' })
    const events = []
    let done
    const finished = new Promise((r) => (done = r))
    const a = createAssistant({ store, dir, apiBase: () => 'http://127.0.0.1:1', emit: (e) => (events.push(e), (e.type === 'done' || e.type === 'error') && done(e)) })
    const chat = a.newChat()

    // Without a key: a clear error, nothing sent.
    a.send(chat.id, 'What do I pay for?')
    let end = await finished
    assert.equal(end.type, 'error')
    assert.match(end.message.error, /Venice API key/)
    assert.equal(requests.length, 0)

    store.setSecret('veniceKey', 'test-key-1234567890')
    assert.equal(store.get().secrets.veniceKey, 'test-key-1234567890')
    const again = new Promise((r) => (done = r))
    a.send(chat.id, 'And now?')
    end = await again
    assert.equal(end.type, 'done', end.message?.error)
    assert.match(end.message.content, /Let me look\.[\s\S]*one\*\* subscription: Netflix/)
    assert.deepEqual(end.message.tools.map((t) => t.name), ['list_subscriptions'])
    assert.equal(end.message.model, 'fake-tools')
    assert.ok(Math.abs(end.message.cost - (3000 * 1 + 150 * 2) / 1e6) < 1e-9)

    const [first, second] = requests
    assert.equal(first.auth, 'Bearer test-key-1234567890')
    assert.equal(first.body.venice_parameters.include_venice_system_prompt, false)
    assert.equal(first.body.messages[0].role, 'system')
    assert.ok(first.body.tools.some((t) => t.function.name === 'propose_changes'))
    // The earlier exchange is sent as history (the failed reply is left out); the tool's answer goes back to the model.
    assert.deepEqual(first.body.messages.slice(1).map((m) => m.role), ['user', 'user'])
    const toolMsg = second.body.messages.find((m) => m.role === 'tool')
    assert.equal(toolMsg.tool_call_id, 'call_1')
    assert.equal(JSON.parse(toolMsg.content)[0].name, 'Netflix')
  } finally {
    server.close()
    delete process.env.SUBS_VENICE_URL
    rmSync(dir, { recursive: true, force: true })
  }
})
