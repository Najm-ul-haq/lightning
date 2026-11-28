import { readFile, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { connect, type AddressInfo } from 'node:net'
import { join } from 'node:path'
import type { NetworkPreferences, ProxyConfig } from '../src/shared/types'
import type { Locator } from '@playwright/test'
import { BLOCK, expect, test, type LightningApp } from './fixtures'

// A network's proxy password (main/settings.ts) is sealed with the keychain in app-settings.json,
// as the news server's is, and never sent to the window. Without a keychain (a Linux runner with
// no keyring) a password typed is kept only until Lightning quits.

const USERNAME = 'reader'
const SECRET = 'proxy-secret-4f1c'

/** An HTTP proxy that tunnels only for USERNAME:SECRET, answering 407 to anything else. */
async function authProxy(): Promise<{
  port: number
  accepted: () => number
  refused: () => number
  close: () => Promise<void>
}> {
  let accepted = 0
  let refused = 0
  const expected = `Basic ${Buffer.from(`${USERNAME}:${SECRET}`).toString('base64')}`
  const proxy = createServer()
  proxy.on('connect', (request, client, head) => {
    if (request.headers['proxy-authorization'] !== expected) {
      refused++
      client.end('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n')
      return
    }
    accepted++
    const [host, port] = request.url!.split(':')
    const target = connect(Number(port), host, () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head.length > 0) target.write(head)
      target.pipe(client)
      client.pipe(target)
    })
    target.on('error', () => client.destroy())
    client.on('error', () => target.destroy())
  })
  await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve))
  return {
    port: (proxy.address() as AddressInfo).port,
    accepted: () => accepted,
    refused: () => refused,
    close: () =>
      new Promise<void>((resolve) => {
        proxy.closeAllConnections()
        proxy.close(() => resolve())
      })
  }
}

/** Whether this session can seal a password: the same check main makes. */
function canSeal(lightning: LightningApp): Promise<boolean> {
  return lightning.electronApp.evaluate(
    ({ safeStorage }) =>
      safeStorage.isEncryptionAvailable() &&
      !(process.platform === 'linux' && safeStorage.getSelectedStorageBackend() === 'basic_text')
  )
}

const settingsFile = (lightning: LightningApp): string => join(lightning.dirs.userData, 'app-settings.json')

/** The network preferences the window was given at launch. */
function windowPreferences(lightning: LightningApp): Promise<NetworkPreferences> {
  return lightning.page.evaluate(() => window.lightning.initialState.networkPreferences)
}

const proxyAt = (port: number): ProxyConfig => ({
  enabled: true,
  type: 'http',
  host: '127.0.0.1',
  port,
  username: USERNAME
})

test.describe('proxy passwords', () => {
  test('are saved sealed, sign in through the proxy, and are kept on relaunch', async ({
    lightning,
    serve
  }) => {
    const origin = await serve({ size: 8 * BLOCK })
    const proxy = await authProxy()
    try {
      const sealing = await canSeal(lightning)
      await lightning.api.updateSettings({
        networkPreferences: { a: { proxy: { ...proxyAt(proxy.port), password: SECRET } } }
      })
      expect(await readFile(settingsFile(lightning), 'utf-8')).not.toContain(SECRET)

      await lightning.start(origin.url(), origin.sha256)
      await lightning.waitForHttpStatus('completed', 30_000)
      expect(proxy.accepted()).toBeGreaterThan(0)
      expect(proxy.refused()).toBe(0)

      // As the window sends it when another field changes: no password, which keeps the saved one.
      await lightning.api.updateSettings({
        networkPreferences: { a: { customName: 'Office', proxy: proxyAt(proxy.port) } }
      })
      expect(await readFile(settingsFile(lightning), 'utf-8')).not.toContain(SECRET)

      await lightning.relaunch()
      const shown = (await windowPreferences(lightning)).a
      expect(shown.customName).toBe('Office')
      expect(shown.proxy?.password).toBeUndefined()
      if (!sealing) {
        // No keychain: it was kept only until Lightning quit.
        expect(shown.proxy?.hasPassword).toBeUndefined()
        return
      }
      expect(shown.proxy?.hasPassword).toBe(true)

      const acceptedBefore = proxy.accepted()
      await lightning.start(origin.url(), origin.sha256, { fileName: 'again.bin' })
      await lightning.waitForHttpStatus('completed', 30_000)
      expect(proxy.accepted()).toBeGreaterThan(acceptedBefore)
      expect(proxy.refused()).toBe(0)
    } finally {
      await proxy.close()
    }
  })

  test('saved in the clear by an older version, one is sealed at launch and still signs in', async ({
    lightning,
    serve
  }) => {
    const origin = await serve({ size: 8 * BLOCK })
    const proxy = await authProxy()
    try {
      await lightning.quit()
      await writeFile(
        settingsFile(lightning),
        JSON.stringify({
          networkPreferences: { a: { proxy: { ...proxyAt(proxy.port), password: SECRET } } }
        })
      )
      await lightning.launch()
      const saved = await readFile(settingsFile(lightning), 'utf-8')
      if (await canSeal(lightning)) {
        expect(saved).not.toContain(SECRET)
        expect(JSON.parse(saved).networkPreferences.a.proxy.sealedPassword).toEqual(
          expect.any(String)
        )
      } else {
        // Nothing to seal it with: kept as it was rather than lost.
        expect(JSON.parse(saved).networkPreferences.a.proxy.password).toBe(SECRET)
      }
      const shown = (await windowPreferences(lightning)).a.proxy
      expect(shown?.password).toBeUndefined()
      expect(shown?.hasPassword).toBe(true)

      await lightning.start(origin.url(), origin.sha256)
      await lightning.waitForHttpStatus('completed', 30_000)
      expect(proxy.accepted()).toBeGreaterThan(0)
      expect(proxy.refused()).toBe(0)
    } finally {
      await proxy.close()
    }
  })

  test('a saved password goes only to the proxy and username it was saved for', async ({
    lightning,
    serve
  }) => {
    const origin = await serve({ size: 8 * BLOCK })
    const first = await authProxy()
    const other = await authProxy()
    try {
      await lightning.api.updateSettings({
        networkPreferences: { a: { proxy: { ...proxyAt(first.port), password: SECRET } } }
      })
      // Pointed at another proxy with the password left empty, as the form sends it: dropped.
      await lightning.api.updateSettings({ networkPreferences: { a: { proxy: proxyAt(other.port) } } })
      const saved = JSON.parse(await readFile(settingsFile(lightning), 'utf-8'))
      expect(saved.networkPreferences.a.proxy).toMatchObject({ port: other.port })
      expect(saved.networkPreferences.a.proxy.password).toBeUndefined()
      expect(saved.networkPreferences.a.proxy.sealedPassword).toBeUndefined()

      // Turned away for want of a password, it keeps retrying: seen once is enough.
      const id = await lightning.start(origin.url(), origin.sha256)
      await expect.poll(() => other.refused(), { timeout: 15_000 }).toBeGreaterThan(0)
      await lightning.api.pauseDownload(id)
      expect(other.accepted()).toBe(0)
      expect(first.accepted()).toBe(0)

      // The same address written with or without IPv6 brackets is the same proxy.
      if (await canSeal(lightning)) {
        const at = (host: string): ProxyConfig => ({ ...proxyAt(first.port), host })
        await lightning.api.updateSettings({
          networkPreferences: { a: { proxy: { ...at('::1'), password: SECRET } } }
        })
        await lightning.api.updateSettings({ networkPreferences: { a: { proxy: at('[::1]') } } })
        const kept = JSON.parse(await readFile(settingsFile(lightning), 'utf-8'))
        expect(kept.networkPreferences.a.proxy.sealedPassword).toEqual(expect.any(String))
      }
    } finally {
      await first.close()
      await other.close()
    }
  })
})

