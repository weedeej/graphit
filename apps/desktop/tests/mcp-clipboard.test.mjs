// Run node tests/mcp-clipboard.test.mjs against dist or GRAPHIT_TEST_DIST.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { _electron } from 'playwright-core'

test('MCP Server copies the displayed URL and authorization key under desktop permissions', async t => {
  const profile = realpathSync.native(mkdtempSync(join(tmpdir(), 'graphit-clipboard-')))
  t.after(() => rmSync(profile, { recursive: true, force: true, maxRetries: 10 }))
  const workspace = join(profile, 'Example')
  mkdirSync(workspace)
  writeFileSync(join(profile, 'workspace.json'), JSON.stringify({ workspace }))
  const env = { ...process.env, GRAPHIT_CODEX: join(profile, 'missing-codex') }
  delete env.ELECTRON_RUN_AS_NODE
  const main = resolve(env.GRAPHIT_TEST_DIST || 'dist', 'main.cjs')
  const app = await _electron.launch({ env, args: [main, '--user-data-dir=' + profile] })
  try {
    assert.equal(await app.evaluate(({ app }) => app.getPath('userData')), profile)
    // Keep clipboard contents in this process without changing the renderer's permissions.
    await app.evaluate(({ clipboard }) => {
      let text = ''
      clipboard.writeText = value => { text = value }
      clipboard.readText = () => text
    })
    const page = await app.firstWindow()
    const button = name => page.getByRole('button', { name, exact: true })
    await button('Settings').click()
    await button('MCP Server').click()
    const dialog = page.getByRole('dialog', { name: 'Settings', exact: true })
    async function checkCopy(label) {
      const value = await dialog.getByRole('textbox', { name: label, exact: true }).first().inputValue()
      assert.ok(value)
      await button('Copy ' + label).first().click()
      const alert = dialog.getByRole('alert')
      await button('Copied').or(alert).first().waitFor()
      assert.deepEqual(await alert.allTextContents(), [])
      assert.ok(await app.evaluate(({ clipboard }, value) => clipboard.readText() === value, value), label)
    }
    await checkCopy('server URL')
    await button('Create key').click()
    await page.getByRole('checkbox', { name: 'Example', exact: true }).check()
    await button('Create key').click()
    await checkCopy('authorization key')
  } finally {
    await app.close()
  }
})
