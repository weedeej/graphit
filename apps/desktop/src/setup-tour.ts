import { useCallback, useLayoutEffect, useState } from 'react'
import { driver, type AllowedButtons } from 'driver.js'
import { startNodeId } from './plan'
import type { RunState } from './run-state'
import type { Workspace } from './workspace'
import 'driver.js/dist/driver.css'
import './setup-tour.css'

type GuidedCanvas = { connection: string; projectId: string; canvasId: string }
type Step =
  | { kind: 'settings' }
  | { kind: 'folder'; connection: string }
  | { kind: 'project'; connection: string; projectId: string }
  | (GuidedCanvas & { kind: 'canvas' })
  | (GuidedCanvas & { kind: 'result'; dispatchId: string; nodeId: string })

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
    description: 'Select the plus button to create a space where you can arrange and connect tasks.',
  },
  start: {
    title: 'Add a Start Node',
    description: 'Choose Add node to create the first task in your run.',
  },
  add: {
    title: 'Add a second node',
    description: 'Choose Add node to connect a new task that receives the Start Node’s output.',
  },
  connect: {
    title: 'Connect the nodes',
    description: 'Drag from the Start Node’s right port to the second node’s left port to pass the output along.',
  },
  canvas: {
    title: 'Run both nodes',
    description: 'Give each node instructions. Choose Run to execute the tasks in order.',
  },
  provider: {
    title: 'Run both nodes',
    description: 'Choose a provider and model, give both nodes instructions and select Run.',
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
    description: 'Select Quick Chat to ask about your project without adding a node.',
  },
}

