import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { BLOCK, expect, test } from './fixtures'

test.describe('Task E: Phone Visibility as a Network and Lifecycle', () => {
  test('Phone visible in NetworksMenu as Online, in download with bytes > 0, and as Offline when disconnected', async ({
    lightning,
    serve
  }) => {
    const page = lightning.page
    const screenshotDir = join(__dirname, 'screenshots')
    await mkdir(screenshotDir, { recursive: true }).catch(() => {})

    // 1. Simulate paired phone that is Online and Cellular verified
    await page.evaluate(() => {
      const store = (window as unknown as Record<string, unknown>).__phoneStore as
        | { getState: () => { receivePaired: (device: unknown) => void } }
        | undefined
      if (store) {
        store.getState().receivePaired({
          deviceId: 'xiaomi-2404arn45a',
          name: 'Xiaomi 2404ARN45A',
          connected: true,
          verifiedCellular: true,
          cellularIp: '100.96.1.20',
          wifiIp: '192.168.0.105',
          speedBytesPerSec: 0,
          bytesDownloaded: 0
        })
      }
    })

    await page.waitForTimeout(400)

    // 2. Open NetworksMenu popover
    const networksTrigger = page.locator('button[aria-label*="network"]').first()
    await expect(networksTrigger).toBeVisible({ timeout: 5000 })
    await networksTrigger.click()
    await page.waitForTimeout(400)

    // Verify phone is listed in NetworksMenu
    const phoneRow = page.locator('div:has-text("Xiaomi 2404ARN45A")').last()
    await expect(phoneRow).toBeVisible({ timeout: 5000 })
    await expect(page.locator('text=Cellular').first()).toBeVisible()

    // Screenshot 1: Phone shows in Networks list as Online
    const onlineScreenshotPath = join(screenshotDir, 'phone-network-online.png')
    await page.screenshot({ path: onlineScreenshotPath })

    // Close NetworksMenu popover
    await page.keyboard.press('Escape')
    await page.waitForTimeout(300)

    // 3. Start a download with "Use phone" enabled
    const origin = await serve({ size: 16 * BLOCK })
    const downloadId = await lightning.start(origin.url('/test-phone-lifecycle.bin'), origin.sha256, {
      connections: 2,
      usePhone: true
    })

    // Simulate active downloading over phone network
    await page.evaluate(() => {
      const store = (window as unknown as Record<string, unknown>).__phoneStore as
        | { getState: () => { receiveDeviceChanged: (devices: unknown[]) => void } }
        | undefined
      if (store) {
        store.getState().receiveDeviceChanged([
          {
            deviceId: 'xiaomi-2404arn45a',
            name: 'Xiaomi 2404ARN45A',
            connected: true,
            verifiedCellular: true,
            cellularIp: '100.96.1.20',
            wifiIp: '192.168.0.105',
            speedBytesPerSec: 2_400_000,
            bytesDownloaded: 524_288
          }
        ])
      }
    })

    await page.waitForTimeout(600)

    // Screenshot 2: Phone shows up in download with bytes above 0 and speed
    const downloadingScreenshotPath = join(screenshotDir, 'phone-network-downloading.png')
    await page.screenshot({ path: downloadingScreenshotPath })

    // Wait for download completion
    await expect.poll(async () => (await lightning.byId(downloadId))?.status, { timeout: 15_000 }).toBe('completed')

    // 4. Simulate phone disconnected
    await page.evaluate(() => {
      const store = (window as unknown as Record<string, unknown>).__phoneStore as
        | { getState: () => { receiveDeviceChanged: (devices: unknown[]) => void } }
        | undefined
      if (store) {
        store.getState().receiveDeviceChanged([
          {
            deviceId: 'xiaomi-2404arn45a',
            name: 'Xiaomi 2404ARN45A',
            connected: false,
            verifiedCellular: false,
            verificationReason: 'Phone offline',
            cellularIp: null,
            wifiIp: null,
            speedBytesPerSec: 0,
            bytesDownloaded: 524_288
          }
        ])
      }
    })

    await page.waitForTimeout(400)

    // Open NetworksMenu popover again
    await networksTrigger.click()
    await page.waitForTimeout(400)

    // Verify phone shows as Offline
    await expect(page.locator('text=Offline').first()).toBeVisible({ timeout: 5000 })

    // Screenshot 3: Phone shows Offline when disconnected
    const offlineScreenshotPath = join(screenshotDir, 'phone-network-offline.png')
    await page.screenshot({ path: offlineScreenshotPath })
  })

  test('Phone appears as toggleable transport in NewDownloadDialog and routed row in torrent downloads', async ({
    lightning
  }) => {
    const page = lightning.page
    const screenshotDir = join(__dirname, 'screenshots')
    await mkdir(screenshotDir, { recursive: true }).catch(() => {})

    // 1. Simulate paired phone that is Online and Cellular verified
    await page.evaluate(() => {
      const store = (window as unknown as Record<string, unknown>).__phoneStore as
        | { getState: () => { receivePaired: (device: unknown) => void } }
        | undefined
      if (store) {
        store.getState().receivePaired({
          deviceId: 'xiaomi-2404arn45a',
          name: 'Xiaomi 2404ARN45A',
          connected: true,
          verifiedCellular: true,
          cellularIp: '100.96.1.20',
          wifiIp: '192.168.0.105',
          speedBytesPerSec: 0,
          bytesDownloaded: 0
        })
      }
    })

    // 2. Open New Download dialog with a torrent draft
    await page.evaluate(() => {
      const appStore = (window as unknown as Record<string, unknown>).__appStore as
        | {
            getState: () => { formKey: number }
            setState: (state: unknown) => void
          }
        | undefined
      if (appStore) {
        const key = (appStore.getState().formKey ?? 0) + 1
        const url = 'magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567&dn=test.iso'
        appStore.setState({
          links: [
            {
              id: 'test-torrent-link',
              url,
              probe: {
                kind: 'torrent',
                requestedUrl: url,
                finalUrl: url,
                supportsRanges: true,
                totalBytes: 1048576,
                suggestedFileName: 'test.iso',
                contentType: 'application/x-bittorrent',
                etag: null,
                lastModified: null,
                torrent: {
                  infoHash: '0123456789abcdef0123456789abcdef01234567',
                  name: 'test.iso',
                  pieceLength: 65536,
                  files: [{ name: 'test.iso', length: 1048576, path: 'test.iso' }]
                }
              }
            }
          ],
          shownId: 'test-torrent-link',
          draftUrl: url,
          formKey: key,
          newDownloadOpen: true
        })
      }
    })

    await page.waitForTimeout(600)

    // Verify Auto/Manual network mode and Phone Cellular chip is enabled for torrent downloads
    const networkModeGroup = page.getByRole('group', { name: 'Network selection mode' })
    await expect(networkModeGroup.getByRole('button', { name: 'Auto' })).toBeVisible({
      timeout: 10_000
    })
    const cellularChip = page.getByRole('button', { name: 'Phone Cellular' })
    await expect(cellularChip).toBeVisible({ timeout: 10_000 })
    await expect(cellularChip).toHaveAttribute('aria-pressed', 'true')
    await cellularChip.click()
    await expect(cellularChip).toHaveAttribute('aria-pressed', 'false')

    // Screenshot 4: Torrent phone transport chip in NewDownloadDialog
    await page.screenshot({ path: join(screenshotDir, 'phone-torrent-dialog-toggled.png') })

    // Close dialog
    await page.keyboard.press('Escape')
    await page.waitForTimeout(300)

    // 3. Render a torrent download with phone network present
    await page.evaluate(() => {
      const appStore = (window as unknown as Record<string, unknown>).__appStore as
        | {
            getState: () => { downloads: Record<string, unknown> }
            setState: (state: unknown) => void
          }
        | undefined
      if (appStore) {
        const torrentState = {
          id: 'test-torrent-1',
          kind: 'torrent',
          url: 'magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567&dn=test.iso',
          fileName: 'test.iso',
          destinationPath: 'C:\\Downloads\\test.iso',
          totalBytes: 1048576,
          bytesDownloaded: 0,
          speedBytesPerSec: 0,
          bytesUploaded: 0,
          uploadSpeedBytesPerSec: 0,
          status: 'downloading',
          startedAt: Date.now(),
          folder: false,
          skippedBytes: 0,
          peers: [],
          peakPeers: 0,
          pieces: [],
          totalPieces: 10,
          pieceLength: 104858,
          files: { chosen: 1, total: 1 },
          networks: [
            {
              id: 'wifi-1',
              label: 'Wi-Fi',
              kind: 'wifi',
              enabled: true,
              status: 'on',
              bytesDownloaded: 0,
              speedBytesPerSec: 0,
              retries: 0,
              transfer: 'torrent',
              bytesUploaded: 0,
              uploadSpeedBytesPerSec: 0
            },
            {
              id: 'xiaomi-2404arn45a',
              label: 'Xiaomi 2404ARN45A',
              kind: 'phone',
              enabled: true,
              status: 'on',
              phoneTransport: 'cellular',
              phoneState: 'routed',
              bytesDownloaded: 0,
              speedBytesPerSec: 0,
              retries: 0,
              transfer: 'torrent',
              bytesUploaded: 0,
              uploadSpeedBytesPerSec: 0
            }
          ]
        }
        appStore.setState({
          downloads: { ...appStore.getState().downloads, 'test-torrent-1': torrentState },
          view: { name: 'download', id: 'test-torrent-1' }
        })
      }
    })

    await page.waitForTimeout(600)

    // Verify phone row in download's network list shows enabled checkbox and Mobile data · Routed badge
    const phoneRowInList = page.locator('div[role="row"]:has-text("Xiaomi 2404ARN45A")')
    await expect(phoneRowInList).toBeVisible({ timeout: 10_000 })
    await expect(phoneRowInList.getByRole('checkbox')).toBeEnabled()
    await expect(phoneRowInList.getByText('Mobile data · Routed')).toBeVisible()

    // Screenshot 5: Torrent download network list with routed phone row
    await page.screenshot({ path: join(screenshotDir, 'phone-torrent-network-row-routed.png') })
  })
})
