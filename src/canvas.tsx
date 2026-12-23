import { useEffect, useMemo, useRef, useState } from 'react'
import {
  Background, BaseEdge, EdgeLabelRenderer, Handle, MarkerType, Position, ReactFlow,
  getBezierPath, useReactFlow, useViewport,
  type Edge as FlowEdge, type EdgeProps, type Node, type NodeProps, type Viewport, type XYPosition,
} from '@xyflow/react'
import {
  Check, Circle, CircleAlert, CircleStop, LoaderCircle, Maximize, Minus, Plus, Redo2, Undo2, X,
} from 'lucide-react'
import type { Edge, Graph, Progress, Step } from './shared'
import { executionOrder } from './plan'

const width = 300
const height = 140
export const fitOptions = { padding: { x: '48px', top: '48px', bottom: '90px' }, maxZoom: 1 } as const
const labels = { running: 'In progress', completed: 'Completed', failed: 'Failed', stopped: 'Stopped' }
const symbols = { running: LoaderCircle, completed: Check, failed: CircleAlert, stopped: CircleStop }

export function Status({ event }: { event?: Progress }) {
  const Icon = event ? symbols[event.status] : Circle
  const label = event ? labels[event.status] : 'Ready'
  return (
    <span className={'status ' + (event?.status ?? '')} title={label} aria-label={label}>
      <Icon size={17} strokeWidth={event?.status === 'completed' ? 3 : 2} />
    </span>
  )
}

type TaskNode = Node<{ step: Step; number: number; event?: Progress }, 'task'>
type Wire = FlowEdge<{ remove: () => void }, 'wire'>

function Task({ data: { step, number, event }, isConnectable }: NodeProps<TaskNode>) {
  return (
    <article className={'task ' + (event?.status ?? '')}>
      <Handle type="target" position={Position.Left} isConnectable={isConnectable} title="Input" />
      <div className="task-title">
        <span className="number">{number}</span>
        <h2>{step.title.trim() || 'Untitled node'}</h2>
        <Status event={event} />
      </div>
      <p>{step.instruction}</p>
      <Handle type="source" position={Position.Right} isConnectable={isConnectable} title="Drag to connect" />
    </article>
  )
}

function Connection({ selected, data, ...props }: EdgeProps<Wire>) {
  const [path, x, y] = getBezierPath({ ...props, targetX: props.targetX - 5 })
  return (
    <>
      <BaseEdge id={props.id} path={path} style={props.style} markerEnd={props.markerEnd} />
      {selected && (
        <EdgeLabelRenderer>
          <button
            className="disconnect nodrag nopan"
            style={{ transform: 'translate(-50%, -50%) translate(' + x + 'px,' + y + 'px)' }}
            aria-label="Remove connection" title="Remove connection" onClick={data?.remove}
          >
            <X size={16} />
          </button>
        </EdgeLabelRenderer>
      )}
    </>
  )
}

const nodeTypes = { task: Task }
const edgeTypes = { wire: Connection }

export const sameEdge = (a: Edge, b: Edge) => a.source === b.source && a.target === b.target

type Props = {
  graph: Graph
  events: Map<string, Progress>
  locked: boolean
  selection: string | Edge | null
  select: (selection: Props['selection']) => void
  edit: (graph: Graph) => void
  undo?: () => void
  redo?: () => void
  remove: () => void
  warn: (message: string) => void
}

function ZoomControls({ onAdjust }: { onAdjust: () => void }) {
  const { zoomIn, zoomOut, fitView, zoomTo } = useReactFlow()
  const { zoom } = useViewport()
  return (
    <div className="toolbar zoom" onClickCapture={onAdjust}>
      <button title="Zoom out" aria-label="Zoom out" onClick={() => zoomOut()}><Minus /></button>
      <button title="Actual size" className="percentage" onClick={() => zoomTo(1)}>{Math.round(zoom * 100)}%</button>
      <button title="Zoom in" aria-label="Zoom in" onClick={() => zoomIn()}><Plus /></button>
      <i />
      <button title="Fit graph" aria-label="Fit graph" onClick={() => fitView(fitOptions)}><Maximize /></button>
    </div>
  )
}

