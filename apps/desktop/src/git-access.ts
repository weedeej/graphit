import { realpath } from 'node:fs/promises'
import { isAbsolute, relative, sep } from 'node:path'
import { checkouts } from './git-changes'
import type { LibraryStore, ProjectAccess } from './library'

export type GitAccess = { projectId: string; includeProject: ProjectAccess; allProjects: () => boolean }

function contains(folder: string, path: string) {
  const tail = relative(folder, path)
  return !isAbsolute(tail) && tail !== '..' && !tail.startsWith('..' + sep)
}

// The target still determines which repositories can be selected. A grant
// for a second project only permits a checkout the target actually reported.
export function gitAccess(store: LibraryStore, { projectId, includeProject, allProjects }: GitAccess) {
  const owners = new Map<string, string>()
  let needsAll = false
  async function includeCheckout(root: string) {
    if (allProjects()) {
      needsAll = true
      return true
    }
    // A deleted file's parent may no longer resolve. Never trust an alias
    // left in the discovered root to establish project membership.
    const location = await realpath(root).catch(() => undefined)
    if (!location || relative(root, location)) return false
    const projects = store.data.projects.filter(project => project.folder)
    // A nested project has its own grant even inside a larger workspace.
    const parent = projects.filter(p => contains(p.folder, root)).sort((a, b) => b.folder.length - a.folder.length)[0]
    for (const project of projects) {
      if (project !== parent && !contains(root, project.folder)) continue
      if (!includeProject(project.id)) continue
      let folder: string
      try { folder = store.projectFolder(project.id) } catch { continue }
      // A project can start in a subdirectory of a checkout. Require its
      // nearest checkout, never an arbitrary ancestor repository.
      if (project !== parent && !(await checkouts(folder, [])).has(root)) continue
      owners.set(project.id, folder)
      return true
    }
    return false
  }
  function current() {
    if (!includeProject(projectId) || (needsAll && !allProjects())) return false
    for (const [id, folder] of owners) {
      if (!includeProject(id) || store.projectFolder(id) !== folder) return false
    }
    return true
  }
  return { includeCheckout, current }
}
