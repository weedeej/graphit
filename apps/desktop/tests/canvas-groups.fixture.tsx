import { useState } from 'react'
import { createRoot } from 'react-dom/client'
import { Handle, Position, ReactFlow, ReactFlowProvider, type Node, type NodeProps, type OnNodeDrag } from '@xyflow/react'
import '@xyflow/react/dist/style.css'
import '../src/editor.css'
import '../src/shell.css'
import '../src/canvas-controls.css'
import { CanvasGroup, GroupSelectionButton } from '../src/canvas-group-node'
import { useCanvasGroups } from '../src/canvas-groups'
import { width, height, columnSpacing, rowSpacing } from '../src/layout'
import type { CanvasGroupState, Progress, Step } from '../src/shared'

type Task = Node<{ step: Step; event?: Progress }, 'task'>

function task(id: string, column: number, row: number, output?: string): Task {
  const x = 60 + column * columnSpacing
  const y = 120 + row * rowSpacing
  return {
    id, type: 'task', ariaLabel: id, ariaRole: 'button',
    position: { x, y }, width, height, measured: { width, height }, selected: !!output,
    data: {
      step: { id, title: id, instruction: '', x, y },
      event: output ? { nodeId: id, status: 'completed', output } : undefined,
    },
  }
}

const tasks = [
  task('start', 0, .5), task('draft', 1, 0, 'Draft saved'),
  task('review', 1, 1, 'Review complete'), task('finish', 2, .5),
]
const edges = [
  ['start', 'draft'], ['start', 'review'], ['draft', 'review'], ['draft', 'finish'], ['review', 'finish'],
].map(([source, target]) => ({ id: source + ':' + target, source, target }))
const errors: string[] = []

const nodeTypes = {
  canvasGroup: CanvasGroup,
  task: ({ data }: NodeProps<Task>) => (
    <article className="task">
      <Handle type="target" position={Position.Left} />
      {data.step.title} {data.event?.output}
      <Handle type="source" position={Position.Right} />
    </article>
  ),
}

function Fixture() {
  const [nodes, setNodes] = useState(tasks)
  const [wire, inspect] = useState<(typeof edges)[number]>()
  const [groupState, setGroups] = useState<CanvasGroupState[]>([])
  const groups = useCanvasGroups(nodes, edges, groupState, setGroups)
  Object.assign(window, { graph: { nodes, edges }, errors })
  const move: OnNodeDrag = (_, _node, moved) => {
    const positions = groups.positions(moved)
    setNodes(nodes.map(node => ({ ...node, position: positions.get(node.id) ?? node.position })))
  }
  return (
    <div className="canvas">
      <ReactFlow nodes={groups.nodes} edges={groups.edges} nodeTypes={nodeTypes}
        onError={(_, message) => errors.push(message)}
        panOnDrag={false} panActivationKeyCode="Space" selectionOnDrag
        selectNodesOnDrag={false} onNodeDrag={move} onNodeDragStop={move}
        onEdgeClick={(_, edge) => inspect(groups.originalEdge(edge))}
        onNodeClick={(_, node) => {
          if (node.type === 'task') setNodes(nodes.map(n => ({ ...n, selected: n.id === node.id })))
        }}
      />
      {wire && <output className="toolbar">{wire.source} to {wire.target}</output>}
      {groups.groupSelection && <div className="toolbar"><GroupSelectionButton onGroup={groups.groupSelection} /></div>}
    </div>
  )
}

createRoot(document.querySelector('main')!).render(<ReactFlowProvider><Fixture /></ReactFlowProvider>)
