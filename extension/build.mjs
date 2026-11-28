import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'

const root = dirname(fileURLToPath(import.meta.url))
const brandText = await readFile(join(root, '../src/shared/brand.ts'), 'utf8')
const brandValue = (key) => brandText.match(new RegExp(`\\b${key}:\\s*'([^']*)'`))?.[1] ?? ''
const BRAND = { name: brandValue('name'), shortName: brandValue('shortName'), website: brandValue('website') }
const out = join(root, 'dist')
const scripts = join(out, 'scripts')

await rm(out, { recursive: true, force: true })

// One self-contained script each: Firefox's background script can't load modules.
for (const name of ['background', 'popup', 'options']) {
  await build({
    configFile: false,
    root,
    logLevel: 'warn',
    build: {
      outDir: scripts,
      emptyOutDir: false,
      minify: false,
      lib: {
        entry: join(root, 'src', `${name}.ts`),
        formats: ['iife'],
        name: 'lightning',
        fileName: () => `${name}.js`
      }
    }
  })
}

const base = JSON.parse(await readFile(join(root, 'manifest.json'), 'utf-8'))
base.name = `Download with ${BRAND.name}`
base.short_name = BRAND.shortName
base.description = `Send downloads from your browser to ${BRAND.name}.`
base.action.default_title = BRAND.name
if (BRAND.website) base.homepage_url = BRAND.website
else delete base.homepage_url
// One manifest per browser: given both background keys, Chrome reports the one it doesn't use as
// an error.
const manifests = {
  chrome: {
    ...base,
    // The first Chrome where every API this calls returns a promise (contextMenus.removeAll).
    minimum_chrome_version: '123',
    background: { service_worker: 'background.js' }
  },
  firefox: {
    ...base,
    background: { scripts: ['background.js'] },
    browser_specific_settings: {
      gecko: {
        id: 'lightning-extension@local.invalid',
        strict_min_version: '121.0',
        // Everything goes to the local app on 127.0.0.1; nothing leaves the device.
        data_collection_permissions: { required: ['none'] }
      }
    }
  }
}

for (const [browser, manifest] of Object.entries(manifests)) {
  const dir = join(out, browser)
  await mkdir(dir, { recursive: true })
  await cp(scripts, dir, { recursive: true })
  for (const file of await (await import('node:fs/promises')).readdir(dir)) {
    if (!file.endsWith('.js')) continue
    const path = join(dir, file)
    const text = (await readFile(path, 'utf-8')).replaceAll('Lightning', BRAND.name)
    await writeFile(path, text)
  }
  for (const file of ['popup.html', 'options.html', 'ui.css']) {
    const source = await readFile(join(root, 'src', file), 'utf-8')
    await writeFile(join(dir, file), source.replaceAll('Lightning', BRAND.name))
  }
  await cp(join(root, 'icons'), join(dir, 'icons'), { recursive: true })
  await cp(join(root, '../src/renderer/src/assets/fonts'), join(dir, 'fonts'), { recursive: true })
  await writeFile(join(dir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`)
}
await rm(scripts, { recursive: true })
console.log(`Built ${Object.keys(manifests).join(' and ')} into ${out}`)
