// Run node tests/external-git-renderer.test.mjs with Playwright Chromium installed.
import assert from 'node:assert/strict'
import test from 'node:test'
import { build } from 'esbuild'
import { chromium } from 'playwright-core'

const { outputFiles } = await build({
  stdin: {
    loader: 'tsx', resolveDir: import.meta.dirname,
    contents: `
      import { createRoot } from 'react-dom/client'
      import { GitButton } from '../src/git-inspector'
      import { ComparisonButton } from '../src/comparison-view'
      const project = { id: 'web', folder: '/web' }
      const experiment = { projectId: 'web', checkout: { root: '/web' } }
      const projects = [project, { id: 'trial', folder: '/trial', experiment }]
      createRoot(document.querySelector('main')).render(<>
        <GitButton chatId="notes" projectId="web" />
        <ComparisonButton projects={projects} projectId="web" />
      </>)
    `,
  },
  jsx: 'automatic', bundle: true, write: false, outdir: '.', loader: { '.woff2': 'dataurl' },
})

async function editor(t) {
  const browser = process.env.CDP_URL ? await chromium.connectOverCDP(process.env.CDP_URL) : await chromium.launch()
  t.after(() => browser.close())
  const page = await browser.newPage()
  await page.setContent('<main></main>')
  await page.evaluate(() => {
    const listeners = new Set()
    window.graphit = {
      onGitChanged(handler) { listeners.add(handler); return () => listeners.delete(handler) },
    }
    window.push = update => listeners.forEach(handler => handler(update))
  })
  await page.addStyleTag({ content: outputFiles.find(file => file.path.endsWith('.css')).text })
  await page.addScriptTag({ content: outputFiles.find(file => file.path.endsWith('.js')).text })
  const button = name => page.getByRole('button', { name, exact: true })
  return { page, button }
}

test('an open Quick Chat diff ignores an older read and follows overlapping checkout updates', async t => {
  const { page, button } = await editor(t)
  await page.evaluate(() => {
    const repo = { root: '/web', branch: 'main', head: 'head', changes: [{ path: 'notes.md', group: 'unstaged' }] }
    window.graphit.gitChanges = async () => [repo]
    const review = { revision: 'initial', diff: '@@ -1 +1 @@\n-Old\n+New\n', changes: [], comments: [] }
    window.graphit.gitReview = (target, file) => new Promise(resolve => {
      window.respond = () => {
        const update = { kind: 'review', file, target, review: { ...review, revision: 'new', comments: [{ line: 2, text: 'New note' }] } }
        window.push(update)
        window.push({ ...update, target: { ...target, chatId: 'other' }, review })
        resolve(review)
      }
    })
    window.stage = () => {
      window.graphit.gitChanges = () => new Promise(resolve => { window.oldList = () => resolve([repo]) })
      window.push({ kind: 'checkout', root: '/web', path: 'notes.md' })
      window.graphit.gitChanges = async () => [{ ...repo, changes: [{ path: 'notes.md', group: 'staged' }] }]
      window.push({ kind: 'checkout', root: '/web', path: 'other.md' })
    }
  })
  await button('Git changes').click()
  await button('Diff for notes.md').click()
  await page.waitForFunction(() => !!window.respond)
  await page.evaluate(() => window.respond())
  await page.getByText('New note').waitFor()
  await page.evaluate(() => window.stage())
  const staged = page.getByRole('group', { name: 'Staged', exact: true })
  await staged.waitFor()
  await page.evaluate(() => window.oldList())
  assert.equal(await staged.isVisible(), true)
})

test('a checkout change invalidates a combined review but retains current choices in the open comparison', async t => {
  const { page, button } = await editor(t)
  await page.evaluate(() => {
    const file = { path: 'title.md', diff: '@@ -1 +1 @@\n-A\n+B\n', changes: [{ id: 'title', start: 1, end: 3 }] }
    const trial = { id: 'trial', base: 'head', branch: 'trial', files: [file] }
    const comparison = { root: '/web', branch: 'main', head: 'head', revision: 'before', alternatives: [trial], evidence: [] }
    window.graphit.compareExperiments = async () => comparison
    window.graphit.adoptExperiments = async () => ({ diff: file.diff, conflicts: [], token: 'old' })
  })
  await button('Compare alternatives').click()
  const title = page.getByRole('checkbox', { name: 'title.md', exact: true })
  await title.check()
  await button('Review combined diff').click()
  await button('Apply locally').waitFor()
  await page.evaluate(() => window.push({ kind: 'checkout', root: '/unrelated' }))
  assert.equal(await button('Apply locally').isVisible(), true)
  await page.evaluate(() => window.push({ kind: 'checkout', root: '/web' }))
  await title.waitFor()
  assert.equal(await title.isChecked(), true)
  assert.equal(await button('Apply locally').count(), 0)
  await page.evaluate(async () => {
    const before = await window.graphit.compareExperiments()
    window.graphit.compareExperiments = async () => ({ ...before, alternatives: [{ ...before.alternatives[0], files: [] }] })
    window.push({ kind: 'checkout', root: '/trial' })
  })
  await page.getByText('No changes').waitFor()
  assert.equal(await button('Review combined diff').isDisabled(), true)
})
