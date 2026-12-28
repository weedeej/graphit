import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/** @type {import('../src/shared').Graph} */
export const example = {
  title: 'Workspace overview',
  nodes: [
    { id: 'files', x: 0, y: 128, title: 'Map the workspace',
      instruction: 'List the main files and directories in the selected folder. Skip generated files.' },
    { id: 'docs', x: 414, y: 0, title: 'Read the docs',
      instruction: 'Summarize any project documentation and development instructions you find.' },
    { id: 'structure', x: 414, y: 256, title: 'Inspect the structure',
      instruction: 'Explain how the main files fit together and where a newcomer could start.' },
    { id: 'overview', x: 828, y: 128, title: 'Write a brief',
      instruction: 'Combine the findings into a short overview for someone new to this folder. Reply here only.' },
  ],
  edges: [
    { source: 'files', target: 'docs' }, { source: 'files', target: 'structure' },
    { source: 'docs', target: 'overview' }, { source: 'structure', target: 'overview' },
  ],
}

// Simulate a pre-library save in a disposable profile before its first open.
export function seedExample(profile, workspace, graph = example) {
  mkdirSync(profile, { recursive: true })
  if (['library.json', 'workspace.json', 'graph.json'].some(file => existsSync(join(profile, file)))) {
    throw new Error('Expected a new test profile')
  }
  writeFileSync(join(profile, 'workspace.json'), JSON.stringify({ workspace }), { flag: 'wx' })
  writeFileSync(join(profile, 'graph.json'), JSON.stringify(graph), { flag: 'wx' })
}
