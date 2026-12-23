export type Step = { id: string; title: string; instruction: string; x: number; y: number }
export type Edge = { source: string; target: string }
export type Graph = { title: string; nodes: Step[]; edges: Edge[] }
export type Access = 'read-only' | 'workspace-write'
export type Progress = {
  nodeId: string
  status: 'running' | 'completed' | 'failed' | 'stopped'
  output?: string
}

export interface Graphit {
  load(): Promise<{ workspace: string; graph: Graph | null }>
  chooseWorkspace(): Promise<string | null>
  save(graph: Graph): Promise<void>
  run(graph: Graph, access: Access): Promise<void>
  stop(): Promise<void>
  onProgress(callback: (event: Progress) => void): () => void
}

declare global {
  interface Window {
    graphit: Graphit
  }
}
