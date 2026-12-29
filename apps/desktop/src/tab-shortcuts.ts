import { useEffect, useEffectEvent, useLayoutEffect, useRef } from 'react'
import type { Workspace } from './workspace'

function promote(order: string[], id: string) {
  return [id, ...order.filter(tab => tab !== id)]
}

function protectedTarget(target: EventTarget | null) {
  if (!(target instanceof Element)) return false
  if (target.closest('dialog, .quick-chat, .chat-composer, .codex-prompt, [aria-activedescendant]')) return true
  // Canvas titles and node fields save on every edit. Other inputs can hold unsubmitted drafts.
  return !!target.closest('input, textarea, select, [contenteditable]') &&
    !target.matches('.graph-title, .node-fields :is(input, textarea), .inspector-instructions textarea, .node-inspector h2 textarea')
}

export function useTabShortcuts(workspace: Workspace, activate: (id: string) => void,
  choose: (projectId?: string) => void, closeTab: (id: string) => void) {
  const { tabs, activeId } = workspace
  const recent = useRef<string[]>([])
  const cyclingTo = useRef<string>(undefined)
  const focus = useRef<string>(undefined)

  useLayoutEffect(() => {
    // New background tabs follow visited ones. A drag or pin never changes recency.
    const open = new Set(tabs)
    recent.current = [...new Set([...recent.current, ...tabs])].filter(id => open.has(id))
    if (activeId !== cyclingTo.current) {
      cyclingTo.current = undefined
      if (activeId) recent.current = promote(recent.current, activeId)
    }
    if (focus.current === activeId) document.querySelector<HTMLElement>('.tabs [aria-selected=true]')?.focus()
    focus.current = undefined
  }, [tabs, activeId])

  // Only the final destination counts as a visit. The next Ctrl+Tab returns to the origin.
  function finishCycle() {
    if (cyclingTo.current) recent.current = promote(recent.current, cyclingTo.current)
    cyclingTo.current = undefined
  }

  const keydown = useEffectEvent((event: KeyboardEvent) => {
    if (!event.ctrlKey || event.altKey || event.metaKey || event.defaultPrevented) return
    const key = event.key.toLowerCase()
    if (!['tab', 'pageup', 'pagedown', 't', 'w'].includes(key)) return
    if (event.shiftKey && key !== 'tab' && key !== 't') return
    // Suppress native close even inside controls which stop keyboard events from bubbling.
    if (key === 'w') event.preventDefault()
    if (event.isComposing || event.keyCode === 229 || protectedTarget(event.target) ||
      document.querySelector(':modal, :popover-open, .setup-tour, .menu > .dropdown, .work-area[inert]')) return
    event.preventDefault()
    if (key !== 'tab') finishCycle()
    if (key === 'w') {
      if (activeId && !event.repeat) closeTab(activeId)
      return
    }
    if (key === 't') {
      if (event.repeat) return
      if (event.shiftKey) {
        focus.current = workspace.reopenTab()
      } else {
        const projectId = workspace.documents.find(doc => doc.id === activeId)?.projectId
        if (projectId && !workspace.choosing) choose(projectId)
      }
      return
    }
    if (tabs.length < 2) return
    const order = key === 'tab' ? recent.current : tabs
    const step = event.shiftKey || key === 'pageup' ? -1 : 1
    const id = order[(order.indexOf(activeId) + step + order.length) % order.length]
    if (key === 'tab') cyclingTo.current = id
    focus.current = id
    activate(id)
  })

  useEffect(() => {
    function keyup(event: KeyboardEvent) {
      if (event.key === 'Control') finishCycle()
    }
    window.addEventListener('keydown', keydown, true)
    window.addEventListener('keyup', keyup, true)
    window.addEventListener('blur', finishCycle)
    return () => {
      window.removeEventListener('keydown', keydown, true)
      window.removeEventListener('keyup', keyup, true)
      window.removeEventListener('blur', finishCycle)
    }
  }, [])
}
