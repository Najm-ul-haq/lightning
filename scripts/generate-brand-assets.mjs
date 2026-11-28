import sharp from 'sharp'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readFile as readUtf8, writeFile as writeUtf8 } from 'node:fs/promises'

const root = fileURLToPath(new URL('../', import.meta.url))
const brandText = await readUtf8(join(root, 'src/shared/brand.ts'), 'utf8')
const brandValue = (key) => brandText.match(new RegExp(`\\b${key}:\\s*'([^']*)'`))?.[1] ?? ''
const BRAND = {
  name: brandValue('name'),
  shortName: brandValue('shortName'),
  appId: brandValue('appId'),
  androidApplicationId: brandValue('androidApplicationId'),
  website: brandValue('website'),
  supportUrl: brandValue('supportUrl'),
  updateFeedUrl: brandValue('updateFeedUrl')
}
const logoSourcePath = join(root, 'build/brand/logo-source.jpg')
const svgSource = join(root, 'build/brand/lightning-bolt.svg')
const svg = await readFile(svgSource)
const svgText = svg.toString('utf8')
const iconSvg = Buffer.from(svgText.replace('<path ', '<rect width="128" height="128" rx="28" fill="#6c5ac4"/><path '))

let masterLogo
try {
  const raw = await readFile(logoSourcePath)
  const cropSize = 616
  const mask = Buffer.from(
    `<svg width="${cropSize}" height="${cropSize}"><rect width="${cropSize}" height="${cropSize}" rx="136" fill="#fff"/></svg>`
  )
  masterLogo = await sharp(raw)
    .extract({ left: 204, top: 162, width: cropSize, height: cropSize })
    .composite([{ input: mask, blend: 'dest-in' }])
    .resize(1024, 1024)
    .png()
    .toBuffer()
} catch {
  masterLogo = await sharp(iconSvg).resize(1024, 1024).png().toBuffer()
}

const sizes = [16, 32, 48, 64, 128, 256, 512, 1024]
const data = new Map()
for (const size of sizes) data.set(size, await sharp(masterLogo).resize(size, size).png().toBuffer())
const save = async (path, buffer) => {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, buffer)
}
await save(join(root, 'build/brand/logo.png'), masterLogo)
await save(join(root, 'phone/src/assets/logo.png'), data.get(256))
await save(join(root, 'build/icon.png'), data.get(512))
await save(join(root, 'resources/icon-dark.png'), data.get(512))
for (const size of [16, 32, 48, 128]) {
  await save(join(root, `extension/icons/icon-${size}.png`), data.get(size))
  const faded = await sharp(data.get(size)).modulate({ brightness: 0.55 }).png().toBuffer()
  await save(join(root, `extension/icons/icon-off-${size}.png`), faded)
  for (const browser of ['chrome', 'firefox']) {
    await save(join(root, `extension/dist/${browser}/icons/icon-${size}.png`), data.get(size))
    await save(join(root, `extension/dist/${browser}/icons/icon-off-${size}.png`), faded)
  }
}
await save(join(root, 'docs/favicon.png'), data.get(128))
await save(join(root, 'docs/og.png'), data.get(512))
await writeFile(join(root, 'docs/favicon.svg'), iconSvg)
for (const size of sizes) await save(join(root, `build/icons/${size}x${size}.png`), data.get(size))

// ICO directory with embedded PNG images.
const icoSizes = [16, 32, 48, 256]
const icoEntries = icoSizes.map((size) => data.get(size))
let offset = 6 + icoSizes.length * 16
const icoHeader = Buffer.alloc(6 + icoSizes.length * 16)
icoHeader.writeUInt16LE(0, 0); icoHeader.writeUInt16LE(1, 2); icoHeader.writeUInt16LE(icoSizes.length, 4)
icoSizes.forEach((size, i) => {
  const at = 6 + i * 16
  icoHeader[at] = size === 256 ? 0 : size; icoHeader[at + 1] = size === 256 ? 0 : size
  icoHeader[at + 2] = 0; icoHeader[at + 3] = 0; icoHeader.writeUInt16LE(1, at + 4)
  icoHeader.writeUInt16LE(32, at + 6); icoHeader.writeUInt32LE(icoEntries[i].length, at + 8)
  icoHeader.writeUInt32LE(offset, at + 12); offset += icoEntries[i].length
})
await save(join(root, 'build/icon.ico'), Buffer.concat([icoHeader, ...icoEntries]))

