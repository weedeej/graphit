import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { _electron } from 'playwright-core'

// Save the input received by the local agent without echoing context into the conversation.
function appServer() {
  const send = packet => console.log(JSON.stringify(packet))
  const threadId = 'mentions'
  let turns = 0
  require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
    const { method, id, params } = JSON.parse(line)
    if (id === undefined) return
    if (method === 'thread/start') return send({ id, result: { thread: { id: threadId }, cwd: process.cwd() } })
    if (method !== 'turn/start') return send({ id, result: {} })
    const turnId = String(++turns)
    require('node:fs').writeFileSync('input-' + turnId, params.input.map(item => item.text).join('\n'))
    const output = 'Received ' + turnId
    const text = params.outputSchema ? JSON.stringify({ status: 'completed', output, additions: [] }) : output
    const item = { id: turnId, type: 'agentMessage', phase: 'final_answer', text }
    send({ id, result: { turn: { id: turnId, status: 'inProgress' } } })
    send({ method: 'item/completed', params: { threadId, turnId, item } })
    send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } })
  })
}

export function launchMentions(profile, project) {
  writeFileSync(join(project, 'app-server'), '(' + appServer.toString() + ')()')
  const env = { ...process.env, GRAPHIT_CODEX: process.execPath }
  delete env.ELECTRON_RUN_AS_NODE
  return _electron.launch({
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    args: ['.', '--user-data-dir=' + profile], env,
  })
}
