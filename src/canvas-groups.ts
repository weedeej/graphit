import { useState } from 'react'
import { useStore, type Edge, type Node, type XYPosition } from '@xyflow/react'
import {
  collapsedGroupHeight, groupHandles, groupHeaderHeight, groupPadding, type CanvasGroupNode,
} from './canvas-group-node'
import { height, width } from './layout'

type Group = { id: string; ids: string[]; collapsed: boolean }

function memberBounds(members: Node[]) {
  let x = Infinity, y = Infinity, right = -Infinity, bottom = -Infinity
  for (const node of members) {
    x = Math.min(x, node.position.x)
    y = Math.min(y, node.position.y)
    right = Math.max(right, node.position.x + (node.measured?.width ?? node.width ?? width))
    bottom = Math.max(bottom, node.position.y + (node.measured?.height ?? node.height ?? height))
  }
  return { x, y, width: right - x, height: bottom - y }
}

// The canvas owns absolute task positions and real wire endpoints. Only React Flow
// sees the parents, relative coordinates and temporary endpoints below.
export function useCanvasGroups<N extends Node, E extends Edge>(nodes: N[], edges: E[], keepMounted?: (node: N) => boolean) {
  const [groups, setGroups] = useState<Group[]>([])
  const [dragOrigins, setDragOrigins] = useState<Map<string, XYPosition>>()
  const byId = new Map(nodes.map(node => [node.id, node]))
  const active = groups.flatMap(group => {
    const members = group.ids.flatMap(id => byId.get(id) ?? [])
    if (members.length < 2) return []
    return [{ ...group, members, inputs: [] as E[], outputs: [] as E[], hasSelection: members.some(n => n.selected) }]
  })
  const parent = new Map(active.flatMap(group => group.members.map(node => [node.id, group] as const)))
  const selected = nodes.filter(node => node.selected)
  const groupSelection = selected.length > 1 && selected.every(node => !parent.has(node.id))
    ? () => {
      const group = { id: crypto.randomUUID(), ids: selected.map(node => node.id), collapsed: false }
      // A previous group may have lost members to deletion. Don't revive an
      // overlapping parent if those tasks return through undo.
      setGroups(current => [...current.filter(g => !g.ids.some(id => group.ids.includes(id))), group])
    } : undefined

  function collapsedParent(id: string) {
    const group = parent.get(id)
    return group?.collapsed ? group : undefined
  }

  function projectWire(edge: E): E {
    const from = collapsedParent(edge.source)
    const to = collapsedParent(edge.target)
    if (!from && !to) return edge
    if (from && from === to) {
      if (edge.selected) from.hasSelection = true
      return { ...edge, hidden: true }
    }
    // One port per wire keeps parallel connections independently selectable.
    from?.outputs.push(edge)
    to?.inputs.push(edge)
    const name = (id: string) => byId.get(id)?.ariaLabel || id
    return {
      ...edge,
      ariaLabel: edge.ariaLabel ?? `Edge from ${name(edge.source)} to ${name(edge.target)}`,
      ...(from && { source: from.id, sourceHandle: edge.id }),
      ...(to && { target: to.id, targetHandle: edge.id }),
    }
  }

  function ports(wires: E[], end: 'source' | 'target') {
    const y = (edge: E) => byId.get(edge[end])?.position.y ?? 0
    return wires.sort((a, b) => y(a) - y(b)).map(edge => edge.id)
  }

  const wires = active.some(group => group.collapsed) ? edges.map(projectWire) : edges
  const frames = active.map<CanvasGroupNode>(({ id, collapsed, members, inputs, outputs, hasSelection }) => {
    const bounds = memberBounds(members)
    const label = members.map(node => node.ariaLabel).filter(Boolean).join(' · ') || members.length + ' nodes'
    const w = collapsed ? width : bounds.width + 2 * groupPadding
    const h = collapsed ? collapsedGroupHeight(Math.max(inputs.length, outputs.length))
      : bounds.height + groupHeaderHeight + 2 * groupPadding
    const handles = collapsed ? groupHandles(ports(inputs, 'source'), ports(outputs, 'target'), w, h) : []
    return {
      id, type: 'canvasGroup',
      position: { x: bounds.x - groupPadding, y: bounds.y - groupHeaderHeight - groupPadding },
      width: w, height: h, measured: { width: w, height: h }, handles: collapsed ? handles : undefined,
      selectable: false, draggable: false, connectable: false, focusable: false, deletable: false,
      style: { pointerEvents: 'none' },
      data: {
        label, collapsed, hasSelection, handles,
        onToggle: () => setGroups(current => current.map(g => g.id === id ? { ...g, collapsed: !g.collapsed } : g)),
        onUngroup: () => setGroups(current => current.filter(g => g.id !== id)),
      },
    }
  })
  // React Flow applies controlled node changes before updating the wires.
  // Keep outgoing handle geometry for that transition only, without rendering it.
  const portsByFrame = frames.map(frame => new Set(frame.data.handles.map(h => h.id)))
  const retiring = useStore(({ nodeLookup }) => frames.map(({ id, data }, i) => {
    if (!data.collapsed) return
    const previous = nodeLookup.get(id)?.data as CanvasGroupNode['data'] | undefined
    return previous?.handles.some(h => !portsByFrame[i].has(h.id)) ? previous.handles : undefined
  }), (a, b) => a.length === b.length && a.every((handles, i) => handles === b[i]))

  // React Flow compares successive relative positions during a drag. Keep its
  // origin fixed until drop, moving just the outline with the live bounds.
  const origins = new Map(frames.map(frame => [frame.id, dragOrigins?.get(frame.id) ?? frame.position]))
  const parents = frames.map((frame, i) => {
    const old = retiring[i]?.filter(h => !portsByFrame[i].has(h.id))
    if (old?.length) frame = { ...frame, handles: [...frame.data.handles, ...old] }
    const position = dragOrigins?.get(frame.id)
    if (!position) return frame
    const translate = `${frame.position.x - position.x}px ${frame.position.y - position.y}px`
    return { ...frame, position, style: { ...frame.style, translate } }
  })
  function projectTask(node: N): N {
    const group = parent.get(node.id)
    if (!group) return node
    // React Flow unmounts hidden nodes. Keep live forms and scroll positions
    // intact in an inert wrapper inside the collapsed frame's bounds.
    if (group.collapsed && keepMounted?.(node)) {
      return {
        ...node, parentId: group.id, position: { x: 0, y: 0 }, height: 0, measured: { ...node.measured, height: 0 },
        selected: false, selectable: false, draggable: false, connectable: false, focusable: false,
        domAttributes: { inert: true }, style: { visibility: 'hidden', pointerEvents: 'none' },
      }
    }
    const origin = origins.get(group.id)!
    return {
      ...node, parentId: group.id,
      position: { x: node.position.x - origin.x, y: node.position.y - origin.y },
      ...(group.collapsed && { hidden: true, draggable: false }),
    }
  }

  function positions(moved: Node[]) {
    if (moved[0]?.dragging && !dragOrigins && moved.some(node => node.parentId)) setDragOrigins(origins)
    if (!moved[0]?.dragging && dragOrigins) setDragOrigins(undefined)
    const absolute = new Map<string, XYPosition>()
    for (const { id, parentId, position, hidden } of moved) {
      if (hidden || !byId.has(id) || collapsedParent(id)) continue
      const origin = parentId && origins.get(parentId)
      absolute.set(id, origin ? { x: position.x + origin.x, y: position.y + origin.y } : position)
    }
    return absolute
  }

  const viewportNodes = frames.length ? [...frames, ...nodes.filter(n => !n.hidden && !collapsedParent(n.id))] : nodes
  return {
    nodes: frames.length ? [...parents, ...nodes.map(projectTask)] : nodes,
    edges: wires,
    viewportNodes,
    fitNodes(fullHeight: (id: string) => number | undefined) {
      return viewportNodes.map(node => {
        const full = fullHeight(node.id)
        if (!full || full <= (node.measured?.height ?? height)) return node
        // Include the bottom of the expanded frame when its last card grows.
        return { ...node, measured: { ...node.measured, height: full + (parent.has(node.id) ? groupPadding : 0) } }
      })
    },
    groupSelection, positions,
    visibleId: (id: string) => collapsedParent(id)?.id ?? id,
    marqueeIds: (hits: Node[]) => hits.filter(n => !n.hidden && byId.has(n.id) && !collapsedParent(n.id)).map(n => n.id),
    originalEdge: (edge: E) => edges.find(e => e.id === edge.id) ?? edge,
  }
}