test.describe('the network’s proxy form', () => {
  test.beforeEach(async ({ lightning }) => {
    test.skip(!(await canSeal(lightning)), 'needs a keychain to keep the password across a launch')
    await lightning.api.updateSettings({
      networkPreferences: { a: { proxy: { ...proxyAt(8080), password: SECRET } } }
    })
    await lightning.relaunch()
    expect(await savedProxy(lightning)).toMatchObject({ sealedPassword: expect.any(String) })
    await lightning.newDownload()
  })

  test('keeps the saved password when another field changes, and Clear removes it', async ({
    lightning
  }) => {
    const { sealedPassword } = await savedProxy(lightning)
    const form = await openProxyForm(lightning)
    const password = form.getByLabel(/^Password/)
    await expect(password).toHaveValue('')
    await expect(password).toHaveAttribute('placeholder', 'Saved')
    await form.getByLabel('Name').fill('Office')
    await form.getByRole('button', { name: 'Done' }).click()
    await expect(form).toBeHidden()
    await expect.poll(() => savedProxy(lightning)).toMatchObject({ sealedPassword })
    const preferences = JSON.parse(await readFile(settingsFile(lightning), 'utf-8')).networkPreferences
    expect(preferences.a.customName).toBe('Office')

    await openProxyForm(lightning)
    await form.getByRole('button', { name: 'Clear saved password' }).click()
    await expect(form.getByLabel(/^Password/)).not.toHaveAttribute('placeholder', 'Saved')
    await form.getByRole('button', { name: 'Done' }).click()
    await expect(form).toBeHidden()
    await expect.poll(() => savedProxy(lightning)).toEqual({ ...proxyAt(8080) })
  })

  test('drops the saved password when the host changes and none is typed', async ({ lightning }) => {
    const form = await openProxyForm(lightning)
    await form.getByLabel('Host / IP').fill('proxy.example.test')
    const password = form.getByLabel(/^Password/)
    await expect(password).not.toHaveAttribute('placeholder', 'Saved')
    await expect(
      form.getByText(/only goes to the proxy and username it was saved for/)
    ).toBeVisible()
    await form.getByRole('button', { name: 'Done' }).click()
    await expect(form).toBeHidden()
    await expect
      .poll(() => savedProxy(lightning))
      .toEqual({ ...proxyAt(8080), host: 'proxy.example.test' })
    expect(await readFile(settingsFile(lightning), 'utf-8')).not.toContain(SECRET)
  })
})

/** Network a's proxy as app-settings.json has it. */
async function savedProxy(lightning: LightningApp): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(settingsFile(lightning), 'utf-8')).networkPreferences.a.proxy
}

/** Opens network a's edit form from New download. */
async function openProxyForm(lightning: LightningApp): Promise<Locator> {
  await lightning.page
    .getByRole('button', { name: /^Configure proxy/ })
    .first()
    .click()
  const form = lightning.page.getByRole('dialog', { name: /^Edit / })
  await expect(form).toBeVisible()
  return form
}
