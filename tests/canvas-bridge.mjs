import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

// The desktop host attaches reported additions before sending the updated graph.
export async function installCanvas(page, graph, runs = []) {
  if (runs.length) {
    const { outputFiles } = await build({
      entryPoints: [fileURLToPath(new URL('../src/additions.ts', import.meta.url))],
      bundle: true, write: false, globalName: 'graphitHost',
      footer: { js: 'globalThis.graphitHost = graphitHost' },
    })
    await page.addInitScript({ content: outputFiles[0].text })
  }
  await page.addInitScript(({ graph, runs }) => {
    const project = { id: 'project', folder: 'C:\\Projects\\Example' }
    const canvas = { id: 'canvas', projectId: project.id, graph, progress: [], activity: [] }
    let progress
    const save = async (next, id, groups) => {
      window.saved = structuredClone(next)
      if (groups) canvas.groups = structuredClone(groups)
    }
    window.graphit = {
      load: async () => ({ projects: [project], canvases: [canvas], tabs: [canvas.id], activeId: canvas.id }),
      save,
      setCanvasGroups: async (id, groups) => { canvas.groups = structuredClone(groups) },
      setTabs: async () => {},
      onActivity: () => () => {},
      onPrompt: () => () => {},
      onProgress: callback => { progress = callback; return () => {} },
      run: async (current, id) => {
        for (const event of runs.shift()) {
          if (event === 'pause') {
            await new Promise(resolve => { window.finishRun = resolve })
            continue
          }
          const next = window.graphitHost.withAdditions(current, event.nodeId, event.additions ?? [])
          if (next !== current) await save(next)
          progress(event, id, next !== current ? next : undefined)
          current = next
        }
      },
    }
  }, { graph, runs })
}
