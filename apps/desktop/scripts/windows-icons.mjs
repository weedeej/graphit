import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Resvg } from '@resvg/resvg-js'
import { Data } from 'resedit'

export async function windowsIcons(dist) {
  const svg = await readFile(join(dist, 'icon.svg'))
  return [16, 32, 48, 64, 128, 256].map((size) => {
    const image = new Resvg(svg, {
      font: { sansSerifFamily: 'Segoe UI' },
      fitTo: { mode: 'width', value: size },
    })
    return Data.RawIconItem.from(image.render().asPng(), size, size, 32)
  })
}