export function useSetupTour(
  { projects, documents, activeId, tabs, open, update }: Workspace,
  showSidebar: () => void,
  hideOverlay: () => void,
) {
  const empty = !projects.length && !documents.length
  // Successful actions append to the tour. Reviewing a step only moves the
  // highlight, leaving the completed actions and the current task intact.
  const [steps, setSteps] = useState<Step[]>(() => empty ? [{ kind: 'settings' }] : [])
  const [review, setReview] = useState<number>()
  const index = review ?? steps.length - 1
  const step = steps[index]
  const current = steps.at(-1)
  const guidedCanvasId = current && 'canvasId' in current ? current.canvasId : undefined
  const reopenCanvas = guidedCanvasId && activeId !== guidedCanvasId && documents.some(doc => doc.id === guidedCanvasId)
  const [candidate, setCandidate] = useState<{ canvasId: string; dispatchId?: string }>()
  const finish = useCallback(() => setSteps([]), [])
  const advance = useCallback((next: Step) => {
    setSteps(history => history.at(-1) === step ? [...history, next] : history)
  }, [step])
  const visit = useCallback((target: number) => {
    const destination = steps[target]
    if (!destination) return
    if (destination.kind === 'canvas') {
      if (reopenCanvas) open(destination.canvasId)
      hideOverlay()
    } else showSidebar()
    setReview(target === steps.length - 1 ? undefined : target)
  }, [steps, open, reopenCanvas, hideOverlay, showSidebar])

  // Check each reply against the committed document once. Navigation can overtake
  // Add canvas, and an edit can retire the result before run-ended arrives.
  useLayoutEffect(() => {
    if (!candidate) return
    setCandidate(undefined)
    if (review !== undefined || (step?.kind !== 'project' && step?.kind !== 'canvas')) return
    const { canvasId, dispatchId } = candidate
    const canvas = documents.find(doc => doc.id === canvasId && doc.projectId === step.projectId)
    if (!canvas) return
    const nodeId = startNodeId(canvas.graph)
    if (!nodeId) return
    if (step.kind === 'project') {
      if (dispatchId || canvasId !== activeId || !tabs.includes(canvasId)) return
      advance({ ...step, kind: 'canvas', canvasId })
    } else {
      const { run, progress } = canvas
      if (!dispatchId || canvasId !== step.canvasId || canvas.busy || run?.dispatchId !== dispatchId ||
        run.status !== 'completed' || startNodeId(run.graph) !== nodeId ||
        run.nodes.length < 2 || !run.nodes.every(node => node.status === 'completed') ||
        !run.nodes.some(node => node.nodeId === nodeId) ||
        !progress.some(event => event.nodeId === nodeId && event.status === 'completed' && event.output?.trim())) return
      advance({ ...step, kind: 'result', dispatchId, nodeId })
    }
    update(canvasId, doc => ({ ...doc, selection: nodeId, showActivity: false }))
  }, [candidate, step, review, activeId, tabs, documents, update, advance])

  // Detaching the ref removes Driver's overlay and keyboard handlers while a
  // dialog or a live run needs input. Editing can change Resume back to Run.
  const highlight = useCallback((element: HTMLElement | null, resumable = false, prompt?: 'start' | 'add' | 'connect') => {
    if (!element || !step) return
    const reviewing = review !== undefined
    const showButtons: AllowedButtons[] = ['close']
    if (index > 0) showButtons.push('previous')
    if (reviewing) showButtons.push('next')
    const adding = prompt === 'add' || prompt === 'start'
    const instructions = element instanceof HTMLTextAreaElement
    const editing = step.kind === 'canvas' && document.activeElement?.matches('input, textarea, select')
    const focus = reviewing ? 'popover' : editing ? 'none' : 'element'
    const card = element.id === 'show-sidebar' ? cards.sidebar
      : prompt ? cards[prompt]
      : resumable ? cards.resume
      : step.kind === 'canvas' && step.connection !== 'codex' ? cards.provider
      : cards[step.kind]
    const guide = driver({
      animate: false,
      focus,
      overlayColor: 'var(--midnight)',
      overlayOpacity: .4,
      stagePadding: 4,
      stageRadius: 8,
      allowKeyboardControl: false,
      disableActiveInteraction: reviewing,
      allowPageInteraction: !reviewing && (step.kind === 'canvas' || step.kind === 'result'),
      allowedElements: reviewing ? undefined : instructions
        ? '.canvas-page > header, .node-inspector .retry, .node-inspector button:has(+ .model-settings), .workbench > .alert'
        : step.kind === 'settings' ? undefined : '.workbench > .alert',
      onDestroyed: (_, __, { reason }) => {
        element.removeAttribute('aria-describedby')
        if (reason !== 'api') finish()
      },
    })
    guide.highlight({
      element,
      popover: {
        ...card,
        popoverClass: instructions ? 'setup-tour setup-tour-instructions' : 'setup-tour',
        side: adding || element.closest('.sidebar') ? 'right' : 'bottom',
        align: adding || step.kind === 'canvas' ? 'end' : 'center',
        showButtons,
        onPrevClick: () => visit(index - 1),
        onNextClick: () => visit(index + 1),
        closeBtnLabel: 'Skip',
        onPopoverRender: ({ wrapper, title, description, closeButton, footer }) => {
          wrapper.setAttribute('role', 'group')
          element.setAttribute('aria-describedby', title.id + ' ' + description.id)
          // Moving focus reads the target's description. Keep Driver's live
          // announcement only when focus stays put, such as while editing.
          if (focus === 'element' && document.activeElement !== element) {
            document.querySelector('.driver-live-region')?.setAttribute('aria-live', 'off')
          }
          closeButton.textContent = 'Skip'
          footer.prepend(closeButton)
          footer.style.display = 'flex'
        },
      },
    })

    const keydown = (event: KeyboardEvent) => {
      if ((event.key !== 'Escape' && event.key !== 'Tab') || event.isComposing || event.ctrlKey ||
        event.altKey || event.metaKey || document.querySelector(':popover-open, :modal') ||
        (event.target instanceof Element && event.target.hasAttribute('aria-activedescendant'))) return
      // On interactive steps Driver leaves Tab to the page. The compact
      // sidebar normally wraps focus before it can reach the tour's footer.
      if (event.key === 'Tab' && !reviewing && (step.kind === 'canvas' || step.kind === 'result')) {
        const skip = guide.getState().popover?.closeButton
        if (skip && event.target === element && !event.shiftKey) {
          event.preventDefault()
          skip.focus()
        } else if (event.target === skip && event.shiftKey) {
          event.preventDefault()
          element.focus()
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
      guide.destroy()
    }
  }, [step, index, review, visit, finish])

  if (step?.kind === 'result') return { guidedCanvasId, result: step, guideChat: highlight, onChatReady: finish }
  if (step?.kind === 'canvas') return {
    guidedCanvasId,
    canvas: step,
    guideRun: highlight,
    onRunCompleted: ({ canvasId, projectId, dispatchId }: RunState) => {
      if (canvasId === step.canvasId && projectId === step.projectId) setCandidate({ canvasId, dispatchId })
    },
  }
  if (step?.kind === 'project') return {
    guidedCanvasId,
    project: step,
    addCanvas: highlight,
    onCanvasCreated: (canvasId: string) => setCandidate({ canvasId }),
  }
  if (!step || (!empty && review === undefined)) return
  return {
    guidedCanvasId,
    settings: step.kind === 'settings' ? highlight : undefined,
    folder: step.kind === 'folder' ? highlight : undefined,
    onConnected: step.kind === 'settings' ? (connection: string) => advance({ kind: 'folder', connection }) : undefined,
    onProjectChosen: step.kind === 'folder'
      ? (projectId: string) => advance({ kind: 'project', connection: step.connection, projectId })
      : undefined,
  }
}
