// Generates the PWA icons under public/icons/ from public/favicon.png.
// Run once (see specs/PWA_TDD.md 4.1):
//   npm install --no-save sharp
//   node scripts/make-icons.mjs
import { mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import sharp from 'sharp'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const source = join(root, 'public', 'favicon.png')
const outDir = join(root, 'public', 'icons')

const TRANSPARENT = { r: 0, g: 0, b: 0, alpha: 0 }
const SURFACE = '#fafafa'

const icons = [
  { file: 'icon-192.png', canvas: 192, background: TRANSPARENT, logoWidth: 154 },
  { file: 'icon-512.png', canvas: 512, background: TRANSPARENT, logoWidth: 410 },
  { file: 'icon-maskable-512.png', canvas: 512, background: SURFACE, logoWidth: 320 },
  { file: 'apple-touch-icon.png', canvas: 180, background: SURFACE, logoWidth: 144 },
]

await mkdir(outDir, { recursive: true })

for (const { file, canvas, background, logoWidth } of icons) {
  // Width only: the height follows from the source's aspect ratio.
  const logo = await sharp(source).resize({ width: logoWidth }).png().toBuffer()
  const info = await sharp({
    create: { width: canvas, height: canvas, channels: 4, background },
  })
    .composite([{ input: logo, gravity: 'center' }])
    .png()
    .toFile(join(outDir, file))
  console.log(`${file}: ${info.width}x${info.height}, ${info.size} bytes`)
}
