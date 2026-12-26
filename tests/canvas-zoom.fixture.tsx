import { flushSync } from 'react-dom'
import { createRoot } from 'react-dom/client'
import { ReactFlowProvider, useStore, ViewportPortal } from '@xyflow/react'
import '@xyflow/react/dist/style.css'
import '../src/editor.css'
import '../src/shell.css'
import { Canvas } from '../src/canvas'
import { CanvasMiniMap } from '../src/canvas-minimap'
import { selectCardDetail } from '../src/card-detail'
import { columnSpacing, height, rowSpacing, width } from '../src/layout'
import { NodeResultPreview } from '../src/node-result-preview'
import type { Activity, Graph, Progress } from '../src/shared'

const graph: Graph = {
  title: 'Release notes',
  nodes: [
    { id: 'draft', title: 'Draft', instruction: 'Write release notes.', x: 0, y: rowSpacing / 2 },
    { id: 'review', title: 'Review', instruction: 'Check references.', x: columnSpacing, y: 0 },
  ],
  edges: [{ source: 'draft', target: 'review' }],
}
const events = new Map<string, Progress>([
  ['draft', { nodeId: 'draft', status: 'completed', output: 'Saved **release.md**' }],
  ['review', { nodeId: 'review', status: 'running' }],
])
let activity: Activity[] = Array.from({ length: 12 }, (_, i) => ({
  nodeId: 'review', kind: 'commentary', id: String(i), text: 'Checking reference ' + (i + 1),
}))

// Share the real viewport until Canvas mounts the preview and minimap itself.
function Preview() {
  const detail = useStore(selectCardDetail)
  return (
    <ViewportPortal>
      <div style={{ position: 'absolute', top: rowSpacing / 2 + height, width }}>
        <article className="task" data-detail={detail} style={{ display: 'contents' }}>
          <NodeResultPreview projectId="notes" event={events.get('draft')} />
        </article>
      </div>
    </ViewportPortal>
  )
}

const root = createRoot(document.querySelector('#root')!)
function render() {
  root.render(
    <ReactFlowProvider>
      <main className="workbench">
        <Canvas projectId="notes" graph={graph} events={events} liveActivity={new Map([['review', activity]])}
          waiting={() => false} unread={new Set()} dismissAddition={() => {}} locked={false}
          selection={null} select={() => {}} edit={() => {}} remove={() => {}} warn={() => {}} />
        <CanvasMiniMap onAdjust={() => {}} />
        <Preview />
      </main>
    </ReactFlowProvider>,
  )
}

Object.assign(window, {
  appendActivity(text: string) {
    activity = [...activity, { nodeId: 'review', kind: 'commentary', id: String(activity.length), text }]
    flushSync(render)
  },
})
render()
