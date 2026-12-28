import { useCallback, useLayoutEffect, useRef, useState } from 'react'
import { driver, type AllowedButtons } from 'driver.js'
import { runOrder, startNodeId } from './plan'
import type { RunState } from './run-state'
import type { Workspace } from './workspace'
import 'driver.js/dist/driver.css'
import './setup-tour.css'

const stages = ['settings', 'folder', 'project', 'start', 'first', 'add', 'second', 'run', 'result'] as const
type Stage = typeof stages[number]
const soloStages: readonly Stage[] = stages.filter(stage => stage !== 'second')
type Tour = {
  stage: Stage
  connection?: string
  projectId?: string
  canvasId?: string
  firstId?: string
  secondId?: string
  result?: { dispatchId: string; nodeId: string }
}

const cards = {
  settings: {
    title: 'Connect Codex or a provider',
    description: 'Open Settings to choose which AI handles your tasks and Quick Chat.',
  },
  folder: {
    title: 'Choose a project folder',
    description: 'Select the folder where your tasks will run. Each project keeps its canvases together.',
  },
  project: {
    title: 'Add a canvas',
    description: 'Select the plus button beside your project to create a space to arrange and connect tasks.',
  },
  start: {
    title: 'Add a Start Node',
    description: 'Choose Add node to create the first task in your run.',
  },
  first: {
    title: 'Set up the first node',
    description: 'Give the task a title. Write what you want it to do in Instructions.',
  },
  add: {
    title: 'Add a second node',
    description: 'Add a task that receives the first node’s output, or choose Next to skip it and see the Run step.',
  },
  second: {
    title: 'Set up the second node',
    description: 'Add a title and instructions for using the first node’s output.',
  },
  run: {
    title: 'Run the canvas',
    description: 'Choose Run and answer any prompts. When the tasks finish, review their output.',
  },
  resume: {
    title: 'Resume the run',
    description: 'Choose Resume to continue from the last completed task.',
  },
  sidebar: {
    title: 'Show sidebar',
    description: 'Open the sidebar to find Quick Chat beside your project.',
  },
  result: {
    title: 'Open Quick Chat',
    description: 'Ask about your project in Quick Chat. You can also ask Quick Chat or any node to create a canvas.',
  },
}