export function Canvas({ graph, events, locked, selection, select, edit, undo, redo, remove, warn }: Props) {
  const frame = useRef<HTMLDivElement>(null)
  const previousView = useRef<Viewport | null>(null)
  const flow = useReactFlow()
  const [drag, setDrag] = useState<{ id: string; position: XYPosition }>()
  const order = useMemo(() => executionOrder(graph), [graph])
  const selectedId = typeof selection === 'string' ? selection : undefined
  const nodes: TaskNode[] = graph.nodes.map((step) => ({
    id: step.id,
    type: 'task',
    width, height,
    selected: step.id === selectedId,
    position: drag?.id === step.id ? drag.position : { x: step.x, y: step.y },
    data: { step, number: order.indexOf(step) + 1, event: events.get(step.id) },
    ariaLabel: step.title.trim() || 'Untitled node',
    ariaRole: 'button',
  }))
  const edges: Wire[] = graph.edges.map((edge) => {
    const selected = !!selection && typeof selection !== 'string' && sameEdge(selection, edge)
    const from = events.get(edge.source)?.status
    const to = events.get(edge.target)?.status
    const active = from === 'completed' && to === 'running'
    const color = selected || active ? '#5148e6' : from === 'completed' ? '#1caa78' : '#989eb7'
    return {
      ...edge, id: edge.source + ':' + edge.target, type: 'wire',
      selected, animated: active, data: { remove },
      style: { stroke: color, strokeWidth: selected ? 2.8 : 2 },
      markerEnd: { type: MarkerType.ArrowClosed, color, markerUnits: 'userSpaceOnUse', width: 16, height: 16 },
    }
  })

  // Bring a selected node into view when the inspector opens without changing the zoom.
  useEffect(() => {
    if (!selectedId) {
      if (previousView.current) void flow.setViewport(previousView.current)
      previousView.current = null
      return
    }
    const node = flow.getNode(selectedId)
    const panel = frame.current
    if (!node || !panel) return
    const view = flow.getViewport()
    function nudge(start: number, size: number, space: number) {
      if (size > space - 56) return (space - size) / 2 - start
      return Math.max(28 - start, Math.min(0, space - 28 - start - size))
    }
    const x = nudge(view.x + node.position.x * view.zoom, width * view.zoom, panel.clientWidth)
    const y = nudge(view.y + node.position.y * view.zoom, height * view.zoom, panel.clientHeight - 74)
    if (x || y) {
      previousView.current ??= view
      void flow.setViewport({ x: view.x + x, y: view.y + y, zoom: view.zoom })
    }
  }, [selectedId, flow])

  function connect(edge: Edge) {
    if (locked || graph.edges.some((existing) => sameEdge(existing, edge))) return
    const next = { ...graph, edges: [...graph.edges, edge] }
    try {
      executionOrder(next)
      edit(next)
    } catch {
      warn('This connection would create a cycle.')
    }
  }

  function add(at?: XYPosition, port?: { id: string; outgoing: boolean }) {
    if (locked || !frame.current) return
    const rect = frame.current.getBoundingClientRect()
    const center = flow.screenToFlowPosition({ x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 })
    const pos = at ?? { x: center.x - width / 2, y: center.y - height / 2 }
    while (graph.nodes.some((n) => Math.abs(n.x - pos.x) < width + 16 && Math.abs(n.y - pos.y) < height + 16)) {
      pos.y += height + 36
    }
    const id = crypto.randomUUID()
    const step = { id, title: '', instruction: '', x: Math.round(pos.x), y: Math.round(pos.y) }
    const edges = [...graph.edges]
    if (port) edges.push(port.outgoing ? { source: port.id, target: id } : { source: id, target: port.id })
    edit({ ...graph, nodes: [...graph.nodes, step], edges })
    select(id)
  }

  return (
    <div className="canvas" ref={frame}>
      <ReactFlow<TaskNode, Wire>
        nodes={nodes} edges={edges} nodeTypes={nodeTypes} edgeTypes={edgeTypes}
        fitView fitViewOptions={fitOptions} minZoom={0.1} maxZoom={2.5}
        nodesConnectable={!locked} nodesDraggable={!locked}
        onMoveStart={(event) => { if (event) previousView.current = null }}
        selectNodesOnDrag={false} deleteKeyCode={null} multiSelectionKeyCode={null}
        onNodeClick={(_, node) => select(node.id)}
        onNodeDrag={(_, node) => setDrag({ id: node.id, position: node.position })}
        onNodeDragStop={(_, node) => {
          setDrag(undefined)
          edit({ ...graph, nodes: graph.nodes.map((n) => n.id === node.id ? { ...n, ...node.position } : n) })
        }}
        onEdgeClick={(_, edge) => !locked && select({ source: edge.source, target: edge.target })}
        onPaneClick={() => select(null)}
        onConnect={({ source, target }) => connect({ source, target })}
        onConnectEnd={(event, state) => {
          if (state.isValid || !state.fromNode || !state.fromHandle ||
              !(event.target instanceof Element) || !event.target.classList.contains('react-flow__pane')) return
          const point = 'changedTouches' in event ? event.changedTouches[0] : event
          const drop = flow.screenToFlowPosition({ x: point.clientX, y: point.clientY })
          const outgoing = state.fromHandle.type === 'source'
          add({ x: drop.x - (outgoing ? 0 : width), y: drop.y - height / 2 }, { id: state.fromNode.id, outgoing })
        }}
        onDoubleClick={(event) => {
          if (event.target instanceof Element && event.target.classList.contains('react-flow__pane')) {
            const point = flow.screenToFlowPosition({ x: event.clientX, y: event.clientY })
            add({ x: point.x - width / 2, y: point.y - height / 2 })
          }
        }}
        zoomOnDoubleClick={false}
        connectionLineStyle={{ stroke: '#554ae8', strokeWidth: 2 }}
      >
        <Background gap={20} size={1.15} color="var(--dot)" />
      </ReactFlow>
      <ZoomControls onAdjust={() => { previousView.current = null }} />
      <div className="toolbar edits">
        <button title="Undo (Ctrl+Z)" aria-label="Undo" onClick={undo} disabled={!undo}><Undo2 /></button>
        <button title="Redo (Ctrl+Shift+Z)" aria-label="Redo" onClick={redo} disabled={!redo}><Redo2 /></button>
        <i />
        <button className="add" onClick={() => add()} disabled={locked}><Plus /> Add node</button>
      </div>
    </div>
  )
}
