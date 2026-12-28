import { useCallback, useLayoutEffect, useState } from 'react'
import { driver } from 'driver.js'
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

const titles = {
  settings: 'Open Settings to connect Codex or a provider',
  folder: 'Choose a project folder',
  project: 'Add a canvas',
  canvas: 'Enter your own instructions in the Start Node and choose Run',
  result: 'Open Quick Chat',
}

export function useSetupTour({ projects, documents, activeId, tabs, update }: Workspace) {
  const empty = !projects.length && !documents.length
  const [step, setStep] = useState<Step | undefined>(() => empty ? { kind: 'settings' } : undefined)
  const [candidate, setCandidate] = useState<{ canvasId: string; dispatchId?: string }>()
  const finish = useCallback(() => setStep(undefined), [])

  // Check each reply against the committed document once. Navigation can overtake
  // Add canvas, and an edit can retire the result before run-ended arrives.
  useLayoutEffect(() => {
    if (!candidate) return
    setCandidate(undefined)
    if (step?.kind !== 'project' && step?.kind !== 'canvas') return
    const { canvasId, dispatchId } = candidate
    const canvas = documents.find(doc => doc.id === canvasId && doc.projectId === step.projectId)
    if (!canvas) return
    const nodeId = startNodeId(canvas.graph)
    if (!nodeId) return
    if (step.kind === 'project') {
      if (dispatchId || canvasId !== activeId || !tabs.includes(canvasId)) return
      setStep({ ...step, kind: 'canvas', canvasId })
    } else {
      const { run, progress } = canvas
      if (!dispatchId || canvasId !== step.canvasId || canvas.busy || run?.dispatchId !== dispatchId ||
        run.status !== 'completed' || startNodeId(run.graph) !== nodeId ||
        !run.nodes.some(node => node.nodeId === nodeId && node.status === 'completed') ||
        !progress.some(event => event.nodeId === nodeId && event.status === 'completed' && event.output?.trim())) return
      setStep({ ...step, kind: 'result', dispatchId, nodeId })
    }
    update(canvasId, doc => ({ ...doc, selection: nodeId, showActivity: false }))
  }, [candidate, step, activeId, tabs, documents, update])

  // Detaching the ref removes Driver's overlay and keyboard handlers while a
  // dialog or a live run needs input. Editing can change Resume back to Run.
  const highlight = useCallback((element: HTMLElement | null, resumable = false) => {
    if (!element || !step) return
    const instructions = element instanceof HTMLTextAreaElement
    const editing = step.kind === 'canvas' && document.activeElement?.matches('input, textarea, select')
    const guide = driver({
      animate: false,
      focus: editing ? 'none' : 'element',
      overlayColor: 'var(--midnight)',
      overlayOpacity: .4,
      stagePadding: 4,
      stageRadius: 8,
      allowKeyboardControl: false,
      allowPageInteraction: step.kind === 'canvas' || step.kind === 'result',
      allowedElements: instructions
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
        title: element.id === 'show-sidebar' ? 'Show sidebar'
          : resumable ? 'Review the Start Node instructions and choose Resume'
          : step.kind === 'canvas' && step.connection !== 'codex'
            ? 'Choose your provider and model in Model settings, enter your own instructions in the Start Node and choose Run'
            : titles[step.kind],
        popoverClass: 'setup-tour',
        side: instructions ? 'left' : element.closest('.sidebar') ? 'right' : 'bottom',
        align: 'center',
        showButtons: ['close'],
        closeBtnLabel: 'Dismiss tour',
        onPopoverRender: ({ wrapper, title }) => {
          wrapper.setAttribute('role', 'group')
          wrapper.removeAttribute('aria-describedby')
          element.setAttribute('aria-describedby', title.id)
        },
      },
    })

    // Driver listens on keyup, which can also be the release of Escape from Settings.
    function escape(event: KeyboardEvent) {
      if (event.key !== 'Escape' || event.isComposing || document.querySelector(':popover-open, :modal') ||
        (event.target instanceof Element && event.target.hasAttribute('aria-activedescendant'))) return
      event.preventDefault()
      finish()
    }
    window.addEventListener('keydown', escape, true)
    return () => {
      window.removeEventListener('keydown', escape, true)
      guide.destroy()
    }
  }, [step, finish])

  if (step?.kind === 'result') return { result: step, guideChat: highlight, onChatReady: finish }
  if (step?.kind === 'canvas') return {
    canvas: step,
    guideRun: highlight,
    onRunCompleted: ({ canvasId, projectId, dispatchId }: RunState) => {
      if (canvasId === step.canvasId && projectId === step.projectId) setCandidate({ canvasId, dispatchId })
    },
  }
  if (step?.kind === 'project') return {
    project: step,
    addCanvas: highlight,
    onCanvasCreated: (canvasId: string) => setCandidate({ canvasId }),
  }
  if (!empty || !step) return
  return {
    settings: step.kind === 'settings' ? highlight : undefined,
    folder: step.kind === 'folder' ? highlight : undefined,
    onConnected: step.kind === 'settings' ? (connection: string) => setStep({ kind: 'folder', connection }) : undefined,
    onProjectChosen: step.kind === 'folder'
      ? (projectId: string) => setStep({ kind: 'project', connection: step.connection, projectId })
      : undefined,
  }
}
