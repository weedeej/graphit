import { type runPath, upstreamOf } from './plan'
import type { Edge } from './shared'

type TracePath = Pick<ReturnType<typeof runPath>, 'order' | 'parents'>

export function dependencyTrace({ order, parents }: TracePath, selectedId: string | undefined) {
  if (!selectedId) return
  const ancestors = upstreamOf(order, parents)
  const upstream = ancestors.get(selectedId)
  if (!upstream) return

  const downstream = (id: string) => ancestors.get(id)?.has(selectedId)
  return {
    nodeClass(id: string) {
      if (id === selectedId) return
      if (upstream.has(id)) return 'trace-upstream'
      return downstream(id) ? 'trace-downstream' : 'trace-unrelated'
    },
    edgeClass({ source, target }: Edge) {
      // Blocked targets remain in parents, but only live tasks have an ancestry entry.
      if (!ancestors.has(target) || !parents.get(target)?.has(source)) return 'trace-unrelated'
      if (target === selectedId || upstream.has(target)) return 'trace-upstream'
      if (source === selectedId || downstream(source)) return 'trace-downstream'
      return 'trace-unrelated'
    },
  }
}
