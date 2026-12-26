import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  Background, BaseEdge, EdgeLabelRenderer, Handle, MarkerType, Position, ReactFlow, SelectionMode,
  getBezierPath, getNodesBounds, getViewportForBounds, useReactFlow, useStore, useViewport,
  type Edge as FlowEdge, type EdgeProps, type Node, type NodeProps, type Viewport, type XYPosition,
} from '@xyflow/react'
import {
  Check, Circle, CircleAlert, CircleQuestionMark, CircleStop, LoaderCircle, Maximize, Minus, Network, Play, Plus, Redo2, Undo2, Unlink2, X,
} from 'lucide-react'
import type { Activity, Edge, Graph, Progress, Step } from './shared'
import { ActivityEntry, ActivityFeed } from './activity-entry'
import type { BuildDecision } from './build-needs'
import { selectCardDetail } from './card-detail'
import './card-detail.css'
import { connectionStatuses, ConnectionStatus, type WireStatus } from './connection-status'
import { dependencyTrace } from './dependency-trace'
import './dependency-trace.css'
import { executionOrder, runPath, startNodeId } from './plan'
import { arrangeGraph, width, height, rowSpacing } from './layout'
import { inheritedSelection, lastModelSettings } from './model-preferences'

const fitPadding = { x: '48px', top: '48px', bottom: '90px' } as const
const minZoom = 0.1
const cardGap = 16
const stackSpacing = height + 36
export const waitingLabel = 'Waiting for input'
const labels = {
  running: 'In progress', waiting: waitingLabel, completed: 'Completed', failed: 'Failed', stopped: 'Stopped', rejected: 'Rejected',
}
const symbols = {
  running: LoaderCircle, waiting: CircleQuestionMark, completed: Check, failed: CircleAlert, stopped: CircleStop, rejected: CircleAlert,
}

export function Status({ event, rejected, waiting }: { event?: Progress; rejected?: boolean; waiting?: boolean }) {
  const status = rejected ? 'rejected' : waiting ? 'waiting' : event?.status
  const Icon = status ? symbols[status] : Circle
  const label = status ? labels[status] : 'Ready'
  return (
    <span className={'status ' + (status ?? '')} title={label} aria-label={label}>
      <Icon size={17} strokeWidth={status === 'completed' ? 3 : 2} />
    </span>
  )
}

type TaskNode = Node<{
  step: Step; start: boolean; number?: number; blockedReason?: string; event?: Progress; waiting: boolean; dismiss?: () => void
  activity?: readonly Activity[]
  questions?: ReactNode
  maxHeight?: number
}, 'task'>
type Wire = FlowEdge<{ remove: () => void; status?: WireStatus }, 'wire'>

function taskTitle(step: Step, start: boolean) {
  return step.title.trim() || (start ? 'Start Node' : 'Untitled node')
}

function Task({ data: { step, start, number, blockedReason, event, waiting, dismiss, activity, questions, maxHeight }, isConnectable }: NodeProps<TaskNode>) {
  const detail = useStore(selectCardDetail)
  const addition = !!step.additionOf
  const title = taskTitle(step, start)
  const disconnected = !addition && !step.rejected && number === undefined
    ? blockedReason ?? 'Outside the start path' : undefined
  const state = addition ? 'addition' : step.pending ? 'pending' : step.rejected ? 'rejected' : waiting ? 'waiting' : event?.status
  const startTitle = start && title.toLowerCase() === 'start node'
  const style = { minHeight: height, maxHeight, '--task-height': height + 'px' }
  return (
    <article
      data-detail={detail}
      className={['task', state, start && 'start', disconnected && 'disconnected',
        dismiss && 'unread', maxHeight && maxHeight <= stackSpacing && 'compact'].filter(Boolean).join(' ')}
      style={style}
      onPointerEnter={dismiss} onPointerLeave={dismiss}
    >
      {start && !startTitle && <span className="start-label"><Play fill="currentColor" />Start Node</span>}
      {step.pending && <span className="pending-badge">Pending</span>}
      <Handle type="target" position={Position.Left} isConnectable={isConnectable} title={addition ? undefined : 'Input'} />
      <div className="task-title">
        {!addition && !step.rejected && (
          <span className="number" title={disconnected}>
            {disconnected ? <Unlink2 aria-label={disconnected} /> : startTitle ? <Play fill="currentColor" /> : number}
          </span>
        )}
        <h2 title={title}>{title}</h2>
        {!addition && !disconnected && !step.pending && <Status event={event} rejected={step.rejected} waiting={waiting} />}
      </div>
      {step.instruction && <p>{step.instruction}</p>}
      {!!activity?.length && (
        <ActivityFeed activity={activity} className="task-activity nowheel nodrag nopan"
          role="region" aria-label={title + ' activity'} tabIndex={0}
          onClick={event => event.stopPropagation()}
          onKeyDown={event => {
            // Keep native scrolling without activating React Flow's node and pan shortcuts.
            if (event.key === ' ' || event.key.startsWith('Arrow') || event.key.startsWith('Page') ||
              event.key === 'Home' || event.key === 'End') event.stopPropagation()
          }}
        >
          {activity.map(item => <ActivityEntry key={item.id} item={item} active={!waiting} />)}
        </ActivityFeed>
      )}
      {questions && (
        <div className="task-questions nowheel nodrag nopan nokey" tabIndex={0}
          onClick={event => event.stopPropagation()} onKeyDown={event => event.stopPropagation()}>
          {questions}
        </div>
      )}
      {!addition && <Handle type="source" position={Position.Right} isConnectable={isConnectable} title="Drag to connect" />}
    </article>
  )
}

