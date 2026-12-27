import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  Background, Handle, Position, ReactFlow, SelectionMode,
  getNodesBounds, getViewportForBounds, useReactFlow, useStore, useViewport,
  type Node, type NodeProps, type Viewport, type XYPosition,
} from '@xyflow/react'
import {
  Check, Circle, CircleAlert, CircleQuestionMark, CircleStop, LoaderCircle, Maximize, Minus,
  Network, NotepadText, PanelTop, Play, Plus, Redo2, Undo2, Unlink2,
} from 'lucide-react'
import type { Activity, CanvasGroupState, Edge, Graph, Progress, Step } from './shared'
import { ActivityEntry, ActivityFeed } from './activity-entry'
import { appRestartLabel } from './app-restart-view'
import type { BuildDecision } from './build-needs'
import { CanvasGroup, GroupSelectionButton, type CanvasGroupNode } from './canvas-group-node'
import { useCanvasGroups } from './canvas-groups'
import { CanvasMiniMap, fittedMap, mapPosition, miniMapSize, type MapPlacement } from './canvas-minimap'
import './canvas-controls.css'
import { Connection, wireAppearance, type Wire } from './canvas-wire'
import { selectCardDetail } from './card-detail'
import './card-detail.css'
import { connectionStatuses } from './connection-status'
import { dependencyTrace } from './dependency-trace'
import './dependency-trace.css'
import { executionOrder, runPath, startNodeId } from './plan'
import { arrangeGraph, width, height, rowSpacing } from './layout'
import { inheritedSelection, lastModelSettings } from './model-preferences'
import { NodeRestartIndicator, nodeRestarts, type RestartState } from './node-restart-indicator'
import { NodeResultPreview, nodeResultPreviewText } from './node-result-preview'
import { RevealQuestions } from './question-overview'
import type { RunState } from './run-state'

const fitPadding = { x: '48px', top: '48px', bottom: '90px' } as const
const toolbarClearance = 74
const compactClearance = 61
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

export function Status({ event, rejected, waiting, decorative }: {
  event?: Progress; rejected?: boolean; waiting?: boolean; decorative?: boolean
}) {
  const status = rejected ? 'rejected' : waiting ? 'waiting' : event?.status
  const Icon = status ? symbols[status] : Circle
  const label = status ? labels[status] : 'Ready'
  return (
    <span className={'status ' + (status ?? '')} title={label} aria-label={label} aria-hidden={decorative}>
      <Icon size={17} strokeWidth={status === 'completed' ? 3 : 2} />
    </span>
  )
}

type TaskNode = Node<{
  projectId: string
  restart?: RestartState
  step: Step; start: boolean; number?: number; blockedReason?: string; event?: Progress; waiting: boolean; dismiss?: () => void
  activity?: readonly Activity[]
  questions?: ReactNode
  revealQuestions?: () => void
  maxHeight?: number
}, 'task'>

function taskTitle(step: Step, start: boolean) {
  return step.title.trim() || (start ? 'Start Node' : 'Untitled node')
}

// Dragging a card changes its position without changing the log.
const TaskActivity = memo(function TaskActivity({ activity, active, title }: {
  activity: readonly Activity[]; active: boolean; title: string
}) {
  return (
    <ActivityFeed activity={activity} preservePositionOnResize className="task-activity nowheel nodrag nopan nokey"
      role="region" aria-label={title + ' activity'} tabIndex={0}
      onClick={event => event.stopPropagation()}
      onKeyDown={event => {
        if (event.key === 'Escape') return
        event.stopPropagation()
        // Chromium can undo the last edited field even after focus moves to the log.
        if ((event.ctrlKey || event.metaKey) && ['z', 'y'].includes(event.key.toLowerCase())) event.preventDefault()
      }}
    >
      {activity.map(item => <ActivityEntry key={item.id} item={item} active={active} />)}
    </ActivityFeed>
  )
})