export function useSetupTour(
  { projects, documents, activeId, tabs, open, update }: Workspace,
  showSidebar: () => void,
  hideOverlay: () => void,
) {
  // The displayed stage is independent of what the user has actually created.
  const [tour, setTour] = useState<Tour | undefined>(() =>
    !projects.length && !documents.length ? { stage: 'settings' } : undefined)
  const stage = tour?.stage
  const projectId = tour?.projectId
  const canvas = tour?.canvasId ? documents.find(doc => doc.id === tour.canvasId && doc.projectId === projectId) : undefined
  const canvasId = canvas?.id
  const [first, second] = canvas ? runOrder(canvas.graph) : []
  const firstId = first?.id
  const secondId = second?.id
  const path = (stage === 'run' || stage === 'result') && !secondId ? soloStages : stages
  const index = stage ? path.indexOf(stage) : -1
  const finish = useCallback(() => setTour(undefined), [])
  const visit = useCallback((target: Stage) => {
    if (target === 'settings' || target === 'folder' || target === 'project') {
      showSidebar()
    } else if (target !== 'result') {
      if (canvasId && activeId !== canvasId) open(canvasId)
      hideOverlay()
    }
    setTour(previous => previous && { ...previous, stage: target })
  }, [activeId, canvasId, open, hideOverlay, showSidebar])

  // Choose the new stage before React attaches refs. Otherwise adding a node
  // briefly gives both its canvas card and its editor control of Driver.
  if (tour && (tour.firstId !== firstId || tour.secondId !== secondId)) {
    let next = tour.stage
    if (stage === 'start' && !tour.firstId && firstId) next = 'first'
    if (stage === 'add' && !tour.secondId && secondId) next = 'second'
    if (stage === 'first' && !firstId) next = 'start'
    if ((stage === 'second' || stage === 'run') && tour.secondId && !secondId) next = firstId ? 'add' : 'start'
    setTour({ ...tour, stage: next, firstId, secondId })
  }

  // Navigation can overtake Add canvas, and an edit can retire the result
  // before run-ended arrives. Check each reply against the committed document.
  const [candidate, setCandidate] = useState<{ canvasId: string; dispatchId?: string }>()
  useLayoutEffect(() => {
    if (!candidate) return
    setCandidate(undefined)
    if (!tour || !projectId) return
    const { canvasId, dispatchId } = candidate
    if (!dispatchId) {
      if (stage !== 'project' || canvasId !== activeId || !tabs.includes(canvasId) ||
        !documents.some(doc => doc.id === canvasId && doc.projectId === projectId)) return
      setTour({ ...tour, stage: 'start', canvasId, result: undefined })
      return
    }
    if (!canvas || canvas.id !== canvasId || canvas.busy || !firstId) return
    const { run, progress } = canvas
    if (run?.dispatchId !== dispatchId || run.status !== 'completed' || startNodeId(run.graph) !== firstId ||
      !run.nodes.every(node => node.status === 'completed') || !run.nodes.some(node => node.nodeId === firstId) ||
      !progress.some(event => event.nodeId === firstId && event.status === 'completed' && event.output?.trim())) return
    setTour({ ...tour, stage: 'result', result: { dispatchId, nodeId: firstId } })
    update(canvasId, doc => ({ ...doc, selection: firstId, showActivity: false }))
  }, [candidate, tour, stage, projectId, canvas, firstId, activeId, tabs, documents, update])

  const provider = !!tour?.connection && tour.connection !== 'codex'
  const nodeId = stage === 'start' || stage === 'first' ? firstId
    : stage === 'add' || stage === 'second' ? secondId : undefined
  const reconnect = stage === 'add' && !secondId && canvas?.graph.nodes.some(node =>
    node.id !== firstId && !node.additionOf && !node.rejected)
  const previousStage = useRef<Stage>(undefined)
  // Detaching the ref removes Driver's overlay while a dialog or live run needs input.
  const highlight = useCallback((element?: HTMLElement | null, resumable = false) => {
    if (element === null || !stage) return
    const showButtons: AllowedButtons[] = ['close']
    if (index > 0) showButtons.push('previous')
    if (index < path.length - 1) showButtons.push('next')
    const adding = stage === 'start' || stage === 'add'
    const instructions = stage === 'first' || stage === 'second'
    const interactive = !!element && (adding || instructions || stage === 'run' || stage === 'result')
    // Keep the caret when an edit changes Resume back to Run. Moving to a
    // different guide step should instead focus the newly highlighted control.
    const editing = previousStage.current === stage && interactive && document.activeElement?.matches('input, textarea, select')
    previousStage.current = stage
    const focus = !element ? 'popover' : editing ? 'none' : 'element'
    const card = element?.id === 'show-sidebar' ? cards.sidebar
      : reconnect ? { ...cards.add, description: 'Drag from the first node’s right port to the second node’s left port. Next skips to the Run step.' }
      : stage === 'run' && resumable ? cards.resume
      : stage === 'run' && provider ? { ...cards.run, description: 'Choose a provider and model in Model settings. Select Run, then review the output.' }
      : stage === 'start' && nodeId ? { ...cards.start, description: 'The Start Node is the first task to run. Select it to review its instructions.' }
      : stage === 'add' && nodeId ? { ...cards.add, description: 'This task receives the first node’s output. Select it to review its instructions.' }
      : cards[stage]
    const guide = driver({
      animate: false,
      focus,
      overlayColor: 'var(--midnight)',
      overlayOpacity: .4,
      stagePadding: 4,
      stageRadius: 8,
      allowKeyboardControl: false,
      allowPageInteraction: interactive,
      allowedElements: instructions
        ? '.canvas-page > header, .node-inspector .retry, .node-inspector button:has(+ .model-settings), .workbench > .alert'
        : stage === 'settings' ? undefined : '.workbench > .alert',
      onDestroyed: (_, __, { reason }) => {
        element?.removeAttribute('aria-describedby')
        if (reason !== 'api' && reason !== 'replaced') finish()
      },
    })
    guide.highlight({
      element,
      popover: {
        ...card,
        popoverClass: (instructions || reconnect) && element ? 'setup-tour setup-tour-canvas' : 'setup-tour',
        side: (adding && !nodeId) || element?.closest('.sidebar') ? 'right' : 'bottom',
        align: adding || instructions || stage === 'run' ? 'end' : 'center',
        showButtons,
        showProgress: true,
        progressText: (index + 1) + ' of ' + path.length,
        onPrevClick: () => visit(path[index - 1]),
        onNextClick: () => visit(stage === 'add' && !nodeId ? 'run' : path[index + 1]),
        closeBtnLabel: 'Skip',
        onPopoverRender: ({ wrapper, title, description, closeButton, progress }) => {
          wrapper.setAttribute('role', 'group')
          element?.setAttribute('aria-describedby', title.id + ' ' + description.id)
          // Moving focus reads the target's description. Keep Driver's live
          // announcement only when focus stays put, such as while editing.
          if (focus === 'element' && document.activeElement !== element) {
            document.querySelector('.driver-live-region')?.setAttribute('aria-live', 'off')
          }
          closeButton.textContent = 'Skip'
          progress.after(closeButton)
        },
      },
    })

    const keydown = (event: KeyboardEvent) => {
      if ((event.key !== 'Escape' && event.key !== 'Tab') || event.isComposing || event.ctrlKey ||
        event.altKey || event.metaKey || document.querySelector(':popover-open, :modal') ||
        (event.target instanceof Element && event.target.hasAttribute('aria-activedescendant'))) return
      // On interactive steps Driver leaves Tab to the page. The compact
      // sidebar normally wraps focus before it can reach the tour's footer.
      if (event.key === 'Tab' && interactive) {
        const skip = guide.getState().popover?.closeButton
        const last = (instructions && element.querySelector('textarea')) || element
        if (skip && event.target === last && !event.shiftKey) {
          event.preventDefault()
          // Let a completed Title and Instructions pair advance on Tab.
          // A direct click on a tour control handles its own navigation.
          if (last !== element) last.blur()
          skip.focus()
        } else if (event.target === skip && event.shiftKey) {
          event.preventDefault()
          last.focus()
        }
      }
      // Ignore keyup from closing Settings with Escape.
      if (event.key !== 'Escape') return
      event.preventDefault()
      finish()
    }
    window.addEventListener('keydown', keydown, true)
    return () => {
      window.removeEventListener('keydown', keydown, true)
      if (guide.isActive()) guide.destroy()
    }
  }, [stage, nodeId, provider, reconnect, index, path, visit, finish])

  // Driver centers a card without an element. Users can read ahead even
  // when they haven't created a project, a canvas or a node yet.
  const preview = stage === 'project' || stage === 'result' ? !projectId
    : stage === 'start' ? !canvas
    : stage === 'first' || stage === 'add' || stage === 'run' ? !firstId
    : stage === 'second' && !secondId
  useLayoutEffect(() => {
    if (preview) return highlight()
  }, [preview, highlight])

  if (!tour || preview) return
  if (stage === 'result' && projectId) return {
    result: { projectId, canvasId, ...tour.result }, guideChat: highlight, onChatReady: finish,
  }
  if (stage === 'project' && projectId) return {
    project: { projectId },
    addCanvas: highlight,
    onCanvasCreated: (canvasId: string) => setCandidate({ canvasId }),
  }
  if (stage === 'settings') return {
    settings: highlight,
    onConnected: (connection: string) => {
      if (activeId) showSidebar()
      setTour({ ...tour, stage: 'folder', connection })
    },
  }
  if (stage === 'folder') return {
    folder: highlight,
    onProjectChosen: (projectId: string) => setTour({
      ...tour, stage: 'project', projectId, canvasId: projectId === tour.projectId ? tour.canvasId : undefined,
    }),
  }
  if (!canvasId || !projectId || !stage || stage === 'result' || stage === 'project') return
  return {
    canvas: { stage, canvasId, projectId, nodeId },
    guideRun: highlight,
    onNodeEdited: (id: string) => {
      if (id === nodeId && (stage === 'first' || stage === 'second')) visit(stage === 'first' ? 'add' : 'run')
    },
    onRunCompleted: (run: RunState) => {
      if (run.canvasId === canvasId && run.projectId === projectId) setCandidate({ canvasId, dispatchId: run.dispatchId })
    },
  }
}
