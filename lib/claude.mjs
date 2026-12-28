// Claude through the Claude subscription: each reply runs the Claude Code program once, headless
// (claude -p, streaming JSON). It counts against the subscription's usage limits instead of costing money per token. Conversations
// continue a Claude Code session (--session-id, then --resume). Claude gets only this app's tools, through a small MCP server
// (mcp-relay.mjs) that calls back into the app; never Claude Code's own file or shell tools.
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const MODEL = process.env.SUBS_MODEL || 'claude-sonnet-5-6'
/** The Claude models the assistant can use, through Claude Code on the user's Claude subscription. */
export const CLAUDE_MODELS = { 'claude-sonnet-5-6': 'Claude Sonnet 5.6', 'claude-opus-5-6': 'Claude Opus 5.6', 'claude-haiku-5-5': 'Claude Haiku 5.5' }
const TIMEOUT_MS = 10 * 60 * 1000
const RELAY = join(dirname(fileURLToPath(import.meta.url)), 'mcp-relay.mjs')

export class ClaudeError extends Error {
  constructor(kind, message) {
    super(message)
    this.kind = kind
  }
}

/** The Claude Code program: SUBS_CLAUDE_PATH if set, else the newest copy bundled with the VS Code extension, else `claude` on the PATH. */
export function findClaudeCode() {
  if (process.env.SUBS_CLAUDE_PATH) return process.env.SUBS_CLAUDE_PATH
  const extensions = join(homedir(), '.vscode', 'extensions')
  try {
    const found = readdirSync(extensions)
      .map((d) => ({ d, v: (d.match(/^anthropic\.claude-code-(\d+)\.(\d+)\.(\d+)/) ?? []).slice(1).map(Number) }))
      .filter((x) => x.v.length === 3)
      .map((x) => ({ ...x, exe: join(extensions, x.d, 'resources', 'native-binary', process.platform === 'win32' ? 'claude.exe' : 'claude') }))
      .filter((x) => existsSync(x.exe))
      .sort((a, b) => b.v[0] - a.v[0] || b.v[1] - a.v[1] || b.v[2] - a.v[2])
    if (found.length) return found[0].exe
  } catch {
    // no VS Code extensions folder
  }
  const local = join(homedir(), '.local', 'bin', process.platform === 'win32' ? 'claude.exe' : 'claude')
  return existsSync(local) ? local : process.platform === 'win32' ? 'claude.exe' : 'claude'
}

// Claude Code runs in an empty folder of its own, so no project instructions or settings are picked up. Its sessions are kept under
// ~/.claude/projects/<this folder>, which is what --resume reads.
const workDir = () => {
  const dir = join(tmpdir(), 'subscriptions-claude')
  mkdirSync(dir, { recursive: true })
  return dir
}

function explain(text) {
  if (/usage limit|limit reached|rate limit|resets? (at|in)/i.test(text)) return new ClaudeError('limit', `Your Claude subscription's usage limit was reached: ${text.slice(0, 200)}`)
  if (/not logged in|log ?in|authenticat|\/login/i.test(text)) return new ClaudeError('login', 'Claude Code is not signed in to your Claude subscription. Open Claude Code once and sign in.')
  if (/no conversation found|session.*not found/i.test(text)) return new ClaudeError('no_session', text.slice(0, 200))
  return null
}

/**
 * One reply. `api`: the app's address, which the MCP relay calls back into; `chatId`: the chat it belongs to (proposals are shown
 * there). onEvent receives { type: 'text', text } as the reply is written and { type: 'tool', name, input, at }.
 * Resolves to { text, tools, sessionId, ms }.
 */
