import { useState } from 'react'
import { createRoot } from 'react-dom/client'
import { ReactFlow, ReactFlowProvider, type Node, type NodeProps } from '@xyflow/react'
import '@xyflow/react/dist/style.css'
import '../src/editor.css'
import '../src/shell.css'
import '../src/canvas-controls.css'
import { CanvasGroup, GroupSelectionButton } from '../src/canvas-group-node'
import { useCanvasGroups } from '../src/canvas-groups'
import { CanvasMiniMap } from '../src/canvas-minimap'
import { columnSpacing, height, rowSpacing, width } from '../src/layout'
import type { CanvasGroupState, Progress, Step } from '../src/shared'

type Task = Node<{ step: Step; event: Progress; waiting: boolean }, 'task'>

function task(id: string, column: number, row: number, status: Progress['status'], waiting = false): Task {
  const x = 60 + column * columnSpacing
  const y = 120 + row * rowSpacing
  return {
    id, type: 'task', position: { x, y }, width, height, selected: column === 0,
    data: { step: { id, title: id, instruction: '', x, y }, event: { nodeId: id, status }, waiting },
  }
}

const nodeTypes = {
  canvasGroup: CanvasGroup,
  task: ({ data }: NodeProps<Task>) => (
    <article className={'task ' + (data.waiting ? 'waiting' : data.event.status)} style={{ color: 'var(--state)' }}>
      {data.step.title}
    </article>
  ),
}

function Fixture() {
  const [status, setStatus] = useState<Progress['status']>('running')
  const [groupState, setGroups] = useState<CanvasGroupState[]>([])
  const groups = useCanvasGroups([
    task('Draft', 0, 0, 'completed'), task('Review', 0, 1, status),
    task('Approval', 2, 0, 'running', true), task('Release', 2, 1, 'stopped'),
  ], [], groupState, setGroups)
  return (
    <main className="workbench">
      <nav className="sidebar" style={{ width: 'var(--sidebar-width)' }} />
      <section className="canvas-page">
        <div className="workspace-body">
          <div className="canvas">
            <ReactFlow nodes={groups.nodes} nodeTypes={nodeTypes} panOnDrag={false} selectionOnDrag>
              <CanvasMiniMap onAdjust={() => {}} />
            </ReactFlow>
            <div className="toolbar">
              {groups.groupSelection && <GroupSelectionButton onGroup={groups.groupSelection} />}
              <button className="add" onClick={() => setStatus('failed')}>Fail review</button>
            </div>
          </div>
          <aside className="node-inspector" />
        </div>
      </section>
    </main>
  )
}

createRoot(document.querySelector('#root')!).render(<ReactFlowProvider><Fixture /></ReactFlowProvider>)
