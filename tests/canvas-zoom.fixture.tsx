import { flushSync } from 'react-dom'
import { createRoot } from 'react-dom/client'
import { ReactFlowProvider } from '@xyflow/react'
import '@xyflow/react/dist/style.css'
import '../src/editor.css'
import '../src/shell.css'
import { Canvas } from '../src/canvas'
import { columnSpacing, rowSpacing } from '../src/layout'
import type { Activity, Graph, Progress } from '../src/shared'

const graph: Graph = {
  title: 'Release notes',
  nodes: [
    {
      id: 'draft', title: 'Draft', x: 0, y: rowSpacing / 2,
      instruction: 'Write release notes.\nList the fixes.\nLink the issues.\nConfirm owners.',
    },
    { id: 'review', title: 'Review', instruction: 'Check references.', x: columnSpacing, y: 0 },
  ],
  edges: [{ source: 'draft', target: 'review' }],
}
const events = new Map<string, Progress>([
  ['draft', { nodeId: 'draft', status: 'completed', output: 'Summarized changes.\nLinked references.\nSaved **release.md**' }],
  ['review', { nodeId: 'review', status: 'running' }],
])
let activity: Activity[] = Array.from({ length: 12 }, (_, i) => ({
  nodeId: 'review', kind: 'commentary', id: String(i), text: 'Checking reference ' + (i + 1),
}))

const root = createRoot(document.querySelector('#root')!)
function render() {
  root.render(
    <ReactFlowProvider>
      <main className="workbench">
        <Canvas projectId="notes" graph={graph} events={events} liveActivity={new Map([['review', activity]])}
          groups={[]} onGroupsChange={() => {}}
          waiting={() => false} unread={new Set()} dismissAddition={() => {}} locked={false}
          selection={null} select={() => {}} edit={() => {}} remove={() => {}} warn={() => {}} />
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
