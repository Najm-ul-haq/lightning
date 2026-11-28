import { stat, statfs } from 'node:fs/promises'
import {
  app,
  clipboard,
  dialog,
  ipcMain,
  nativeTheme,
  powerMonitor,
  shell,
  type BrowserWindow,
  type IpcMainInvokeEvent
} from 'electron'
import qrcode from 'qrcode'
import { IpcChannels } from '../../shared/ipc-channels'
import type { IpcContract } from '../../shared/ipc-contract'
import type { PhoneDeviceInfo, PhoneSchedulerEntry, PhoneTransportStatusInfo } from '../../shared/types'
import { phoneTransportNetworkId } from '../download/phone/phoneBridge'
import {
  DEFAULT_SLOW_MODE_SPEED,
  DOWNLOADS_AT_ONCE,
  type InitialState,
  type ThemeSource
} from '../../shared/types'
import { DownloadManager } from '../download/downloadManager'
import { getDefaultDownloadsDir, getHomeDir } from '../download/paths'
import { listHistory } from '../download/history'
import { probeUrl } from '../download/probe'
import { FakeTelegramService } from '../telegram/fake'
import { TelegramService, type TelegramServiceApi } from '../telegram/service'
import { testUsenetServer } from '../download/nzb/nntp'
import {
  loadUsenetServer,
  saveUsenetBackup,
  saveUsenetServer,
  serverFromInput,
  viewOf
} from '../download/nzb/usenetServer'
import { onMagnetCheckStatus } from '../download/torrent/metadata'
import { testKnobs } from '../testKnobs'
import { deviceBindingSupported } from '../network/deviceBinding'
import { pendingLink, pendingLinks, releaseLink } from '../openLinks'
import { NetworkMonitor } from '../network/interfaces'
import {
  canSealPasswords,
  carryOverNetworkPreferences,
  loadSettings,
  networkPreferencesForWindow,
  saveSettings
} from '../settings'
import { showUpdateMenu, updateState } from '../updater'
import { PairingServer } from '../pairing/pairingServer'
import { PhoneBridge } from '../download/phone/phoneBridge'
import type { PhoneConnectionInfo } from '../download/phone/phoneBridge'
import type { PhoneScheduleLogEntry } from '../download/phone/schedulerLogger'

async function openNetworkSettings(): Promise<void> {
  if (process.platform === 'win32') {
    await shell.openExternal('ms-settings:network-status')
  } else if (process.platform === 'darwin') {
    await shell.openExternal('x-apple.systempreferences:com.apple.preference.network')
  } else if (process.platform === 'linux') {
    try {
      const { exec } = await import('node:child_process')
      exec('gnome-control-center network || nm-connection-editor || true')
    } catch {
      // Best-effort
    }
  }
}

/** Typed wrapper around ipcMain.handle — the channel name picks its args/result shape out of
 * IpcContract, so a handler here that doesn't match what lightningApi (preload) actually calls is a
 * compile error instead of a silent runtime mismatch. */
