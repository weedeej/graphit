import { createContext, memo, useContext, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type Ref } from 'react'
import {
  Background, Handle, Position, ReactFlow, SelectionMode,
  getNodesBounds, getViewportForBounds, useReactFlow, useStore, useViewport,
  type Node, type NodeProps, type Viewport, type XYPosition,
} from '@xyflow/react'
import { Maximize, Minus, Network, NotepadText, PanelTop, Play, Plus, Redo2, Undo2, Unlink2 } from 'lucide-react'
import type { Activity, CanvasGroupState, Edge, Graph, Progress, Step } from './shared'
import { ActivityEntry, ActivityFeed } from './activity-entry'
import type { BuildDecision } from './build-needs'
import { CanvasGroup, GroupSelectionButton, type CanvasGroupNode } from './canvas-group-node'
import { useCanvasGroups } from './canvas-groups'
import { CanvasMiniMap, fittedMap, mapPosition, miniMapSize, type MapPlacement } from './canvas-minimap'
import { CanvasPreview } from './canvas-preview'
import './canvas-controls.css'
import { Connection, wireAppearance, type Wire } from './canvas-wire'
import { selectCardDetail } from './card-detail'
import './card-detail.css'
import { connectionStatuses } from './connection-status'
import { dependencyTrace } from './dependency-trace'
import './dependency-trace.css'
import { cardGap, editGraph, sameEdge, stackSpacing, type GraphEdit } from './graph-edits'
import { runPath, startNodeId } from './plan'
import { width, height, columnSpacing, rowSpacing } from './layout'
import { NodeResultPreview, nodeResultPreviewText } from './node-result-preview'
import { RevealQuestions } from './question-overview'
import { Status, waitingLabel } from './status'
import type { SubagentActivity } from './subagent-activity'
import { subagentExtension, subagentLayout, subagentSlot } from './subagent-layout'
import { SubagentRow } from './subagent-row'

export { Status, waitingLabel }

const fitPadding = { x: '48px', top: '48px', bottom: '90px' } as const
const toolbarClearance = 74
const compactClearance = 61
const minZoom = 0.1

type TaskNode = Node<{
  projectId: string
  step: Step; start: boolean; number?: number; blockedReason?: string; event?: Progress; waiting: boolean; dismiss?: () => void
  activity?: readonly Activity[]
  questions?: ReactNode
  revealQuestions?: () => void
  maxHeight?: number
  subagentRow?: ReactNode
  insideRow?: boolean
}, 'task'>

function taskTitle(step: Step, start: boolean) {
  return step.title.trim() || (start ? 'Start Node' : 'Untitled node')
}

// Dragging a card changes its position without changing the log.
const TaskActivity = memo(function TaskActivity({ activity, live, waiting, title, syncPosition }: {
  activity: readonly Activity[]; live: boolean; waiting: boolean; title: string
  syncPosition: Ref<() => void>
}) {
  return (
    <ActivityFeed activity={activity} preservePositionOnResize syncPosition={syncPosition}
      className="task-activity nowheel nodrag nopan nokey"
      role="region" aria-label={title + ' activity'} tabIndex={0}
      onClick={event => event.stopPropagation()}
      onKeyDown={event => {
        if (event.key === 'Escape') return
        event.stopPropagation()
        // Chromium can undo the last edited field even after focus moves to the log.
        if ((event.ctrlKey || event.metaKey) && ['z', 'y'].includes(event.key.toLowerCase())) event.preventDefault()
      }}
    >
      {activity.map(item => <ActivityEntry key={item.id} item={item} active={live && !waiting} live={live} />)}
    </ActivityFeed>
  )
})

// React Flow applies new node data asynchronously. Switch the card's ref
// together with the inspector's so an old card cannot dismiss the new guide.
const GuideNode = createContext<Props['guideNode']>(undefined)