export async function runClaude({ system, prompt, sessionId, resume = false, api, chatId, images = [], model = MODEL, effort = 'medium', onEvent = () => {}, signal }) {
  const exe = findClaudeCode()
  const dir = workDir()
  const promptFile = join(dir, `system-${randomUUID()}.txt`)
  writeFileSync(promptFile, system, 'utf8')
  const mcpFile = join(dir, `mcp-${randomUUID()}.json`)
  // ELECTRON_RUN_AS_NODE makes the app's own program act as plain Node for the relay.
  writeFileSync(mcpFile, JSON.stringify({ mcpServers: { subs: { command: process.execPath, args: [RELAY], env: { SUBS_API: api, SUBS_CHAT_ID: String(chatId), ELECTRON_RUN_AS_NODE: '1' } } } }), 'utf8')
  const args = [
    '-p',
    '--output-format', 'stream-json',
    '--verbose',
    '--include-partial-messages',
    '--model', model,
    '--effort', effort,
    '--system-prompt-file', promptFile,
    '--setting-sources', '',
    '--tools', '',
    '--strict-mcp-config',
    '--disable-slash-commands',
    '--mcp-config', mcpFile,
    '--allowedTools', 'mcp__subs',
    // With pictures, the message goes in as JSON (pictures and text together) instead of plain text.
    ...(images.length ? ['--input-format', 'stream-json'] : []),
    ...(resume ? ['--resume', sessionId] : ['--session-id', sessionId]),
  ]
  // An API key in the environment would make Claude Code bill it instead of the subscription.
  const env = { ...process.env, CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' }
  delete env.ANTHROPIC_API_KEY
  delete env.ANTHROPIC_AUTH_TOKEN
  delete env.ELECTRON_RUN_AS_NODE

  const started = Date.now()
  const tools = []
  let text = ''
  let result = null
  let stderr = ''
  let lastLines = ''

  function handle(msg) {
    if (msg.type === 'stream_event') {
      const ev = msg.event
      if (ev?.type === 'content_block_delta' && ev.delta?.type === 'text_delta') {
        text += ev.delta.text
        onEvent({ type: 'text', text: ev.delta.text })
      } else if (ev?.type === 'content_block_start' && ev.content_block?.type === 'text' && text && !text.endsWith('\n\n')) {
        text += '\n\n' // a new block of text after a tool call
        onEvent({ type: 'text', text: '\n\n' })
      }
    } else if (msg.type === 'assistant') {
      for (const block of msg.message?.content ?? []) {
        if (block.type === 'tool_use') {
          const name = String(block.name).replace(/^mcp__subs__/, '')
          tools.push({ name, input: block.input, at: text.length })
          onEvent({ type: 'tool', name, input: block.input, at: text.length })
        }
      }
    } else if (msg.type === 'result') result = msg
  }

  try {
    await new Promise((resolve, reject) => {
      const child = spawn(exe, args, { cwd: dir, env, windowsHide: true })
      const stop = (err) => {
        child.kill()
        reject(err)
      }
      const timer = setTimeout(() => stop(new ClaudeError('timeout', 'Claude took too long to answer. Try again.')), TIMEOUT_MS)
      const onAbort = () => stop(new ClaudeError('cancelled', 'Stopped.'))
      signal?.addEventListener('abort', onAbort, { once: true })
      let buffer = ''
      child.stdout.setEncoding('utf8')
      child.stdout.on('data', (chunk) => {
        buffer += chunk
        let nl
        while ((nl = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, nl).trim()
          buffer = buffer.slice(nl + 1)
          if (!line) continue
          lastLines = (lastLines + '\n' + line).slice(-2000)
          try {
            handle(JSON.parse(line))
          } catch {
            // not JSON
          }
        }
      })
      child.stderr.setEncoding('utf8')
      child.stderr.on('data', (d) => (stderr += d))
      child.on('error', (err) => {
        clearTimeout(timer)
        reject(err.code === 'ENOENT' ? new ClaudeError('missing', 'Claude Code was not found. Install the Claude Code extension in VS Code, or set SUBS_CLAUDE_PATH.') : new ClaudeError('request', `Claude Code could not start: ${err.message}`))
      })
      child.on('close', () => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        resolve()
      })
      child.stdin.end(
        images.length
          ? JSON.stringify({
              type: 'user',
              message: { role: 'user', content: [...images.map((i) => ({ type: 'image', source: { type: 'base64', media_type: i.mediaType, data: i.data } })), { type: 'text', text: prompt }] },
            }) + '\n'
          : prompt,
        'utf8',
      )
    })
  } finally {
    rmSync(promptFile, { force: true })
    rmSync(mcpFile, { force: true })
  }

  if (!result) {
    const said = `${stderr}\n${lastLines}`.trim()
    throw explain(said) ?? new ClaudeError('request', `Claude Code failed: ${said.slice(0, 400) || 'no output'}`)
  }
  if (result.is_error || result.subtype !== 'success') {
    const said = typeof result.result === 'string' ? result.result : JSON.stringify(result.errors ?? result.subtype)
    throw explain(said) ?? new ClaudeError('request', `Claude Code failed (${result.subtype ?? 'error'}): ${said.slice(0, 400)}`)
  }
  const lead = text.length - text.trimStart().length
  return {
    text: text.trim() || (typeof result.result === 'string' ? result.result : ''),
    tools: tools.map((t) => ({ ...t, at: Math.max(0, Math.min(t.at - lead, text.trim().length)) })),
    sessionId: result.session_id ?? sessionId,
    ms: Date.now() - started,
  }
}