function handle<K extends keyof IpcContract>(
  channel: K,
  listener: (
    event: IpcMainInvokeEvent,
    ...args: IpcContract[K]['args']
  ) => IpcContract[K]['result'] | Promise<IpcContract[K]['result']>
): void {
  ipcMain.handle(
    IpcChannels[channel],
    listener as (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown
  )
}

const DESTINATION_CHECK_MS = 300

async function freeSpace(dir: string): Promise<number | null> {
  try {
    const stats = await statfs(dir)
    return stats.bavail * stats.bsize
  } catch {
    return null
  }
}

export function registerIpcHandlers(getWindow: () => BrowserWindow | null): DownloadManager {
  // The main process keeps the network list, for downloads and the window alike.
  const networks = new NetworkMonitor(async (list) => {
    // First, so no connection opens without a proxy saved under the network's old id.
    try {
      if (await carryOverNetworkPreferences(list)) await manager.applySettings(await loadSettings())
    } catch (error) {
      console.error('[lightning] carrying network settings over failed', error)
    }
    manager.networksChanged()
    const window = getWindow()
    if (window && !window.isDestroyed()) window.webContents.send(IpcChannels.networksChanged, list)
  })
  // Telegram (Saved Messages): its sign-in state changes push to the window, and a stored
  // session reconnects in the background at startup.
  const telegram: TelegramServiceApi = testKnobs.telegramFake
    ? new FakeTelegramService()
    : new TelegramService()
  telegram.onChange = (state) => {
    const window = getWindow()
    if (window && !window.isDestroyed()) {
      window.webContents.send(IpcChannels.telegramAuthChanged, state)
    }
  }
  void telegram.restore().catch((error) => console.error('[lightning] telegram restore', error))
  const manager = new DownloadManager(getWindow, networks, telegram)
  // Waking from sleep, the networks may have changed without a poll in between to see it.
  powerMonitor.on('resume', () => {
    manager.systemResumed()
    void networks.refresh()
  })

  handle('listInterfaces', () => networks.refresh())

  // Started now so it has settled before the first download needs it.
  const bindingSupport = deviceBindingSupported()
  handle('deviceBindingSupported', async () => bindingSupport)

  // The app only ever assigns 'light'/'dark' to nativeTheme.themeSource (main/index.ts's startup
  // call to loadThemeSource() never resolves to 'system') — narrow Electron's wider type here
  // rather than widening our own ThemeSource just to match it.
  const currentThemeSource = (): ThemeSource =>
    nativeTheme.themeSource === 'dark' ? 'dark' : 'light'

  handle('updateSettings', async (_event, patch) => {
    // The one setting main also applies — before saving, so a failed write still switches the
    // window to the theme the toggle now shows.
    if (patch?.themeSource === 'light' || patch?.themeSource === 'dark') {
      nativeTheme.themeSource = patch.themeSource
    }
    await saveSettings(patch)
    // Read back rather than taken from the patch: what was saved is what passed the checks.
    await manager.applySettings(await loadSettings())
  })

  // Answered via sendSync from the preload, which blocks the page until returnValue is set — so a
  // throw here must still reply (with no saved values) rather than leave the window never showing.
  ipcMain.on(IpcChannels.getInitialState, async (event) => {
    try {
      const settings = await loadSettings()
      const { destinationDir, defaultDestinationDir } = settings
      const effectiveDir = defaultDestinationDir ?? destinationDir
      // Capped: a folder on a dropped network share can take many seconds to answer, and launch
      // waits on this reply — past the cap it's treated as gone and Downloads is used instead.
      const destinationExists =
        effectiveDir !== undefined &&
        (await Promise.race([
          stat(effectiveDir).then(
            (stats) => stats.isDirectory(),
            () => false
          ),
          new Promise<boolean>((resolve) => setTimeout(resolve, DESTINATION_CHECK_MS, false))
        ]))
      event.returnValue = {
        downloadSchedule: settings.downloadSchedule,
        homeDir: getHomeDir(),
        downloadsDir: getDefaultDownloadsDir(),
        themeSource: currentThemeSource(),
        // Proxy passwords stay in the main process: the window only learns there is one.
        networkPreferences: networkPreferencesForWindow(settings.networkPreferences ?? {}),
        downloadsAtOnce: settings.downloadsAtOnce ?? DOWNLOADS_AT_ONCE.default,
        speedLimit: settings.speedLimit,
        slowMode: settings.slowMode ?? false,
        slowModeSpeed: settings.slowModeSpeed ?? DEFAULT_SLOW_MODE_SPEED,
        speedUnit: settings.speedUnit ?? 'bytes',
        destinationDir: destinationExists ? effectiveDir : undefined,
        defaultDestinationDir: settings.defaultDestinationDir,
        ...(!canSealPasswords() && { noKeychain: true })
      } satisfies InitialState
    } catch (error) {
      console.error('[lightning] failed to read initial state', error)
      // No getPath() here — it may be what threw. An empty destination just keeps Start disabled.
      event.returnValue = {
        homeDir: '',
        downloadsDir: '',
        themeSource: currentThemeSource(),
        networkPreferences: {},
        downloadsAtOnce: DOWNLOADS_AT_ONCE.default,
        slowMode: false,
        slowModeSpeed: DEFAULT_SLOW_MODE_SPEED,
        speedUnit: 'bytes'
      } satisfies InitialState
    }
  })

  handle('openNetworkSettings', async () => {
    await openNetworkSettings()
  })

  handle('probeUrl', async (_event, url) => probeUrl(url))
  onMagnetCheckStatus((status) => {
    const window = getWindow()
    if (window && !window.isDestroyed())
      window.webContents.send(IpcChannels.magnetCheckStatus, status)
  })

  handle('chooseDestinationFolder', async (_event, defaultPath) => {
    const window = getWindow()
    if (!window) return null
    const result = await dialog.showOpenDialog(window, {
      defaultPath,
      properties: ['openDirectory', 'createDirectory']
    })
    if (result.canceled || result.filePaths.length === 0) return null
    return result.filePaths[0]
  })

  handle('chooseDownloadFile', async () => {
    const window = getWindow()
    if (!window) return null
    const result = await dialog.showOpenDialog(window, {
      properties: ['openFile'],
      filters: [
        { name: 'Torrent or NZB', extensions: ['torrent', 'nzb'] },
        { name: 'Torrent', extensions: ['torrent'] },
        { name: 'NZB', extensions: ['nzb'] }
      ]
    })
    if (result.canceled || result.filePaths.length === 0) return null
    return result.filePaths[0]
  })

  handle('pendingLinks', async () => pendingLinks())
  handle('resumeFromLink', async (_event, linkId, downloadId) => {
    const link = pendingLink(linkId)
    if (link?.probe?.kind !== 'http') throw new Error('That download is no longer waiting.')
    await manager.relink(downloadId, link.probe.finalUrl, {
      probe: link.probe,
      browser: link.browser
    })
    releaseLink(linkId)
  })
  handle('dismissLink', async (_event, id) => releaseLink(id))

  handle('readClipboardText', async () => clipboard.readText())

  handle('revealDownload', async (_event, id) => manager.reveal(id))

  handle('openDownload', async (_event, id) => manager.open(id))

  // The browser's sign-in is attached here, so it never passes through the window.
  handle('startDownload', async (_event, request, linkId) => {
    const browser = linkId === undefined ? undefined : pendingLink(linkId)?.browser
    const id = await manager.start(
      browser && request.kind === 'http' ? { ...request, browser } : request
    )
    if (linkId !== undefined) releaseLink(linkId)
    return id
  })

  handle('listDownloads', async () => manager.listDownloads())

  handle('listHistory', async () => listHistory())

  handle('clearHistory', async () => manager.clearHistory())

  handle('networkUsage', async () => manager.limits.usedByPeriod())
  handle('resetNetworkUsage', async (_event, id) => manager.resetNetworkUsage(id))

  handle('freeSpace', async (_event, dir) => freeSpace(dir))

  handle('torrentFiles', async (_event, id) => manager.torrentFiles(id))
  handle('chooseTorrentFiles', async (_event, id, selected) =>
    manager.chooseTorrentFiles(id, selected)
  )
  handle('torrentTrackers', async (_event, id) => manager.torrentTrackers(id))
  handle('addTorrentTrackers', async (_event, id, trackers) => {
    if (!Array.isArray(trackers) || trackers.some((t) => typeof t !== 'string')) {
      throw new Error("That doesn't look like a tracker link")
    }
    return manager.addTorrentTrackers(id, trackers)
  })

  handle('pauseDownload', async (_event, id) => {
    await manager.pause(id)
  })

  handle('resumeDownload', async (_event, id) => {
    manager.resume(id)
  })

  handle('startNext', async (_event, id) => manager.startNext(id))

  handle('relinkDownload', async (_event, id, url) => manager.relink(id, url))

  handle('setDownloadNetwork', async (_event, id, networkId, enabled) => {
    await manager.setNetworkEnabled(id, networkId, enabled)
  })

  handle('cancelDownload', async (_event, id) => manager.cancel(id))

  handle('removeDownload', async (_event, id, options) =>
    manager.remove(id, options?.trashFile === true)
  )

  handle('usenetServer', async () => {
    const server = await loadUsenetServer()
    return server && viewOf(server)
  })
  handle('saveUsenetServer', async (_event, input) => {
    const server = await saveUsenetServer(input)
    manager.usenetSwitched(server.enabled)
    return server
  })
  handle('saveUsenetBackup', async (_event, input) => saveUsenetBackup(input))
  // Over a network a download would use, with its proxy (see testUsenetServer).
  handle('testUsenetServer', async (_event, input, backup) => {
    const server = await serverFromInput(input, backup === true)
    const preferences = (await loadSettings()).networkPreferences ?? {}
    return testUsenetServer(server, await networks.refresh(), preferences)
  })

  handle('updateState', () => updateState())
  handle('showUpdateMenu', () => showUpdateMenu())

  handle('telegramState', () => telegram.authState())
  handle('telegramStartLogin', async (_event, credentials) => {
    await telegram.startLogin(credentials)
  })
  handle('telegramStartQrLogin', async () => {
    await telegram.startQrLogin()
  })
  handle('telegramSubmitCode', async (_event, code) => {
    await telegram.submitCode(code)
  })
  handle('telegramSubmitPassword', async (_event, password) => {
    await telegram.submitPassword(password)
  })
  handle('telegramLogout', async () => {
    await telegram.logout()
  })
  handle('telegramListMedia', async (_event, offsetId, limit) => {
    return telegram.listMediaPage(offsetId, limit)
  })

  // ---------------------------------------------------------------------------
  // Phone network — Stage 3
  // ---------------------------------------------------------------------------

  /** Convert PhoneConnectionInfo (bridge-internal) to the shared PhoneDeviceInfo shape. */
  function toDeviceInfo(info: PhoneConnectionInfo): PhoneDeviceInfo {
    const desktopIp = phoneBridge.getDesktopPublicIp()
    const transports: PhoneTransportStatusInfo[] = []
    for (const transport of ['cellular', 'wifi', 'ethernet'] as const) {
      const capEntry = info.capabilities?.transports?.find((t) => t.transport === transport)
      const tState = info.transportStates?.[transport]
      const hasWifiLegacy = transport === 'wifi' && Boolean(info.capabilities?.publicIpWifi)
      if (transport !== 'cellular' && !capEntry && !tState && !hasWifiLegacy) continue
      const publicIp =
        transport === 'cellular'
          ? (info.capabilities?.publicIpCellular ?? capEntry?.publicIp ?? tState?.publicIp ?? null)
          : transport === 'wifi'
            ? (capEntry?.publicIp ?? info.capabilities?.publicIpWifi ?? tState?.publicIp ?? null)
            : (capEntry?.publicIp ?? tState?.publicIp ?? null)
      const available =
        transport === 'cellular'
          ? Boolean(capEntry ? capEntry.available : info.capabilities?.cellularAvailable)
          : Boolean(capEntry ? capEntry.available : hasWifiLegacy)
      const verified =
        transport === 'cellular' ? info.verifiedCellular : Boolean(tState?.verified)
      const reason =
        transport === 'cellular' ? info.verificationReason : tState?.reason
      const sameWan =
        transport === 'wifi' &&
        ((Boolean(publicIp) && Boolean(desktopIp) && publicIp === desktopIp) ||
          Boolean(reason?.toLowerCase().includes('same wan')))
      transports.push({
        transport,
        networkId: phoneTransportNetworkId(info.deviceId, transport),
        available,
        verified,
        reason,
        publicIp,
        sameWan
      })
    }
    return {
      deviceId: info.deviceId,
      name: info.name,
      connected: info.connected,
      verifiedCellular: info.verifiedCellular,
      verificationReason: info.verificationReason,
      cellularIp: info.capabilities?.publicIpCellular ?? null,
      wifiIp: info.capabilities?.publicIpWifi ?? null,
      transports,
      speedBytesPerSec: 0,
      bytesDownloaded: 0
    }
  }

  // Create the pairing server and phone bridge (TLS in production, plaintext in test).
  const isTest =
    !app.isPackaged &&
    (process.env.NODE_ENV === 'test' || Boolean(process.env.LIGHTNING_TEST))
  const pairingServerOpts = isTest
    ? { useTls: false as const, allowLoopback: true }
    : {}
  const phonePairingServer = new PairingServer(pairingServerOpts)
  const phoneBridge = new PhoneBridge({ server: phonePairingServer, limits: manager.limits })
  manager.setPhoneBridge(phoneBridge)

  // Asynchronously resolve desktop's own public IP for phone cellular verification comparison
  if (!isTest) {
    fetch('https://api4.ipify.org')
      .then((res) => res.text())
      .then((ip) => {
        const clean = ip.trim()
        if (clean) {
          phoneBridge.setDesktopPublicIp(clean)
        }
      })
      .catch(() => {})
  }

  const DEFAULT_PHONE_PAIRING_PORT = 7443

  // Automatically start the pairing server on desktop launch so paired phones can reconnect
  if (!isTest) {
    void phonePairingServer.start(undefined, DEFAULT_PHONE_PAIRING_PORT).catch((err) => {
      console.warn('Failed to start phone pairing server on startup:', err)
    })
  }

  // Wire PhoneBridge events → renderer push.
  phoneBridge.on('phone-connected', (info: PhoneConnectionInfo) => {
    const window = getWindow()
    if (window && !window.isDestroyed()) {
      const devices = phoneBridge.listPhones().map(toDeviceInfo)
      window.webContents.send(IpcChannels.phonePaired, toDeviceInfo(info))
      window.webContents.send(IpcChannels.phoneDeviceChanged, devices)
    }
  })

  phoneBridge.on('phone-disconnected', () => {
    const window = getWindow()
    if (window && !window.isDestroyed()) {
      const devices = phoneBridge.listPhones().map(toDeviceInfo)
      window.webContents.send(IpcChannels.phoneDeviceChanged, devices)
    }
  })

  phoneBridge.on('phone-updated', () => {
    const window = getWindow()
    if (window && !window.isDestroyed()) {
      const devices = phoneBridge.listPhones().map(toDeviceInfo)
      window.webContents.send(IpcChannels.phoneDeviceChanged, devices)
    }
  })

  // Wire PhoneSchedulerLogger events → renderer push.
  phoneBridge.logger.on('entry', (entry: PhoneScheduleLogEntry) => {
    const window = getWindow()
    if (window && !window.isDestroyed()) {
      const schedulerEntry: PhoneSchedulerEntry = {
        id: entry.id,
        type: entry.type,
        timestamp: entry.timestamp,
        deviceId: entry.deviceId,
        blockIndex: entry.blockIndex,
        rangeStart: entry.rangeStart,
        rangeEnd: entry.rangeEnd,
        bytesReceived: entry.bytesReceived,
        durationMs: entry.durationMs,
        speedBytesPerSec: entry.speedBytesPerSec,
        reason: entry.reason,
        details: entry.details
      }
      window.webContents.send(IpcChannels.phoneActivity, schedulerEntry)
    }
  })

  // Global phone-enabled flag (kept in memory; can be persisted via AppSettings if desired).
  let phoneEnabled = true

  handle('phoneStartPairing', async (_event, preferredAddress?: string) => {
    await phonePairingServer.start(undefined, DEFAULT_PHONE_PAIRING_PORT)
    const session = phonePairingServer.startPairingSession(undefined, preferredAddress)
    const payload =
      typeof session.qrPayload === 'string' ? session.qrPayload : JSON.stringify(session.qrPayload)
    const qrDataUrl = await (qrcode as typeof import('qrcode')).toDataURL(payload)
    return {
      qrDataUrl,
      expiresAt: session.expiresAt,
      addresses: session.addresses,
      selectedAddress: session.selectedAddress,
      rawPayload: payload
    }
  })

  handle('phoneCancelPairing', async () => {
    phonePairingServer.cancelPairingSession()
  })

  handle('phoneListDevices', async () => {
    return phoneBridge.listPhones().map(toDeviceInfo)
  })

  handle('phoneRevokeDevice', async (_event, deviceId) => {
    phoneBridge.revokeDevice(deviceId)
  })

  handle('phoneSetEnabled', async (_event, enabled) => {
    phoneEnabled = enabled
    // Propagate to bridge so the scheduler knows.
    phoneBridge.setEnabled(enabled)
    if (enabled) {
      void phonePairingServer.start(undefined, DEFAULT_PHONE_PAIRING_PORT).catch(() => {})
    }
  })

  handle('phoneGetUsage', async () => {
    return phoneBridge.getUsage()
  })

  handle('phoneResetUsage', async (_event, deviceId) => {
    await manager.resetNetworkUsage(deviceId)
    phoneBridge.resetUsage(deviceId)
  })

  handle('phoneSetDataLimit', async (_event, deviceId, limit) => {
    phoneBridge.setDataLimit(deviceId, limit.limitBytes)
    const settings = await loadSettings()
    settings.networkPreferences ??= {}
    settings.networkPreferences[deviceId] = {
      ...settings.networkPreferences[deviceId],
      dataLimit: limit.limitBytes,
      dataLimitPeriod: limit.period ?? 'month'
    }
    manager.applySettings(settings)
    await saveSettings(settings)
  })

  void phoneEnabled // suppress unused-variable lint until it's read in the scheduler

  return manager
}