function Task({ data: { projectId, step, start, number, blockedReason, event, waiting, dismiss, activity, questions, revealQuestions, maxHeight, restart }, isConnectable }: NodeProps<TaskNode>) {
  const detail = useStore(selectCardDetail)
  const overview = detail === 'overview'
  const addition = !!step.additionOf
  const title = taskTitle(step, start)
  const disconnected = !addition && !step.rejected && number === undefined
    ? blockedReason ?? 'Outside the start path' : undefined
  const state = addition ? 'addition' : step.pending ? 'pending' : step.rejected ? 'rejected' : waiting ? 'waiting' : event?.status
  const startTitle = start && title.toLowerCase() === 'start node'
  const Icon = addition ? Plus : start ? NotepadText : PanelTop
  const needsRoom = nodeResultPreviewText(event) || (questions && activity?.length)
  const compact = maxHeight && (maxHeight <= stackSpacing ||
    (detail === 'full' && needsRoom && maxHeight < rowSpacing - cardGap))
  const style = { minHeight: height, maxHeight, '--task-height': height + 'px' }
  return (
    <article
      data-detail={detail}
      className={['task', state, start && 'start', disconnected && 'disconnected',
        dismiss && 'unread', compact && 'compact'].filter(Boolean).join(' ')}
      style={style}
      onPointerEnter={dismiss} onPointerLeave={dismiss}
    >
      {start && !startTitle && <span className="start-label"><Play fill="currentColor" />Start Node</span>}
      {step.pending && <span className="pending-badge">Pending</span>}
      {restart && <NodeRestartIndicator state={restart} />}
      <Handle type="target" position={Position.Left} isConnectable={isConnectable} title={addition ? undefined : 'Input'} />
      <div className="task-title">
        <span className="task-icon" title={disconnected ?? number?.toString()}>
          {disconnected ? <Unlink2 aria-label={disconnected} />
            : startTitle ? <Play fill="currentColor" aria-hidden="true" /> : <Icon aria-hidden="true" />}
        </span>
        <h2 title={title}>{title}</h2>
        {!addition && !disconnected && !step.pending && <Status event={event} rejected={step.rejected} waiting={waiting} />}
      </div>
      {step.instruction && <p>{step.instruction}</p>}
      {!!activity?.length && (
        <TaskActivity key={activity[0].id} activity={activity} title={title} active={event?.status === 'running' && !waiting} />
      )}
      <NodeResultPreview projectId={projectId} event={event} />
      {questions && (
        <div className="task-questions nowheel nodrag nopan nokey" tabIndex={overview ? -1 : 0}
          onClick={event => event.stopPropagation()} onKeyDown={event => event.stopPropagation()}>
          <RevealQuestions value={overview ? revealQuestions : undefined}>{questions}</RevealQuestions>
        </div>
      )}
      {!addition && <Handle type="source" position={Position.Right} isConnectable={isConnectable} title="Drag to connect" />}
    </article>
  )
}

const nodeTypes = { task: Task, canvasGroup: CanvasGroup }
const edgeTypes = { wire: Connection }

export const sameEdge = (a: Edge, b: Edge) => a.source === b.source && a.target === b.target

// Clicks open the inspector. A marquee selects nodes without resizing the canvas.
export type Selection = string | Set<string> | Edge | null

// A saved layout can be tighter than Clean graph. Only grow into the free space below this card.
function cardHeightLimit(step: Step, obstacles: (XYPosition & { width?: number })[]) {
  let spacing = rowSpacing
  for (const other of obstacles) {
    if (other.y > step.y && other.x < step.x + width && other.x + (other.width ?? width) > step.x) {
      spacing = Math.min(spacing, other.y - step.y)
    }
  }
  return Math.max(height, spacing - cardGap)
}

function fittedViewport(nodes: Node[], w: number, h: number, top: `${number}px` = fitPadding.top): Viewport {
  if (!nodes.length) return { x: 0, y: 0, zoom: 1 }
  const bounds = getNodesBounds(nodes)
  const padding = { ...fitPadding, top }
  const fit = getViewportForBounds(bounds, w, h, minZoom, 1, padding)
  // Binary zoom steps prevent subpixel drift when panning. Keep the rounding
  // error below a pixel across the entire graph, even on a large canvas.
  const precision = 2 ** Math.ceil(Math.log2(Math.max(bounds.width, bounds.height)))
  const zoom = Math.max(minZoom, Math.floor(fit.zoom * precision) / precision)
  const { x, y } = getViewportForBounds(bounds, w, h, zoom, zoom, padding)
  return { x: Math.round(x), y: Math.round(y), zoom }
}