function Task({ data, isConnectable }: NodeProps<TaskNode>) {
  const { projectId, step, start, number, blockedReason, event, waiting, dismiss, activity, questions, revealQuestions,
    maxHeight, subagentRow, insideRow } = data
  const guide = useContext(GuideNode)
  const card = useRef<HTMLElement>(null)
  useImperativeHandle(guide?.id === step.id ? guide.ref : undefined, () => card.current!, [])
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
  // Both row styles can change line wrapping. Measure the normal card first
  // and restore its bounds before React Flow sees the compact activity.
  const placement = subagentRow ? (insideRow ? 'inside' : 'outside') : undefined
  const syncPosition = useRef<() => void>(null)
  useLayoutEffect(() => {
    const element = card.current!
    if (!placement && !element.hasAttribute('data-subagents')) return
    // The normal log needs at least as much room as the compact one. If the
    // log alone still exceeds the entire capped card, removing its compact
    // styles would reflow every entry just to measure the same height again.
    if (placement && placement === element.dataset.subagents && state === 'running' && !questions &&
        maxHeight && element.style.height === maxHeight + 'px') {
      const feed = element.querySelector<HTMLElement>('.task-activity')
      if (feed && feed.scrollHeight > maxHeight) return
    }
    // A temporarily larger viewport clamps scrollTop even if the observer
    // never sees that size. Keep the reader and any focused answer in place.
    const scrollers = Array.from(element.querySelectorAll<HTMLElement>('.task-activity, .task-questions'),
      box => ({ box, top: box.scrollTop }))
    delete element.dataset.subagents
    element.style.height = ''
    if (placement) {
      element.style.height = getComputedStyle(element).height
      element.dataset.subagents = placement
    }
    for (const { box, top } of scrollers) box.scrollTop = top
    // Wrapping can change the scroll range without resizing the viewport.
    // Record the final position before another batch of activity arrives.
    syncPosition.current?.()
  }, [placement, detail, maxHeight, title, step.instruction, state, activity, event?.output, !!questions])
  return <>
    <article
      ref={card}
      data-detail={detail}
      className={['task', state, start && 'start', disconnected && 'disconnected',
        dismiss && 'unread', compact && 'compact'].filter(Boolean).join(' ')}
      style={style}
      onPointerEnter={dismiss} onPointerLeave={dismiss}
    >
      {start && !startTitle && <span className="start-label"><Play fill="currentColor" />Start Node</span>}
      {step.pending && <span className="pending-badge">Pending</span>}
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
        <TaskActivity key={activity[0].id} activity={activity} title={title} live={event?.status === 'running'}
          waiting={waiting} syncPosition={syncPosition} />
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
    {subagentRow}
  </>
}

const nodeTypes = { task: Task, canvasGroup: CanvasGroup }
const edgeTypes = { wire: Connection }

// Clicks open the inspector. A marquee selects nodes without resizing the canvas.
export type Selection = string | Set<string> | Edge | null
// Without a worker key the inspector targets the parent's whole list.
export type SubagentSelection = { nodeId: string; key?: string } | null

