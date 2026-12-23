import type { CodexAnswer, CodexPrompt } from './codex-request'

export type Addition = { title: string; description: string }
export type Step = {
  id: string
  title: string
  instruction: string
  x: number
  y: number
  additionOf?: string
}
export type Edge = { source: string; target: string }
export type Graph = { title: string; nodes: Step[]; edges: Edge[] }

export function additionKey(title: string, description: string) {
  return JSON.stringify([title, description].map(text => text.trim().replace(/\s+/g, ' ').toLowerCase()))
}

export const example: Graph = {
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

export type PromptRequest = { id: number; prompt: CodexPrompt }
export type Progress = {
  nodeId: string
  status: 'running' | 'completed' | 'failed' | 'stopped'
  output?: string
  additions?: Addition[]
}

export interface Graphit {
  load(): Promise<{ workspace: string; graph: Graph | null }>
  chooseWorkspace(): Promise<string | null>
  save(graph: Graph): Promise<void>
  run(graph: Graph): Promise<void>
  stop(): Promise<void>
  answerPrompt(id: number, answer: CodexAnswer | null): Promise<void>
  onPrompt(callback: (request: PromptRequest | null) => void): () => void
  onProgress(callback: (event: Progress) => void): () => void
}

declare global {
  interface Window {
    graphit: Graphit
  }
}
