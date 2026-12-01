import { readFileSync } from 'node:fs'
import { join } from 'node:path'

// An SVG from public/ as inline markup, colored by currentColor and sized by its box (the
// root <svg>'s width / height are dropped). Icons used to be CSS masks of these files, and
// masked icons flashed on phones whenever an ancestor faded in (opening the mobile menu).
const cache = new Map()

export const inlineIcon = (src) => {
  if (!src) return ''
  if (!cache.has(src)) {
    const svg = readFileSync(join(process.cwd(), 'public', src), 'utf8')
      .replace(/<svg\b[^>]*>/, (tag) => tag.replace(/\s(width|height)="[^"]*"/g, ''))
      .replace(/(fill|stroke)="(?!none)[^"]*"/g, '$1="currentColor"')
    cache.set(src, svg)
  }
  return cache.get(src)
}
