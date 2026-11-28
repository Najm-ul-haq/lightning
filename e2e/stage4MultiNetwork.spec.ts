import { BLOCK, expect, test } from './fixtures'

test.describe('Stage 4: Multi-Network UI, Controls & Diagnostics', () => {
  test('NetworksMenu and PhoneNetworkPage display independent phone transports and same-WAN warning', async ({
    lightning
  }) => {
    const page = lightning.page

    await page.evaluate(() => {
      const store = (window as unknown as Record<string, unknown>).__phoneStore as
        | { getState: () => { receivePaired: (device: unknown) => void } }
        | undefined
      store?.getState().receivePaired({
        deviceId: 'pixel-8-stage4',
        name: 'Pixel 8',
        connected: true,
        verifiedCellular: true,
        cellularIp: '198.51.100.10',
        wifiIp: '203.0.113.5',
        transports: [
          {
            transport: 'cellular',
            networkId: 'pixel-8-stage4',
            available: true,
            verified: true,
            publicIp: '198.51.100.10',
            sameWan: false
          },
          {
            transport: 'wifi',
            networkId: 'pixel-8-stage4:wifi',
            available: true,
            verified: false,
            reason: 'Phone Wi-Fi shares the same WAN/public IP as desktop',
            publicIp: '203.0.113.5',
            sameWan: true
          },
          {
            transport: 'ethernet',
            networkId: 'pixel-8-stage4:ethernet',
            available: true,
            verified: true,
            publicIp: '192.0.2.44',
            sameWan: false
          }
        ],
        speedBytesPerSec: 0,
        bytesDownloaded: 0
      })
    })

    // 1. Open NetworksMenu and verify all 3 independent phone transport rows
    const networksTrigger = page.locator('button[aria-label*="network"]').first()
    await expect(networksTrigger).toBeVisible({ timeout: 5000 })
    await networksTrigger.click()

    await expect(page.getByText('Phone Cellular').first()).toBeVisible()
    await expect(page.getByText('Phone Wi-Fi').first()).toBeVisible()
    await expect(page.getByText('Phone Ethernet').first()).toBeVisible()
    await expect(page.getByText('Same WAN').first()).toBeVisible()
    await expect(page.getByText('Shares PC Wi-Fi WAN — rejected').first()).toBeVisible()

    // 2. Open Phone Network settings via LimitsDialog
    await page.getByRole('button', { name: 'Pixel 8 Phone Cellular limits' }).click()
    await expect(page.getByText('Multi-Transport')).toBeVisible({ timeout: 5000 })
    await expect(page.getByText('Same WAN · Rejected')).toBeVisible()
    await expect(
      page.getByText(
        'Phone Wi-Fi shares the same WAN/public IP as your PC Wi-Fi, so it cannot add independent bandwidth.'
      )
    ).toBeVisible()

    // 3. Verify LimitsDialog sidebar lists each phone transport individually
    await expect(page.getByRole('button', { name: /Pixel 8 · Phone Cellular/ })).toBeVisible()
    await expect(page.getByRole('button', { name: /Pixel 8 · Phone Wi-Fi/ })).toBeVisible()
    await expect(page.getByRole('button', { name: /Pixel 8 · Phone Ethernet/ })).toBeVisible()

    // 4. Simulate disconnect -> Offline, then reconnect with separate WAN Wi-Fi -> Validated
    await page.evaluate(() => {
      const store = (window as unknown as Record<string, unknown>).__phoneStore as
        | { getState: () => { receiveDeviceChanged: (devices: unknown[]) => void } }
        | undefined
      store?.getState().receiveDeviceChanged([
        {
          deviceId: 'pixel-8-stage4',
          name: 'Pixel 8',
          connected: false,
          verifiedCellular: false,
          transports: [
            {
              transport: 'cellular',
              networkId: 'pixel-8-stage4',
              available: false,
              verified: false
            },
            {
              transport: 'wifi',
              networkId: 'pixel-8-stage4:wifi',
              available: false,
              verified: false
            }
          ],
          speedBytesPerSec: 0,
          bytesDownloaded: 0
        }
      ])
    })
    await expect(page.getByText('Offline').first()).toBeVisible()

    await page.evaluate(() => {
      const store = (window as unknown as Record<string, unknown>).__phoneStore as
        | { getState: () => { receiveDeviceChanged: (devices: unknown[]) => void } }
        | undefined
      store?.getState().receiveDeviceChanged([
        {
          deviceId: 'pixel-8-stage4',
          name: 'Pixel 8',
          connected: true,
          verifiedCellular: true,
          transports: [
            {
              transport: 'cellular',
              networkId: 'pixel-8-stage4',
              available: true,
              verified: true,
              publicIp: '198.51.100.10',
              sameWan: false
            },
            {
              transport: 'wifi',
              networkId: 'pixel-8-stage4:wifi',
              available: true,
              verified: true,
              publicIp: '203.0.113.99',
              sameWan: false
            }
          ],
          speedBytesPerSec: 0,
          bytesDownloaded: 0
        }
      ])
    })
    await expect(page.getByText('Same WAN · Rejected')).toHaveCount(0)
    await expect(page.getByText('Validated')).toHaveCount(2)
  })

  test('NewDownloadDialog supports Auto/Manual mode, per-transport toggles, same-WAN warning, and HTTP download', async ({
    lightning,
    serve
  }) => {
    const page = lightning.page
    const origin = await serve({ size: 8 * BLOCK })

    await page.evaluate(() => {
      const store = (window as unknown as Record<string, unknown>).__phoneStore as
        | { getState: () => { receivePaired: (device: unknown) => void } }
        | undefined
      store?.getState().receivePaired({
        deviceId: 'pixel-8-dialog',
        name: 'Pixel 8',
        connected: true,
        verifiedCellular: true,
        transports: [
          {
            transport: 'cellular',
            networkId: 'pixel-8-dialog',
            available: true,
            verified: true,
            publicIp: '198.51.100.10',
            sameWan: false
          },
          {
            transport: 'wifi',
            networkId: 'pixel-8-dialog:wifi',
            available: true,
            verified: false,
            reason: 'Phone Wi-Fi shares the same WAN/public IP as desktop',
            publicIp: '203.0.113.5',
            sameWan: true
          }
        ],
        speedBytesPerSec: 0,
        bytesDownloaded: 0
      })
    })

    // Open NewDownloadDialog
    await page.evaluate((url) => {
      const appStore = (window as unknown as Record<string, unknown>).__appStore as
        | { getState: () => { openNewDownload: (url?: string) => void } }
        | undefined
      appStore?.getState().openNewDownload(url)
    }, origin.url('/stage4-auto.bin'))

    const networkModeGroup = page.getByRole('group', { name: 'Network selection mode' })
    await expect(networkModeGroup.getByRole('button', { name: 'Auto' })).toBeVisible({
      timeout: 5000
    })
    await expect(networkModeGroup.getByRole('button', { name: 'Manual' })).toBeVisible()

    // Same-WAN warning banner should be visible
    await expect(
      page.getByText(
        'Phone Wi-Fi shares the same WAN as your PC Wi-Fi, so it is excluded to avoid duplicate routing over one internet connection.'
      )
    ).toBeVisible()

    // Toggle Phone Cellular chip off -> switches to Manual mode
    const cellularChip = page.getByRole('button', { name: 'Phone Cellular' })
    await expect(cellularChip).toHaveAttribute('aria-pressed', 'true')
    await cellularChip.click()
    await expect(cellularChip).toHaveAttribute('aria-pressed', 'false')
    await expect(page.getByText(/selected/)).toBeVisible()

    // Phone Wi-Fi is rejected (same WAN), so it is aria-disabled and stays aria-pressed false
    const wifiChip = page.getByRole('button', { name: /Phone Wi-Fi/ })
    await expect(wifiChip).toHaveAttribute('aria-pressed', 'false')
    await expect(wifiChip).toHaveAttribute('aria-disabled', 'true')
    await wifiChip.click({ force: true })
    await expect(wifiChip).toHaveAttribute('aria-pressed', 'false')

    // Switch back to Auto and start download
    await networkModeGroup.getByRole('button', { name: 'Auto' }).click()
    await expect(cellularChip).toHaveAttribute('aria-pressed', 'true')

    const downloadBtn = page.getByRole('button', { name: /^(Download|Add to queue)$/ })
    await expect(downloadBtn).toBeEnabled({ timeout: 10_000 })
    await downloadBtn.click()

    // Wait for download completion on CompleteScreen
    await expect(page.getByRole('button', { name: 'Show in folder' })).toBeVisible({ timeout: 20_000 })
  })
})
