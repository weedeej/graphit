import { ExternalTargetError, externalTargets, targetUnavailable } from './external-targets'
import { sameRef, type ContextLinks } from './node-context'
import { pinsFor } from './project-pins'
import type { Library, Mention, Project } from './shared'

// The desktop offers only available inputs. Check explicit external selections
// against the same project before the turn is admitted or the model is changed.
export function checkChatSelections(data: Library, project: Project, mentions: Mention[], context: ContextLinks = {}) {
  const { references = [], detachedMentions = [], excludedPins = [] } = context
  if (context.excludedParents || context.includedAncestors || context.excludeEvidence) {
    throw new ExternalTargetError('Invalid chat context.')
  }
  if (mentions.some(ref => Object.keys(ref).some(key => !['id', 'nodeId', 'start', 'end'].includes(key)))) {
    throw new ExternalTargetError('Invalid chat mentions.')
  }
  const links = [...references, ...detachedMentions]
  if (new Set(links.map(ref => JSON.stringify([ref.id, ref.nodeId]))).size !== links.length ||
      detachedMentions.some(ref => !mentions.some(mention => sameRef(mention, ref)))) {
    throw new ExternalTargetError('Choose distinct references and detach only mentions in this message.')
  }
  if (excludedPins.length) {
    const available = new Set(pinsFor(project).map(pin => pin.id))
    if (new Set(excludedPins).size !== excludedPins.length || excludedPins.some(id => !available.has(id))) {
      throw new ExternalTargetError('Choose distinct pins available to this chat.')
    }
  }
  if (!mentions.length && !references.length) return
  const targets = externalTargets(data, id => id === project.id)
  for (const { id, nodeId } of [...mentions, ...references]) {
    const found = nodeId === undefined ? targets.canvases.some(doc => doc.canvasId === id)
      : targets.nodes.some(node => node.canvasId === id && node.nodeId === nodeId)
    if (!found) throw new ExternalTargetError(targetUnavailable)
  }
}
