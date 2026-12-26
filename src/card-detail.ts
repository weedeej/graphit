import type { Transform } from '@xyflow/react'

// Compare the projected title and description sizes with the compact type
// used for card labels and tool entries in editor.css and shell.css.
const titleSize = 16
const enlargedTitleSize = 28
const descriptionSize = 14
const compactSize = 12

export function selectCardDetail({ transform }: { transform: Transform }) {
  const zoom = transform[2]
  if (enlargedTitleSize * zoom < compactSize) return 'overview'
  if (titleSize * zoom < compactSize) return 'title'
  if (descriptionSize * zoom < compactSize) return 'description'
  return 'full'
}
