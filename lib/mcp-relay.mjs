// The MCP server Claude Code starts for each reply (see claude.mjs). It only relays: the tool list and every tool call go to the
// app (SUBS_API, its local HTTP server), where the tools are defined (assistant.mjs). MCP over stdio: one JSON-RPC message per line.
const API = process.env.SUBS_API
const CHAT_ID = process.env.SUBS_CHAT_ID || null
const PROTOCOL = '2025-06-18'

const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\n')

async function api(path, body) {
  const res = await fetch(`${API}${path}`, {
    method: body ? 'POST' : 'GET',
    headers: body ? { 'content-type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  })
  if (!res.ok) throw new Error(`${res.status} ${await res.text()}`)
  return res.json()
}

async function onMessage(msg) {
  const { id, method, params } = msg
  if (id === undefined) return // a notification
  try {
    if (method === 'initialize') {
      return send({ jsonrpc: '2.0', id, result: { protocolVersion: params?.protocolVersion ?? PROTOCOL, capabilities: { tools: {} }, serverInfo: { name: 'subs', version: '0.1.0' } } })
    }
    if (method === 'ping') return send({ jsonrpc: '2.0', id, result: {} })
    if (method === 'tools/list') return send({ jsonrpc: '2.0', id, result: { tools: (await api('/api/tools')).tools } })
    if (method === 'tools/call') {
      const { text, isError } = await api('/api/tools/call', { name: params.name, arguments: params.arguments ?? {}, chatId: CHAT_ID })
      return send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text }], isError: !!isError } })
    }
    send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Unknown method ${method}` } })
  } catch (err) {
    if (method === 'tools/call') send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: `Tool failed: ${err.message}` }], isError: true } })
    else send({ jsonrpc: '2.0', id, error: { code: -32603, message: err.message } })
  }
}

let buffer = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buffer += chunk
  let nl
  while ((nl = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, nl).trim()
    buffer = buffer.slice(nl + 1)
    if (!line) continue
    try {
      onMessage(JSON.parse(line))
    } catch {
      // not JSON
    }
  }
})
process.stdin.on('end', () => process.exit(0))
