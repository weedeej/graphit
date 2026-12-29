import { z } from 'zod'

export const invalidArguments = 'Use only the arguments shown in tools/list.'
export const id = z.string().regex(/\S/, 'Use a non-blank ID from graphit_list_targets.')
export const nodeFields = { title: z.string().optional(), instruction: z.string().optional() }

const coordinates = { x: z.number(), y: z.number() }
const port = z.strictObject({ id, outgoing: z.boolean() }, { error: invalidArguments })
const position = z.strictObject({ nodeId: id, ...coordinates }, { error: invalidArguments })
const edge = { canvasId: id, source: id, target: id }

// Agent turns fix the project. External clients supply projectId separately.
export const graphToolFields = {
  add: { canvasId: id, ...coordinates, ...nodeFields, port: port.optional() },
  move: { canvasId: id, positions: z.array(position).nonempty() },
  remove: { canvasId: id, nodeIds: z.array(id).nonempty() },
  connect: edge,
  disconnect: edge,
}
