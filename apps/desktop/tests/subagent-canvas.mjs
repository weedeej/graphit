import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { chromium } from 'playwright-core'
import { installCanvas } from './canvas-bridge.mjs'

const { outputFiles } = await build({
  entryPoints: [fileURLToPath(new URL('../src/renderer.tsx', import.meta.url))],
  bundle: true, write: false, outdir: '.', loader: { '.woff2': 'dataurl' },
})

export function lifecycle(nodeId, attemptId, id, name, state, streaming = false, dispatchId = 'run') {
  const status = state === 'failed' ? 'failed' : ['completed', 'stopped'].includes(state) ? 'completed' : 'running'
  return {
    nodeId, attemptId, id: [dispatchId, attemptId, id].join(':'), kind: 'tool', status,
    text: 'Subagent ' + name + ' · ' + state,
    subagent: { id, name, state, lifecycle: true, ...(streaming && { streaming }) },
  }
}

export async function openCanvas(t, { graph, run, ...saved }) {
  const browser = process.env.CDP_URL ? await chromium.connectOverCDP(process.env.CDP_URL) : await chromium.launch()
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
  await installCanvas(page, graph)
  await page.route('https://graphit.test/', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><div id="root"></div>' }))
  await page.goto('https://graphit.test/')
  await page.evaluate(async ({ run, saved }) => {
    const session = await window.graphit.load()
    const canvas = session.canvases[0]
    Object.assign(canvas, saved)
    canvas.run = { ...run, graph: canvas.graph, canvasId: canvas.id }
    if (run.status === 'running') {
      session.live = {
        runs: [{ canvasId: canvas.id, dispatchId: run.dispatchId, stopping: false }],
        prompts: [], steers: [], chats: [],
      }
    }
    window.graphit.connect = async () => session
    window.graphit.onProgress = send => { window.progress = event => send(event, canvas.id); return () => {} }
    window.graphit.onUsage = send => { window.usage = event => send(event, canvas.id); return () => {} }
    window.graphit.onActivity = send => { window.activity = event => send(event, canvas.id); return () => {} }
  }, { run, saved })
  await page.addStyleTag({ content: outputFiles.find(file => file.path.endsWith('.css')).text })
  await page.addScriptTag({ content: outputFiles.find(file => file.path.endsWith('.js')).text })
  const button = name => page.getByRole('button', { name, exact: true })
  const log = name => button(name).getByRole('region', { name: name + ' activity' })
  await button(graph.nodes[0].title).waitFor()
  return { page, button, log }
}
