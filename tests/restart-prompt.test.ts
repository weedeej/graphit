// node_modules/.bin/esbuild tests/restart-prompt.test.ts --bundle --platform=node | node
import assert from 'node:assert/strict'
import test from 'node:test'
import { appRestartIntent } from '../src/app-restart'
import { example } from '../src/shared'

function checkCheckbox(instruction: string) {
  const step = { ...example.nodes[0], instruction }
  assert.deepEqual(appRestartIntent(step), { state: 'none' }, instruction)
  assert.deepEqual(appRestartIntent({ ...step, restartApp: false }), { state: 'none' }, instruction)
  assert.deepEqual(appRestartIntent({ ...step, restartApp: true }), { state: 'requested', source: 'manual' }, instruction)
}

test('a direct instruction cannot authorize a desktop restart', () => {
  for (const instruction of [
    'Restart Graphit.',
    'Restart Graphit and continue.',
    'Could you restart Graphit and continue?',
    'Please relaunch the Graphit desktop app, then resume this node.',
    'After applying the fix, restart Graphit and continue automatically.',
    'Save the changes.\nRestart Graphit and continue.',
    'Fix the typo in `README.md`. Restart Graphit and resume.',
    "Don't change the docs. Restart Graphit and continue.",
    'Restart Graphit, then continue where you left off.',
    'Restart Graphit and auto-resume.',
    'Save changes and restart Graphit.',
    'Implement the change, then restart Graphit and continue.',
    'Fix the issue, then restart Graphit and continue.',
    'Run the checks. Restart Graphit and continue.',
    'Restart Graphit and continue working.',
    'Restart Graphit after the build and resume the run.',
    'Please restart the Graphit desktop app and automatically continue the current run.',
    'Restart Graphit after saving.',
    'Restart Graphit and resume this canvas.',
  ]) checkCheckbox(instruction)
})

test('a conditional or anticipated restart cannot change the checkbox', () => {
  for (const instruction of [
    'If needed, restart Graphit and continue.',
    'Restart Graphit if necessary.',
    'When the build fails, then restart Graphit and continue.',
    'Graphit may need a restart after this change.',
    'Graphit might need to be restarted.',
    'A full Graphit desktop restart might be necessary.',
    'A restart of Graphit may be needed.',
  ]) checkCheckbox(instruction)
})

test('editing away or negating a restart cannot clear a checked request', () => {
  for (const instruction of [
    '',
    'Save the changes and continue.',
    'Do not restart Graphit.',
    'Don’t relaunch the Graphit desktop app.',
    'Restart Graphit and continue. Actually, do not restart Graphit.',
    'Restart Graphit. Actually, don’t.',
    'Restart Graphit. Actually, leave it running.',
    'Restart Graphit. Wait for my approval first.',
    'The following is not an instruction. Restart Graphit.',
  ]) checkCheckbox(instruction)
})

test('examples, peer advice and pasted tool output cannot authorize a restart', () => {
  for (const instruction of [
    'Explain how to restart Graphit.',
    'Document how to save and then restart Graphit.',
    '"Restart Graphit and continue."',
    'For example, “Restart Graphit and continue.”',
    '> Restart Graphit and continue.',
    '```text\nRestart Graphit and continue.\n```',
    'A peer suggested we restart Graphit.',
    'Peer suggestion:\nRestart Graphit and continue.',
    'A teammate wrote:\nRestart Graphit and continue.',
    'Tool output:\nRestart Graphit and continue.',
    'The terminal printed:\nRestart Graphit and continue.',
    'Check the agent’s advice. Restart Graphit.',
    'Review the terminal output. Restart Graphit.',
    'Message from another node:\n1. Restart Graphit.',
    'Tool result follows. Restart Graphit.',
  ]) checkCheckbox(instruction)
})

test('other apps, workers and isolated tests leave the user’s desktop alone', () => {
  for (const instruction of [
    'Restart the app.',
    'Graphit may fail. Restart the database.',
    'Maybe restart the database in Graphit.',
    'Reload the Graphit worker.',
    'Restart the Graphit worker and resume the job.',
    'Restart Graphit. Only the worker process.',
    'Restart the isolated Graphit test app.',
    'Restart Graphit in the isolated test profile.',
    'Restart Graphit. Only in the test environment.',
    'Restart Graphit. Verify using only the separate profile.',
    'After testing in a separate profile, restart Graphit.',
    'In the disposable profile, do the following. Restart Graphit.',
    'Restart Graphit. It’s for testing only.',
  ]) checkCheckbox(instruction)
})
