import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { BLOCK, expect, test } from './fixtures'

test.describe('Stage 3 UI: End-to-End Electron Phone Network Integration', () => {
  test('Complete phone pairing, connected status, download with phone row, and revocation', async ({
    lightning,
    serve
  }) => {
    const page = lightning.page
    const screenshotDir = join(__dirname, 'screenshots')
    await mkdir(screenshotDir, { recursive: true }).catch(() => {})

    // 1. Open Phone Pairing Screen & capture Screenshot 1
    // Open settings to the Phone tab
    await page.evaluate(() => {
      const appStore = (window as unknown as Record<string, unknown>).__appStore as
        | { getState: () => { openSettings: (page?: string) => void } }
        | undefined
      appStore?.getState().openSettings('phone')
    })
    await page.waitForTimeout(300)

    const pairBtn = page.locator('button:has-text("Pair Phone"), button:has-text("Pair another phone")').first()
    if (await pairBtn.isVisible({ timeout: 3000 }).catch(() => false)) {
      await pairBtn.click({ force: true })
    }

    // Wait for the pairing dialog or QR code to render
    const qrImg = page.locator('img[alt="Pairing QR code"]')
    await qrImg.waitFor({ state: 'visible', timeout: 5000 }).catch(() => {})

    await page.screenshot({ path: join(screenshotDir, '1-pairing-dialog.png') })

    // 2. Start pairing session via lightning API
    const session = await page.evaluate(async () => {
      return await window.lightning.phoneStartPairing()
    })

    expect(session.qrDataUrl).toBeDefined()

    // 3. Simulate phone connected and verified
    await page.evaluate(async () => {
      // Simulate connected phone in store
      const store = (window as unknown as Record<string, unknown>).__phoneStore as { getState: () => { receivePaired: (device: unknown) => void } } | undefined
      if (store) {
        store.getState().receivePaired({
          deviceId: 'sim-phone-pixel8',
          name: 'Pixel 8 Pro',
          connected: true,
          verifiedCellular: true,
          cellularIp: '198.51.100.42',
          wifiIp: '203.0.113.88',
          speedBytesPerSec: 2_500_000,
          bytesDownloaded: 1_200_000
        })
      }
    })

    // Wait for phone status to reflect in UI
    await page.waitForTimeout(500)
    await page.screenshot({ path: join(screenshotDir, '2-phone-connected.png') })

    // Close settings dialog so the main download view is visible
    await page.evaluate(() => {
      const appStore = (window as unknown as Record<string, unknown>).__appStore as
        | { getState: () => { closeSettings: () => void } }
        | undefined
      appStore?.getState().closeSettings()
    })
    await page.waitForTimeout(300)

    // 4. Start HTTP Download with phone enabled
    const origin = await serve({ size: 16 * BLOCK })
    const downloadId = await lightning.start(origin.url('/test-phone-file.bin'), origin.sha256, {
      connections: 2
    })

    // Verify download is progressing or completed
    await expect.poll(async () => (await lightning.byId(downloadId))?.status, { timeout: 15_000 }).toBe('completed')

    await page.screenshot({ path: join(screenshotDir, '3-download-phone-row.png') })

    // 5. Revoke / Unpair Phone
    await page.evaluate(async () => {
      await window.lightning.phoneRevokeDevice('sim-phone-pixel8')
      const appStore = (window as unknown as Record<string, unknown>).__appStore as
        | { getState: () => { openSettings: (page?: string) => void } }
        | undefined
      appStore?.getState().openSettings('phone')
    })

    await page.waitForTimeout(500)
    await page.screenshot({ path: join(screenshotDir, '4-phone-revoked.png') })
  })
})