function Connection({ selected, data, ...props }: EdgeProps<Wire>) {
  const [path, x, y] = getBezierPath({ ...props, targetX: props.targetX - 5 })
  return (
    <>
      <BaseEdge id={props.id} path={path} style={props.style} markerEnd={props.markerEnd} />
      {data?.status && <ConnectionStatus x={x} y={y} status={data.status} />}
      {selected && (
        <EdgeLabelRenderer>
          <button
            className={'disconnect nodrag nopan' + (data?.status ? ' with-status' : '')}
            style={{ transform: 'translate(-50%, -50%) translate(' + x + 'px,' + y + 'px)' }}
            aria-label="Remove connection" title="Remove connection"
            onClick={event => {
              // The label portal bubbles to the edge, which would reselect it over the dependent.
              event.stopPropagation()
              data?.remove()
            }}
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

// Clicks open the inspector. A marquee selects nodes without resizing the canvas.
export type Selection = string | Set<string> | Edge | null

function positions(nodes: TaskNode[]) {
  return new Map(nodes.map(({ id, position }) => [id, position]))
}

// A saved layout can be tighter than Clean graph. Only grow into the free space below this card.
function activityHeightLimit(step: Step, steps: Step[]) {
  let spacing = rowSpacing
  for (const other of steps) {
    if (other.y > step.y && Math.abs(other.x - step.x) < width) {
      spacing = Math.min(spacing, other.y - step.y)
    }
  }
  return Math.max(height, spacing - cardGap)
}

function fittedViewport(nodes: TaskNode[], w: number, h: number): Viewport {
  if (!nodes.length) return { x: 0, y: 0, zoom: 1 }
  const bounds = getNodesBounds(nodes)
  const fit = getViewportForBounds(bounds, w, h, minZoom, 1, fitPadding)
  // Binary zoom steps prevent subpixel drift when panning. Keep the rounding
  // error below a pixel across the entire graph, even on a large canvas.
  const precision = 2 ** Math.ceil(Math.log2(Math.max(bounds.width, bounds.height)))
  const zoom = Math.max(minZoom, Math.floor(fit.zoom * precision) / precision)
  const { x, y } = getViewportForBounds(bounds, w, h, zoom, zoom, fitPadding)
  return { x: Math.round(x), y: Math.round(y), zoom }
}

type Props = {
  projectId: string
  graph: Graph
  buildDecisions?: BuildDecision[]
  events: Map<string, Progress>
  liveActivity: ReadonlyMap<string, readonly Activity[]>
  waiting: (nodeId: string) => boolean
  questions?: (nodeId: string) => ReactNode
  unread: ReadonlySet<string>
  dismissAddition: (id: string) => void
  locked: boolean
  selection: Selection
  select: (selection: Selection) => void
  edit: (graph: Graph) => void
  undo?: () => void
  redo?: () => void
  remove: () => void
  warn: (message: string) => void
  initialViewport?: Viewport
  onViewportChange?: (viewport: Viewport | undefined) => void
  fitRequest?: number
}

function ZoomControls({ onAdjust, onFit }: { onAdjust: () => void; onFit: () => void }) {
  const { zoomIn, zoomOut, zoomTo } = useReactFlow()
  const { zoom } = useViewport()
  return (
    <div className="zoom" onClickCapture={onAdjust}>
      <button title="Zoom out" aria-label="Zoom out" onClick={() => zoomOut()}><Minus /></button>
      <button title="Actual size" className="percentage" onClick={() => zoomTo(1)}>{Math.round(zoom * 100)}%</button>
      <button title="Zoom in" aria-label="Zoom in" onClick={() => zoomIn()}><Plus /></button>
      <i />
      <button title="Fit graph" aria-label="Fit graph" onClick={onFit}><Maximize /></button>
    </div>
  )
}

export function Canvas({ projectId, graph, buildDecisions, events, liveActivity, waiting, questions, unread, dismissAddition, locked, selection, select, edit, undo, redo, remove, warn,
  initialViewport, onViewportChange, fitRequest }: Props) {
  const frame = useRef<HTMLDivElement>(null)
  const panelWidth = useStore(state => state.width)
  const panelHeight = useStore(state => state.height)
  const manual = useRef(!!initialViewport)
  const [fitCount, setFitCount] = useState(0)
  const previousView = useRef<Viewport | null>(null)
  const flow = useReactFlow()
  const [drag, setDrag] = useState<Map<string, XYPosition>>()
  const { startId, tasks, numbers, path } = useMemo(() => {
    const path = runPath(graph)
    return {
      startId: startNodeId(graph),
      tasks: new Set(graph.nodes.filter(step => !step.additionOf).map(step => step.id)),
      numbers: new Map(path.order.map(({ id }, i) => [id, i + 1])),
      path,
    }
  }, [graph])
  const { blocked, unavailableProducer } = path
  const additionCount = graph.nodes.length - tasks.size
  const selectedId = typeof selection === 'string' ? selection : undefined
  const statuses = useMemo(() => connectionStatuses(graph, numbers, buildDecisions), [graph, numbers, buildDecisions])
  const trace = useMemo(() => dependencyTrace(path, selectedId, { graph, events, statuses, locked }),
    [path, selectedId, graph, events, statuses, locked])
  // Let React Flow size live cards from their content and retain its measurements across updates.
  const liveHeights = useStore(({ nodeLookup }) => {
    const heights = new Map<string, number | undefined>()
    for (const [id, items] of liveActivity) {
      // A question can arrive before the running node's first log entry.
      if (items.length || (questions && waiting(id))) heights.set(id, nodeLookup.get(id)?.measured.height)
    }
    return heights
  }, (a, b) => a.size === b.size && [...a].every(([id, value]) => b.has(id) && b.get(id) === value))
  const nodes: TaskNode[] = graph.nodes.map((step) => ({
    id: step.id,
    className: trace?.nodeClass(step.id),
    type: 'task',
    width, height: liveHeights.has(step.id) ? undefined : height,
    measured: { width, height: liveHeights.has(step.id) ? liveHeights.get(step.id) : height },
    selected: selection instanceof Set ? selection.has(step.id) : step.id === selectedId,
    position: drag?.get(step.id) ?? { x: step.x, y: step.y },
    connectable: step.additionOf ? false : undefined,
    data: {
      step, start: step.id === startId, number: numbers.get(step.id), event: events.get(step.id), activity: liveActivity.get(step.id),
      questions: waiting(step.id) ? questions?.(step.id) : undefined,
      maxHeight: liveHeights.has(step.id) ? activityHeightLimit(step, graph.nodes) : undefined,
      blockedReason: unavailableProducer.has(step.id) ? 'Blocked by a required producer outside the start path'
        : blocked.has(step.id) ? 'Blocked by a rejected node' : undefined,
      waiting: waiting(step.id), dismiss: unread.has(step.id) ? () => dismissAddition(step.id) : undefined,
    },
    ariaLabel: taskTitle(step, step.id === startId),
    ariaRole: 'button',
    domAttributes: waiting(step.id) ? { 'aria-description': waitingLabel }
      : step.pending || step.rejected ? { 'aria-description': step.pending ? 'Pending' : 'Rejected' } : undefined,
  }))
  const edges: Wire[] = graph.edges.map((edge) => {
    const selectable = tasks.has(edge.target)
    const disconnected = selectable && !numbers.has(edge.source)
    const selected = selectable && !!selection && typeof selection !== 'string' && !(selection instanceof Set) && sameEdge(selection, edge)
    const from = events.get(edge.source)?.status
    const to = events.get(edge.target)?.status
    const active = from === 'completed' && to === 'running' && !waiting(edge.target)
    const color = selected || active ? 'var(--focus)' : trace?.isBlocker(edge) ? 'var(--amber)'
      : from === 'completed' ? 'var(--green)'
      : disconnected ? 'var(--outline)' : 'var(--wire)'
    return {
      ...edge, id: edge.source + ':' + edge.target, type: 'wire',
      className: trace?.edgeClass(edge),
      selected, selectable, focusable: selectable, animated: active, data: { remove, status: statuses.get(edge) },
      style: { stroke: color, strokeWidth: selected || active ? 2.6 : 2, strokeDasharray: disconnected ? '5 5' : undefined },
      markerEnd: { type: MarkerType.ArrowClosed, color, markerUnits: 'userSpaceOnUse', width: 20, height: 20 },
    }
  })

  // Read the full box because React Flow can omit selection changes for repeated marquees.
  const marquee = useStore(({ userSelectionActive, userSelectionRect: box, transform }) => {
    if (!userSelectionActive || !box) return null
    if (!box.width || !box.height) return []
    const [x, y, zoom] = transform
    return flow.getIntersectingNodes({
      x: (box.x - x) / zoom, y: (box.y - y) / zoom,
      width: box.width / zoom, height: box.height / zoom,
    }).map((node) => node.id)
  }, (a, b) => a === b || !!(a && b && a.length === b.length && a.every((id, i) => id === b[i])))

  useEffect(() => {
    if (!marquee) return
    previousView.current = null
    select(marquee.length ? new Set(marquee) : null)
  }, [marquee, select])

  function adjust() {
    manual.current = true
    previousView.current = null
  }

  // React Flow measures the canvas again when a panel opens or the window resizes.
  // Changes to the viewport itself must not trigger another fit.
  const measure = { panelWidth, panelHeight, fitRequest, fitCount, additionCount, selectedId }
  const lastMeasure = useRef<typeof measure | null>(null)
  useLayoutEffect(() => {
    if (!flow.viewportInitialized || !panelWidth || !panelHeight) return
    // A reopened canvas may already have live cards. Wait for their first measurement before fitting.
    if (nodes.some(node => node.measured?.height === undefined)) return
    const last = lastMeasure.current
    lastMeasure.current = measure
    const resized = last?.panelWidth !== panelWidth || last.panelHeight !== panelHeight
    const refit = last && (last.fitRequest !== fitRequest || last.fitCount !== fitCount || additionCount > last.additionCount)
    if (refit || (resized && !selectedId && !manual.current)) {
      manual.current = false
      previousView.current = null
      onViewportChange?.(undefined)
      void flow.setViewport(fittedViewport(nodes, panelWidth, panelHeight))
      return
    }
    if (!resized && last?.selectedId === selectedId) return
    if (!selectedId) {
      if (previousView.current) void flow.setViewport(previousView.current)
      previousView.current = null
      return
    }
    // Bring a selected card into view at the current zoom and restore the
    // user's original pan when the inspector closes.
    const node = nodes.find(n => n.id === selectedId)
    if (!node) return
    const view = flow.getViewport()
    function nudge(start: number, size: number, space: number) {
      if (size > space - 56) return (space - size) / 2 - start
      return Math.max(28 - start, Math.min(0, space - 28 - start - size))
    }
    const x = nudge(view.x + node.position.x * view.zoom, width * view.zoom, panelWidth)
    const y = nudge(view.y + node.position.y * view.zoom, (node.measured?.height ?? height) * view.zoom, panelHeight - 74)
    if (x || y) {
      previousView.current ??= view
      void flow.setViewport({ x: view.x + x, y: view.y + y, zoom: view.zoom })
    }
  })

  function connect(edge: Edge) {
    if (locked || !tasks.has(edge.source) || !tasks.has(edge.target)) return
    if (graph.edges.some((existing) => sameEdge(existing, edge))) return
    // Wiring a disconnected task into a legacy graph must not move its implicit start.
    const next = { ...graph, startId, edges: [...graph.edges, edge] }
    try {
      executionOrder(next)
      edit(next)
    } catch {
      warn('This connection would create a cycle.')
    }
  }

  function cleanGraph() {
    const next = arrangeGraph(graph)
    if (next !== graph) edit(next)
    setFitCount(n => n + 1)
  }

  function add(at?: XYPosition, port?: { id: string; outgoing: boolean }) {
    if (locked || !frame.current) return
    const rect = frame.current.getBoundingClientRect()
    const center = flow.screenToFlowPosition({ x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 })
    const pos = at ?? { x: center.x - width / 2, y: center.y - height / 2 }
    while (graph.nodes.some((n) => Math.abs(n.x - pos.x) < width + cardGap && Math.abs(n.y - pos.y) < height + cardGap)) {
      pos.y += stackSpacing
    }
    const id = crypto.randomUUID()
    const step: Step = {
      id, title: '', instruction: '', x: Math.round(pos.x), y: Math.round(pos.y),
      ...inheritedSelection(lastModelSettings(projectId)),
    }
    const edges = [...graph.edges]
    if (port) edges.push(port.outgoing ? { source: port.id, target: id } : { source: id, target: port.id })
    edit({ ...graph, nodes: [...graph.nodes, step], edges, startId: startId ?? id })
    select(id)
  }

  return (
    <div className="canvas" ref={frame} onKeyDown={event => {
      // React Flow's keyboard selection alone does not open the inspector.
      if ((event.key === 'Enter' || event.key === ' ') && event.target instanceof HTMLElement &&
        event.target.matches('.react-flow__node:has(.task.pending, .task.rejected, .task.waiting)')) {
        event.preventDefault()
        event.target.click()
      }
    }}>
      <ReactFlow<TaskNode, Wire>
        nodes={nodes} edges={edges} nodeTypes={nodeTypes} edgeTypes={edgeTypes}
        defaultViewport={initialViewport} minZoom={minZoom} maxZoom={2.5}
        onMoveEnd={(_, viewport) => {
          if (manual.current && !previousView.current) onViewportChange?.(viewport)
        }}
        nodesConnectable={!locked} nodesDraggable={!locked}
        onMoveStart={(event) => { if (event) adjust() }}
        selectionOnDrag selectionMode={SelectionMode.Partial} autoPanOnSelection={false}
        panOnDrag={false} panActivationKeyCode="Space"
        selectNodesOnDrag={false} deleteKeyCode={null} multiSelectionKeyCode={null}
        onNodeClick={(_, node) => select(node.id)}
        onNodeDrag={(_, _node, moved) => setDrag(positions(moved))}
        onNodeDragStop={(_, _node, moved) => {
          setDrag(undefined)
          const final = positions(moved)
          edit({ ...graph, nodes: graph.nodes.map((n) => final.has(n.id) ? { ...n, ...final.get(n.id) } : n) })
        }}
        onEdgeClick={(_, edge) => !locked && select(edge.selectable ? { source: edge.source, target: edge.target } : null)}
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
        connectionLineStyle={{ stroke: 'var(--focus)', strokeWidth: 2 }}
      >
        <Background gap={20} size={1.15} color="var(--dot)" />
      </ReactFlow>
      <div className="toolbar">
        <ZoomControls onAdjust={adjust} onFit={() => setFitCount(n => n + 1)} />
        <i />
        <button title="Undo (Ctrl+Z)" aria-label="Undo" onClick={undo} disabled={!undo}><Undo2 /></button>
        <button title="Redo (Ctrl+Shift+Z)" aria-label="Redo" onClick={redo} disabled={!redo}><Redo2 /></button>
        <button title="Clean graph" aria-label="Clean graph" onClick={cleanGraph} disabled={locked || graph.nodes.length < 2}>
          <Network />
        </button>
        <i />
        <button className="add" onClick={() => add()} aria-label="Add node" disabled={locked}><Plus /><span>Add node</span></button>
      </div>
    </div>
  )
}