type Props = {
  projectId: string
  graph: Graph
  groups: CanvasGroupState[]
  onGroupsChange: (groups: CanvasGroupState[]) => void
  run?: RunState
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

function ZoomControls({ onAdjust, onFit, onActualSize }: { onAdjust: () => void; onFit: () => void; onActualSize?: () => void }) {
  const { zoomIn, zoomOut, zoomTo } = useReactFlow()
  const { zoom } = useViewport()
  return (
    <div className="zoom" onClickCapture={onAdjust}>
      <button title="Zoom out" aria-label="Zoom out" onClick={() => zoomOut()}><Minus /></button>
      <button title="Actual size" className="percentage" onClick={onActualSize ?? (() => zoomTo(1))}>{Math.round(zoom * 100)}%</button>
      <button title="Zoom in" aria-label="Zoom in" onClick={() => zoomIn()}><Plus /></button>
      <i />
      <button title="Fit graph" aria-label="Fit graph" onClick={onFit}><Maximize /></button>
    </div>
  )
}

export function Canvas({ projectId, graph, groups: groupState, onGroupsChange, run, buildDecisions, events, liveActivity,
  waiting, questions, unread, dismissAddition, locked, selection, select, edit, undo, redo, remove, warn,
  initialViewport, onViewportChange, fitRequest }: Props) {
  const frame = useRef<HTMLDivElement>(null)
  const panelWidth = useStore(state => state.width)
  const panelHeight = useStore(state => state.height)
  const manual = useRef(!!initialViewport)
  const [fitCount, setFitCount] = useState(0)
  const [mapPlacement, setMapPlacement] = useState<MapPlacement>()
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
  const restarts = useMemo(() => nodeRestarts(graph, run), [graph, run])
  const trace = useMemo(() => dependencyTrace(path, selectedId, { graph, events, statuses, locked }),
    [path, selectedId, graph, events, statuses, locked])
  // A question can arrive before the running node's first log entry.
  const dynamicCards = graph.nodes.filter(({ id }) =>
    liveActivity.get(id)?.length || (questions && waiting(id)) || nodeResultPreviewText(events.get(id)))
  // React Flow measures live cards and result previews again as the visible detail changes.
  const cardHeights = useStore(({ nodeLookup }) => {
    const heights = new Map<string, number | undefined>()
    for (const { id } of dynamicCards) heights.set(id, nodeLookup.get(id)?.measured.height || undefined)
    return heights
  }, (a, b) => a.size === b.size && [...a].every(([id, value]) => b.has(id) && b.get(id) === value))
  const fullDetail = useStore(state => selectCardDetail(state) === 'full')
  const fullHeights = useRef(cardHeights)
  // Leave room for the badge above the answer when the map reaches the
  // centered card. Only move the map beside it if the full form won't fit.
  const map = miniMapSize(panelWidth, panelHeight, mapPlacement?.maxWidth)
  const mapCorner = mapPosition(panelWidth, mapPlacement)
  const aboveAnswer = mapCorner !== 'bottom-right' && (panelWidth - width) / 2 < map.width + map.margin
  const spaceBelowMap = panelHeight - toolbarClearance - map.margin - map.height
  const short = aboveAnswer && spaceBelowMap < rowSpacing + cardGap
  const sideMap = short && questions && dynamicCards.some(step => waiting(step.id)) ? {
    position: 'top-right' as const,
    maxWidth: Math.max(0, Math.min(map.width, panelWidth - width - 2 * map.margin - cardGap)),
  } : undefined
  const answerWidth = sideMap ? panelWidth - sideMap.maxWidth - map.margin : panelWidth
  const clearance = sideMap ? compactClearance : toolbarClearance
  function revealQuestions(step: Step, maxHeight: number) {
    adjust()
    // Keep an open inspector on the requested sibling. Otherwise the selected
    // card's new height would pan back to it when full detail returns.
    if (selectedId && selectedId !== step.id) select(step.id)
    const centeredTop = (panelHeight - clearance - maxHeight) / 2
    const answerTop = aboveAnswer && !sideMap ? map.height + 2 * map.margin : 0
    void flow.setViewport({
      x: Math.round((answerWidth - width) / 2 - step.x),
      y: Math.round(Math.max(centeredTop, answerTop) - step.y),
      zoom: 1,
    })
  }
  function description(step: Step) {
    const restart = restarts.get(step.id)
    const status = waiting(step.id) ? waitingLabel : step.pending ? 'Pending' : step.rejected ? 'Rejected' : undefined
    return [status, restart && appRestartLabel[restart]].filter(Boolean).join('. ') || undefined
  }
  const nodes: TaskNode[] = graph.nodes.map((step) => ({
    id: step.id,
    className: trace?.nodeClass(step.id),
    type: 'task',
    width, height: cardHeights.has(step.id) ? undefined : height,
    measured: { width, height: cardHeights.has(step.id) ? cardHeights.get(step.id) : height },
    selected: selection instanceof Set ? selection.has(step.id) : step.id === selectedId,
    position: drag?.get(step.id) ?? { x: step.x, y: step.y },
    connectable: step.additionOf ? false : undefined,
    data: {
      projectId, step, start: step.id === startId, number: numbers.get(step.id), event: events.get(step.id), activity: liveActivity.get(step.id),
      restart: restarts.get(step.id),
      questions: waiting(step.id) ? questions?.(step.id) : undefined,
      blockedReason: unavailableProducer.has(step.id) ? 'Blocked by a required producer outside the start path'
        : blocked.has(step.id) ? 'Blocked by a rejected node' : undefined,
      waiting: waiting(step.id), dismiss: unread.has(step.id) ? () => dismissAddition(step.id) : undefined,
    },
    ariaLabel: taskTitle(step, step.id === startId),
    ariaRole: 'button',
    domAttributes: { 'aria-description': description(step) },
  }))
  const edges: Wire[] = graph.edges.map((edge) => {
    const selectable = tasks.has(edge.target)
    const disconnected = selectable && !numbers.has(edge.source)
    const selected = selectable && !!selection && typeof selection !== 'string' && !(selection instanceof Set) && sameEdge(selection, edge)
    const from = events.get(edge.source)?.status
    const to = events.get(edge.target)?.status
    const active = from === 'completed' && to === 'running' && !waiting(edge.target)
    return {
      ...edge, id: edge.source + ':' + edge.target, type: 'wire',
      className: trace?.edgeClass(edge),
      selected, selectable, focusable: selectable, animated: active, data: { remove, status: statuses.get(edge) },
      ...wireAppearance({
        selected, active, disconnected, blocked: !!trace?.isBlocker(edge),
        sourceStart: edge.source === startId, completed: from === 'completed',
        targetSelected: edge.target === selectedId, targetCompleted: to === 'completed',
      }),
    }
  })
  const groups = useCanvasGroups(nodes, edges, groupState, onGroupsChange,
    node => !!node.data.activity?.length || !!node.data.questions)
  const visibleSelection = selectedId && groups.visibleId(selectedId)
  // A group header occupies part of the row gap above its first member.
  const frames = groups.viewportNodes.filter(node => node.type === 'canvasGroup')
  const obstacles = [...graph.nodes, ...frames.map(node => ({ ...node.position, width: node.width }))]
  const flowNodes = groups.nodes.map(node => {
    if (node.type !== 'task' || !cardHeights.has(node.id)) return node
    const maxHeight = cardHeightLimit(node.data.step, obstacles)
    return { ...node, data: { ...node.data, maxHeight,
      revealQuestions: node.data.questions ? () => revealQuestions(node.data.step, maxHeight) : undefined,
    } }
  })
  const selected = flowNodes.find(node => node.id === visibleSelection)
  const revealSelected = selected?.type === 'task' ? selected.data.revealQuestions : undefined

  // Read the full box because React Flow can omit selection changes for repeated marquees.
  const marquee = useStore(({ userSelectionActive, userSelectionRect: box, transform }) => {
    if (!userSelectionActive || !box) return null
    if (!box.width || !box.height) return []
    const [x, y, zoom] = transform
    return groups.marqueeIds(flow.getIntersectingNodes({
      x: (box.x - x) / zoom, y: (box.y - y) / zoom,
      width: box.width / zoom, height: box.height / zoom,
    }))
  }, (a, b) => a === b || !!(a && b && a.length === b.length && a.every((id, i) => id === b[i])))

  useEffect(() => {
    if (!marquee) return
    previousView.current = null
    select(new Set(marquee))
  }, [marquee, select])

  function adjust() {
    manual.current = true
    previousView.current = null
  }

  // React Flow measures the canvas again when a panel opens or the window resizes.
  // Changes to the viewport itself must not trigger another fit.
  const answerHeight = revealSelected && fullDetail ? selected?.measured?.height : undefined
  const measure = { panelWidth, panelHeight, fitRequest, fitCount, additionCount, visibleSelection, answerHeight, answerWidth }
  const lastMeasure = useRef<typeof measure | null>(null)
  const hiddenAtFit = useRef(new Set<string>())
  useLayoutEffect(() => {
    if (!flow.viewportInitialized || !panelWidth || !panelHeight) return
    // A reopened canvas may already have live cards. Wait for their first measurement before fitting.
    if (groups.viewportNodes.some(node => node.measured?.height === undefined)) return
    // Fit must leave room for completed results and question forms that
    // reappear when zooming in. Keep the last full measurements for fitting only.
    if (fullDetail) fullHeights.current = cardHeights
    const last = lastMeasure.current
    lastMeasure.current = measure
    const resized = last?.panelWidth !== panelWidth || last.panelHeight !== panelHeight
    const refit = last && (last.fitRequest !== fitRequest || last.fitCount !== fitCount || additionCount > last.additionCount)
    // A reopened group may have been fitted as just a header. Expanding or ungrouping
    // needs another fit only if the last one omitted the newly visible tasks.
    const revealed = hiddenAtFit.current.size && groups.viewportNodes.some(node => hiddenAtFit.current.has(node.id))
    if (refit || ((resized || revealed) && !selectedId && !manual.current && !marquee)) {
      hiddenAtFit.current = new Set(nodes.filter(n => groups.visibleId(n.id) !== n.id).map(n => n.id))
      manual.current = false
      previousView.current = null
      onViewportChange?.(undefined)
      const visible = groups.fitNodes(id => cardHeights.has(id) ? fullHeights.current.get(id) : undefined)
      let view = fittedViewport(visible, panelWidth, panelHeight)
      let map = fittedMap(visible, view, panelWidth, panelHeight)
      if (map.maxWidth < miniMapSize(panelWidth, panelHeight).width) {
        // Both corners are crowded. Give the map the same clearance as the bottom toolbar.
        view = fittedViewport(visible, panelWidth, panelHeight, fitPadding.bottom)
        map = fittedMap(visible, view, panelWidth, panelHeight)
      }
      setMapPlacement(map.maxWidth > 0 ? map : undefined)
      void flow.setViewport(view)
      return
    }
    const promptChanged = (answerHeight && last?.answerHeight !== answerHeight) || (sideMap && last?.answerWidth !== answerWidth)
    if (!resized && !promptChanged && last?.visibleSelection === visibleSelection) return
    if (!visibleSelection) {
      if (previousView.current) void flow.setViewport(previousView.current)
      previousView.current = null
      return
    }
    // Bring a selected card into view at the current zoom and restore the
    // user's original pan when the inspector closes.
    const node = groups.viewportNodes.find(n => n.id === visibleSelection)
    if (!node) return
    const view = flow.getViewport()
    function nudge(start: number, size: number, space: number) {
      if (size > space - 56) return (space - size) / 2 - start
      return Math.max(28 - start, Math.min(0, space - 28 - start - size))
    }
    const left = view.x + node.position.x * view.zoom
    // Siblings in the same column share the map gutter even when the
    // selected one is still running and the question is partly offscreen.
    const besideMap = sideMap && fullDetail
    const x = nudge(left, width * view.zoom, besideMap ? answerWidth : panelWidth)
    const nearMap = mapCorner === 'top-left' ? left + x < map.width + map.margin
      : left + x + width * view.zoom > panelWidth - map.width - map.margin
    const top = !besideMap && nearMap && mapCorner !== 'bottom-right' ? map.height + map.margin : 0
    const bottom = besideMap ? clearance : nearMap && mapCorner === 'bottom-right' ? Math.max(toolbarClearance, map.height + map.margin) : toolbarClearance
    const y = nudge(view.y + node.position.y * view.zoom - top, (node.measured?.height ?? height) * view.zoom, panelHeight - bottom - top)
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
    // Redo restores the saved position without the inspector's temporary pan.
    // Start the stack in the center of the usable canvas above the controls.
    const center = flow.screenToFlowPosition({
      x: rect.left + rect.width / 2, y: rect.top + (rect.height - toolbarClearance) / 2,
    })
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
    <div className="canvas" data-side-map={sideMap && fullDetail || undefined} ref={frame} onKeyDown={event => {
      // React Flow's keyboard selection alone does not open the inspector.
      if (!(event.target instanceof HTMLElement) || !event.target.matches('.react-flow__node:has(> .task)')) return
      if ((event.key === 'Enter' && !event.target.matches(':has(.task.addition)')) ||
        (event.key === ' ' && event.target.matches(':has(.task.pending, .task.rejected, .task.waiting, .node-restart-indicator)'))) {
        event.preventDefault()
        event.target.click()
      }
    }}>
      <ReactFlow<TaskNode | CanvasGroupNode, Wire>
        nodes={flowNodes} edges={groups.edges} nodeTypes={nodeTypes} edgeTypes={edgeTypes}
        defaultViewport={initialViewport} minZoom={minZoom} maxZoom={2.5}
        onMoveEnd={(_, viewport) => {
          if (manual.current && !previousView.current) onViewportChange?.(viewport)
        }}
        nodesConnectable={!locked} nodesDraggable={!locked}
        onMoveStart={(event) => { if (event) adjust() }}
        selectionOnDrag selectionMode={SelectionMode.Partial} autoPanOnSelection={false}
        panOnDrag={false} panActivationKeyCode="Space"
        selectNodesOnDrag={false} deleteKeyCode={null} multiSelectionKeyCode={null}
        onNodeClick={(_, node) => { if (node.type === 'task') select(node.id) }}
        onNodeDrag={(_, _node, moved) => setDrag(groups.positions(moved))}
        onNodeDragStop={(_, _node, moved) => {
          setDrag(undefined)
          const final = groups.positions(moved)
          edit({ ...graph, nodes: graph.nodes.map((n) => final.has(n.id) ? { ...n, ...final.get(n.id) } : n) })
        }}
        onEdgeClick={(_, edge) => {
          if (locked) return
          const { source, target, selectable } = groups.originalEdge(edge)
          select(selectable ? { source, target } : null)
        }}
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
        <CanvasMiniMap onAdjust={adjust} placement={fullDetail && sideMap || mapPlacement} />
      </ReactFlow>
      <ZoomControls onAdjust={adjust} onActualSize={revealSelected} onFit={() => setFitCount(n => n + 1)} />
      <div className="toolbar">
        <button title="Undo (Ctrl+Z)" aria-label="Undo" onClick={undo} disabled={!undo}><Undo2 /></button>
        <button title="Redo (Ctrl+Shift+Z)" aria-label="Redo" onClick={redo} disabled={!redo}><Redo2 /></button>
        <i />
        <button title="Clean graph" aria-label="Clean graph" onClick={cleanGraph} disabled={locked || graph.nodes.length < 2}>
          <Network />
        </button>
        {groups.groupSelection && <GroupSelectionButton onGroup={groups.groupSelection} />}
        <i />
        <button className="add" onClick={() => add()} aria-label="Add node" disabled={locked}><Plus /><span>Add node</span></button>
      </div>
    </div>
  )
}