// A saved layout can be tighter than Clean graph. Only grow into the free space below this card.
function cardHeightLimit(step: XYPosition, obstacles: readonly Node[]) {
  let spacing = rowSpacing
  for (const { position: other, width: span } of obstacles) {
    if (other.y > step.y && other.x < step.x + width && other.x + (span ?? width) > step.x) {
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
  buildDecisions?: BuildDecision[]
  events: Map<string, Progress>
  liveActivity: ReadonlyMap<string, readonly Activity[]>
  subagents?: ReadonlyMap<string, readonly SubagentActivity[]>
  subagentSelection?: SubagentSelection
  selectSubagent?: (selection: SubagentSelection) => void
  waiting: (nodeId: string) => boolean
  questions?: (nodeId: string) => ReactNode
  unread: ReadonlySet<string>
  dismissAddition: (id: string) => void
  locked: boolean
  selection: Selection
  select: (selection: Selection) => void
  edit: (graph: Graph) => void
  modelControl?: ReactNode
  guideAddNode?: Ref<HTMLButtonElement>
  guideNode?: { id: string; ref: Ref<HTMLElement> }
  undo?: () => void
  redo?: () => void
  remove: () => void
  warn: (message: string) => void
  initialViewport?: Viewport
  onViewportChange?: (viewport: Viewport | undefined) => void
  fitRequest?: number
}

function ZoomControls({ onAdjust, onFit, onActualSize }: { onAdjust: () => void; onFit: () => void; onActualSize: () => void }) {
  const { zoomIn, zoomOut } = useReactFlow()
  const { zoom } = useViewport()
  return (
    <div className="zoom">
      <button title="Zoom out" aria-label="Zoom out" onClickCapture={onAdjust} onClick={() => zoomOut()}><Minus /></button>
      <button title="Actual size" className="percentage" onClick={onActualSize}>{Math.round(zoom * 100)}%</button>
      <button title="Zoom in" aria-label="Zoom in" onClickCapture={onAdjust} onClick={() => zoomIn()}><Plus /></button>
      <i />
      <button title="Fit graph" aria-label="Fit graph" onClick={onFit}><Maximize /></button>
    </div>
  )
}

export function Canvas({ projectId, graph, groups: groupState, onGroupsChange, buildDecisions, events, liveActivity,
  subagents, subagentSelection, selectSubagent,
  waiting, questions, unread, dismissAddition, locked, selection, select, edit, modelControl, undo, redo, remove, warn,
  initialViewport, onViewportChange, fitRequest, guideAddNode, guideNode }: Props) {
  const frame = useRef<HTMLDivElement>(null)
  const spaceTarget = useRef<HTMLElement | null>(null)
  const panelWidth = useStore(state => state.width)
  const panelHeight = useStore(state => state.height)
  const viewMode = useRef<'fit' | 'actual' | 'manual'>(initialViewport ? 'manual' : 'fit')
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
  // Move the map beside the centered card only if the form won't fit below it.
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
    return waiting(step.id) ? waitingLabel : step.pending ? 'Pending' : step.rejected ? 'Rejected' : undefined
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
      ...wireAppearance({ selected, active, disconnected, blocked: !!trace?.isBlocker(edge), completed: from === 'completed' }),
    }
  })
  const groups = useCanvasGroups(nodes, edges, groupState, onGroupsChange,
    node => !!node.data.activity?.length || !!node.data.questions)
  const inspectedId = selectedId ?? subagentSelection?.nodeId
  const visibleSelection = inspectedId && groups.visibleId(inspectedId)
  const layoutFor = subagents?.size ? subagentLayout(groups.viewportNodes, groups.edges) : undefined
  const outsideRows = new Set<string>()
  let selectedSlot: ReturnType<typeof subagentSlot> | undefined
  const flowNodes = groups.nodes.map(node => {
    if (node.type !== 'task') return node
    const nodeId = node.id
    const agents = subagents?.get(nodeId)
    const data = node.data
    if (cardHeights.has(nodeId)) {
      // Use absolute positions during a drag, including grouped cards and headers.
      const maxHeight = cardHeightLimit(drag?.get(nodeId) ?? data.step, groups.viewportNodes)
      data.maxHeight = maxHeight
      if (data.questions) data.revealQuestions = () => revealQuestions(data.step, maxHeight)
    }
    // Let React Flow measure the normal card first. Neither placement changes
    // that box, so moving across a boundary cannot feed back into placement.
    if (!agents?.length || !node.measured?.height) return node
    const layout = layoutFor?.(nodeId, node.parentId)
    if (!layout) return node
    if (layout.placement === 'outside') outsideRows.add(nodeId)
    else data.insideRow = true
    const current = subagentSelection?.nodeId === nodeId ? subagentSelection : null
    const expanded = !!current && current.key === undefined
    if (current) selectedSlot = subagentSlot(layout, agents.length,
      expanded ? undefined : agents.findIndex(agent => agent.key === current.key))
    data.subagentRow = <SubagentRow agents={agents} parentName={taskTitle(data.step, data.start)} layout={layout}
      selectedKey={current?.key} expanded={expanded}
      onSelect={({ key }) => selectSubagent?.(current?.key === key ? null : { nodeId, key })}
      onShowAll={() => selectSubagent?.(expanded ? null : { nodeId })} />
    return node
  })
  function visibleHeight(node: Node) {
    return (node.measured?.height ?? height) + (outsideRows.has(node.id) ? subagentExtension : 0)
  }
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
    viewMode.current = 'manual'
    previousView.current = null
  }

  function actualSize() {
    const centered = !inspectedId && viewMode.current !== 'manual'
    adjust()
    if (selectedSlot) return revealCard({ actualSize: true })
    if (revealSelected) return revealSelected()
    if (centered) viewMode.current = 'actual'
    void flow.zoomTo(1)
  }

  // React Flow measures the canvas again when a panel opens or the window resizes.
  // Changes to the viewport itself must not trigger another fit.
  const answerHeight = revealSelected && fullDetail ? selected?.measured?.height : undefined
  const rowBottom = selectedSlot && selected?.type === 'task' ? visibleHeight(selected) : undefined
  const measure = { panelWidth, panelHeight, fitRequest, fitCount, additionCount, visibleSelection, answerHeight, answerWidth,
    outsideRows, cardHeights, rowBottom, selectedSlot, subagentSelection }
  const lastMeasure = useRef<typeof measure | null>(null)
  const hiddenAtFit = useRef(new Set<string>())
  useLayoutEffect(() => {
    if (!flow.viewportInitialized || !panelWidth || !panelHeight) return
    // A reopened canvas may already have live cards. Wait for their first measurement before fitting.
    if (groups.viewportNodes.some(node => node.measured?.height === undefined)) return
    // Fit must leave room for completed results and question forms that
    // reappear when zooming in. Keep the last full measurements for fitting only.
    if (fullDetail) fullHeights.current = cardHeights
    if (drag && selectedSlot) return
    const last = lastMeasure.current
    lastMeasure.current = measure
    const resized = last?.panelWidth !== panelWidth || last.panelHeight !== panelHeight
    const refit = last && (last.fitRequest !== fitRequest || last.fitCount !== fitCount || additionCount > last.additionCount)
    // A reopened group may have been fitted as just a header. Expanding or ungrouping
    // needs another fit only if the last one omitted the newly visible tasks.
    const revealed = hiddenAtFit.current.size && groups.viewportNodes.some(node => hiddenAtFit.current.has(node.id))
    // A lifecycle row can arrive after Fit, just before the card's new
    // measurement. Only refit as the row first crosses into the controls.
    const centered = !inspectedId && viewMode.current !== 'manual' && !marquee
    let lift = 0
    if (centered && !drag && !selection && last && outsideRows.size) {
      const view = flow.getViewport()
      const { x, y, zoom } = view
      for (const node of groups.viewportNodes) {
        if (!outsideRows.has(node.id)) continue
        const previous = last.outsideRows.has(node.id) ? last.cardHeights.get(node.id) ?? height : undefined
        if (previous && previous >= (node.measured?.height ?? height)) continue
        const nearMap = mapCorner === 'bottom-right' && x + (node.position.x + width) * zoom > panelWidth - map.width - map.margin
        const limit = panelHeight - (nearMap ? Math.max(clearance, map.height + map.margin) : clearance)
        const top = y + node.position.y * zoom
        if (!previous || top + (previous + subagentExtension) * zoom <= limit) {
          lift = Math.max(lift, top + visibleHeight(node) * zoom - limit)
        }
      }
      // Actual size keeps the chosen zoom and horizontal center. Only move
      // enough to clear the controls if the upper cards have room to spare.
      if (lift && !refit && viewMode.current === 'actual') {
        const inset = mapCorner === 'bottom-right' ? cardGap : map.height + map.margin
        if (groups.viewportNodes.every(node => y + node.position.y * zoom - lift >= inset)) {
          void flow.setViewport({ ...view, y: y - lift })
        }
      }
    }
    if (refit || (centered && viewMode.current === 'fit' && (resized || revealed || lift))) {
      hiddenAtFit.current = new Set(nodes.filter(n => groups.visibleId(n.id) !== n.id).map(n => n.id))
      viewMode.current = 'fit'
      previousView.current = null
      onViewportChange?.(undefined)
      const visible = groups.fitNodes(id => cardHeights.has(id) ? fullHeights.current.get(id) : undefined)
        .map(node => outsideRows.has(node.id) ? { ...node, measured: { ...node.measured, height: visibleHeight(node) } } : node)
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
    const sameView = !resized && !promptChanged && last?.visibleSelection === visibleSelection &&
      last?.subagentSelection === subagentSelection
    if (sameView && last?.rowBottom === rowBottom && last?.selectedSlot?.left === selectedSlot?.left) return
    if (!visibleSelection) {
      if (previousView.current) void flow.setViewport(previousView.current)
      previousView.current = null
      return
    }
    revealCard({ previous: sameView ? last : null })
  })

  // Opening an inspector preserves the zoom and restores the original pan
  // on close. Actual size explicitly chooses a new view of the selected row.
  function revealCard({ actualSize, previous }: { actualSize?: boolean; previous?: typeof measure | null }) {
    const node = groups.viewportNodes.find(n => n.id === visibleSelection)
    if (!node) return
    const view = actualSize ? {
      x: (panelWidth - width) / 2 - node.position.x,
      y: (panelHeight - visibleHeight(node)) / 2 - node.position.y,
      zoom: 1,
    } : flow.getViewport()
    function nudge(start: number, size: number, space: number) {
      if (size > space - 56) return (space - size) / 2 - start
      return Math.max(28 - start, Math.min(0, space - 28 - start - size))
    }
    const left = view.x + node.position.x * view.zoom
    const cardTop = view.y + node.position.y * view.zoom
    const reflow = previous?.selectedSlot
    // A log update must not bring back a robot the user panned away from.
    if (reflow && previous?.rowBottom) {
      const x = left + reflow.left * view.zoom
      const y = cardTop + previous.rowBottom * view.zoom
      const size = reflow.size * view.zoom
      if (x < 0 || x + size > panelWidth || y - size < 0 || y > panelHeight) return
    }
    // Siblings in the same column share the map gutter even when the
    // selected one is still running and the question is partly offscreen.
    const besideMap = sideMap && fullDetail
    const room = besideMap ? answerWidth : panelWidth
    const x = selectedSlot && (reflow || width * view.zoom > room)
      ? nudge(left + selectedSlot.left * view.zoom, selectedSlot.size * view.zoom, room)
      : nudge(left, width * view.zoom, room)
    const nearMap = mapCorner === 'top-left' ? left + x < map.width + map.margin
      : left + x + width * view.zoom > panelWidth - map.width - map.margin
    const top = !besideMap && nearMap && mapCorner !== 'bottom-right' ? map.height + map.margin : 0
    const bottom = besideMap ? clearance : nearMap && mapCorner === 'bottom-right' ? Math.max(toolbarClearance, map.height + map.margin) : toolbarClearance
    const start = cardTop - top
    const size = visibleHeight(node) * view.zoom
    const space = panelHeight - bottom - top
    const slot = selectedSlot && selectedSlot.size * view.zoom
    const y = slot && (reflow || size > space)
      ? nudge(start + size - slot, slot, space) : nudge(start, size, space)
    if (x || y || actualSize) {
      if (!actualSize) previousView.current ??= view
      void flow.setViewport({ x: view.x + x, y: view.y + y, zoom: view.zoom })
    }
  }

  function apply(change: GraphEdit) {
    if (locked) return
    try {
      const next = editGraph(graph, groupState, change)
      edit(next.graph)
      if (next.nodeId) select(next.nodeId)
    } catch (error) {
      warn(error instanceof Error ? error.message : String(error))
    }
  }

  function cleanGraph() {
    const next = editGraph(graph, groupState, { kind: 'clean' }).graph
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
    apply({ kind: 'add', ...pos, port })
  }

  function addFromToolbar() {
    const start = guideAddNode && graph.nodes.find(node => node.id === startId)
    if (!start) return add()
    // The guided action is the same single edit as dragging from the Start Node's output.
    add({ x: start.x + columnSpacing, y: start.y }, { id: start.id, outgoing: true })
    setFitCount(n => n + 1)
  }

  return <GuideNode value={guideNode}>
    <div className="canvas" data-side-map={sideMap && fullDetail || undefined} ref={frame} onKeyDown={event => {
      // React Flow's keyboard selection alone does not open the inspector.
      if (!(event.target instanceof HTMLElement) || !event.target.matches('.react-flow__node:has(> .task)')) return
      // A held Space is also the pan gesture. Activate completed results on
      // release only when no pointer gesture or focus change intervened.
      if (event.key === ' ' && !event.repeat && event.target.matches(':has(> .task.completed > .node-result-preview)')) {
        spaceTarget.current = event.target
      }
      if ((event.key === 'Enter' && !event.target.matches(':has(.task.addition)')) ||
        (event.key === ' ' && event.target.matches(':has(.task.pending, .task.rejected, .task.waiting)'))) {
        event.preventDefault()
        event.target.click()
      }
    }} onPointerDownCapture={() => { spaceTarget.current = null }} onBlur={() => { spaceTarget.current = null }}
      onKeyUp={event => {
        if (event.key !== ' ') return
        const target = spaceTarget.current
        spaceTarget.current = null
        if (target && event.target === target) target.click()
      }}>
      <ReactFlow<TaskNode | CanvasGroupNode, Wire>
        nodes={flowNodes} edges={groups.edges} nodeTypes={nodeTypes} edgeTypes={edgeTypes}
        defaultViewport={initialViewport} minZoom={minZoom} maxZoom={2.5}
        onMoveEnd={(_, viewport) => {
          if (viewMode.current !== 'fit' && !previousView.current) onViewportChange?.(viewport)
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
          if (final.size) apply({ kind: 'move', positions: Array.from(final, ([nodeId, pos]) => ({ nodeId, ...pos })) })
        }}
        onEdgeClick={(_, edge) => {
          if (locked) return
          const { source, target, selectable } = groups.originalEdge(edge)
          select(selectable ? { source, target } : null)
        }}
        onPaneClick={() => select(null)}
        onConnect={({ source, target }) => {
          if (tasks.has(source) && tasks.has(target) && !graph.edges.some(e => sameEdge(e, { source, target }))) {
            apply({ kind: 'connect', source, target })
          }
        }}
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
      <CanvasPreview events={events} subagents={subagents} frame={frame} />
      <ZoomControls onAdjust={adjust} onActualSize={actualSize} onFit={() => setFitCount(n => n + 1)} />
      <div className="toolbar">
        <button title="Undo (Ctrl+Z)" aria-label="Undo" onClick={undo} disabled={!undo}><Undo2 /></button>
        <button title="Redo (Ctrl+Shift+Z)" aria-label="Redo" onClick={redo} disabled={!redo}><Redo2 /></button>
        <i />
        <button title="Clean graph" aria-label="Clean graph" onClick={cleanGraph} disabled={locked || graph.nodes.length < 2}>
          <Network />
        </button>
        {groups.groupSelection && <GroupSelectionButton onGroup={groups.groupSelection} />}
        {modelControl}
        <i />
        <button ref={guideAddNode} className="add" onClick={addFromToolbar} aria-label="Add node" disabled={locked}>
          <Plus /><span>Add node</span>
        </button>
      </div>
    </div>
  </GuideNode>
}