// ICNS PNG chunks, including the legacy 16/32/64 slots and modern 128–1024 slots.
const icnsSlots = [[16,'icp4'],[32,'icp5'],[64,'icp6'],[128,'ic07'],[256,'ic08'],[512,'ic09'],[1024,'ic10']]
const chunks = icnsSlots.map(([size, type]) => {
  const image = data.get(size); const head = Buffer.alloc(8); head.write(type, 0, 4, 'ascii'); head.writeUInt32BE(image.length + 8, 4)
  return Buffer.concat([head, image])
})
const icnsHeader = Buffer.alloc(8); icnsHeader.write('icns', 0, 4, 'ascii')
icnsHeader.writeUInt32BE(8 + chunks.reduce((sum, item) => sum + item.length, 0), 4)
await save(join(root, 'build/icon.icns'), Buffer.concat([icnsHeader, ...chunks]))

const android = join(root, 'phone/android/app/src/main/res')
// Adaptive icon foreground: place the logo inside the 72dp safe zone (372px inside 512x512)
const fgLogo = await sharp(masterLogo).resize(372, 372).png().toBuffer()
const fgCanvas = await sharp({
  create: { width: 512, height: 512, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } }
})
  .composite([{ input: fgLogo, gravity: 'center' }])
  .png()
  .toBuffer()
await save(join(android, 'drawable-nodpi/ic_launcher_foreground.png'), fgCanvas)
const mono = await sharp(svg).resize(512, 512).tint('#000000').png().toBuffer()
await save(join(android, 'drawable-nodpi/ic_launcher_monochrome.png'), mono)
await writeFile(join(android, 'values/lightning_icon.xml'), '<resources><color name="lightning_icon_background">#2e1766</color></resources>\n')
const adaptive = `<?xml version="1.0" encoding="utf-8"?>\n<adaptive-icon xmlns:android="http://schemas.android.com/apk/res/android">\n    <background android:drawable="@color/lightning_icon_background" />\n    <foreground android:drawable="@drawable/ic_launcher_foreground" />\n    <monochrome android:drawable="@drawable/ic_launcher_monochrome" />\n</adaptive-icon>\n`
for (const name of ['ic_launcher.xml','ic_launcher_round.xml']) await writeFile(join(android, `mipmap-anydpi-v26/${name}`), adaptive)

const builder = join(root, 'electron-builder.yml')
let builderText = await readUtf8(builder, 'utf8')
builderText = builderText.replace(/^appId: .*$/m, `appId: ${BRAND.appId}`)
builderText = builderText.replace(/^productName: .*$/m, `productName: ${BRAND.name}`)
await writeUtf8(builder, builderText)
const gradle = join(root, 'phone/android/app/build.gradle')
let gradleText = await readUtf8(gradle, 'utf8')
gradleText = gradleText.replace(/namespace "[^"]+"/, `namespace "${BRAND.androidApplicationId}"`)
gradleText = gradleText.replace(/applicationId "[^"]+"/, `applicationId "${BRAND.androidApplicationId}"`)
await writeUtf8(gradle, gradleText)
const androidStrings = join(android, 'values/strings.xml')
await writeUtf8(androidStrings, `<?xml version="1.0" encoding="utf-8"?>\n<resources><string name="app_name">${BRAND.name}</string></resources>\n`)
console.log('Generated desktop, tray, website, browser extension, and Android icon assets from build/brand/lightning-bolt.svg')

