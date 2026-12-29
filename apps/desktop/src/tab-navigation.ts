export type TabNavigation = {
  tabs: string[]
  activeId: string
  // Pins are always the leading portion of the strip, in strip order.
  pinnedTabs: string[]
  closed: { id: string; index: number; pinned: boolean }[]
}

export function openTab(state: TabNavigation, id: string, background = false): TabNavigation {
  const activeId = background && state.activeId ? state.activeId : id
  if (state.tabs.includes(id)) return activeId === state.activeId ? state : { ...state, activeId }
  // Opening a saved canvas from elsewhere also consumes its closed-tab entry.
  return { ...state, activeId, tabs: [...state.tabs, id], closed: state.closed.filter(tab => tab.id !== id) }
}

export function closeSelection(state: TabNavigation, ids: Set<string>): TabNavigation {
  const tabs: string[] = []
  const closed = [...state.closed]
  let pins = state.pinnedTabs.length
  let activeIndex = -1
  state.tabs.forEach((id, index) => {
    if (!ids.has(id)) return tabs.push(id)
    const pinned = index < state.pinnedTabs.length
    if (pinned) pins--
    if (id === state.activeId) activeIndex = tabs.length
    // Record each slot after the earlier removals so reopening in reverse restores the strip.
    closed.push({ id, index: tabs.length, pinned })
  })
  if (tabs.length === state.tabs.length) return state
  const activeId = activeIndex < 0 ? state.activeId : tabs[activeIndex] ?? tabs.at(-1) ?? ''
  return { tabs, activeId, pinnedTabs: tabs.slice(0, pins), closed }
}

export function reopenLast(state: TabNavigation): TabNavigation {
  const entry = state.closed.at(-1)
  if (!entry) return state
  const { id, index, pinned } = entry
  const pins = state.pinnedTabs.length
  const tabs = state.tabs.toSpliced(pinned ? Math.min(index, pins) : Math.max(index, pins), 0, id)
  return { tabs, activeId: id, pinnedTabs: tabs.slice(0, pinned ? pins + 1 : pins), closed: state.closed.slice(0, -1) }
}

function reposition(state: TabNavigation, from: number, to: number, pins: number): TabNavigation {
  const tabs = [...state.tabs]
  const [id] = tabs.splice(from, 1)
  tabs.splice(to, 0, id)
  return { ...state, tabs, pinnedTabs: tabs.slice(0, pins) }
}

export function togglePin(state: TabNavigation, id: string): TabNavigation {
  const index = state.tabs.indexOf(id)
  if (index < 0) return state
  const pins = state.pinnedTabs.length
  return index < pins ? reposition(state, index, pins - 1, pins - 1) : reposition(state, index, pins, pins + 1)
}

export function moveInStrip(state: TabNavigation, id: string, toIndex: number): TabNavigation {
  const index = state.tabs.indexOf(id)
  if (index < 0 || !Number.isInteger(toIndex)) return state
  const pins = state.pinnedTabs.length
  const to = index < pins
    ? Math.max(0, Math.min(toIndex, pins - 1))
    : Math.max(pins, Math.min(toIndex, state.tabs.length - 1))
  return index === to ? state : reposition(state, index, to, pins)
}
