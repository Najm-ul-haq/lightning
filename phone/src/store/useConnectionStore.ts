/**
 * Connection state store for the Lightning phone app.
 * Receives state events from the Kotlin native engine via the React Native bridge.
 * Block bytes NEVER cross this bridge — only state/metadata does.
 */
import { create } from 'zustand'

export type ConnectionStatus =
  | 'disconnected'
  | 'connecting'
  | 'pairing'
  | 'connected'
  | 'error'

export interface PhoneState {
  status: ConnectionStatus
  serverName: string | null
  serverHost: string | null
  serverPort: number | null
  /** SHA-256 hex fingerprint of the server certificate (pinned on first pair). */
  pinnedFingerprint: string | null
  /** Public IP seen over cellular (from capabilities message). */
  publicIpCellular: string | null
  /** Public IP seen over Wi-Fi (from capabilities message). */
  publicIpWifi: string | null
  /** Whether cellular is available on this device. */
  cellularAvailable: boolean
  /** Whether Wi-Fi network interface was acquired. */
  wifiAcquired: boolean
  /** Whether cellular network interface was acquired. */
  cellularAcquired: boolean
  /** Whether cellular was verified by desktop. */
  cellularVerified: boolean
  /** Reason for cellular verification status. */
  cellularVerifiedReason: string | null
  /** Diagnostic reason if cellular was unavailable. */
  cellularReason: string
  /** Whether the user allows the phone to fetch on roaming. */
  allowRoaming: boolean
  /** Whether cellular is simulated over Wi-Fi for testing. */
  simulateCellular: boolean
  /** Current download speed from the last progress message (bytes/sec). */
  speedBytesPerSec: number
  /** Total cellular bytes fetched since app start. */
  cellularBytesFetched: number
  /** Daily cap in bytes (0 = no cap). */
  dailyCapBytes: number
  /** Bytes used today. */
  dailyBytesUsed: number
  /** Current error message, if any. */
  errorMessage: string | null
  diagnostics: Array<{ id: string; at: number; message: string }>

  // Actions (called from bridge event handlers)
  setStatus: (status: ConnectionStatus) => void
  setWifiStatus: (acquired: boolean) => void
  setCellularStatus: (acquired: boolean, reason: string) => void
  setCellularVerified: (verified: boolean, reason: string | null) => void
  setServerInfo: (info: { serverName?: string | null; serverHost?: string | null; serverPort?: number | null }) => void
  setCapabilities: (caps: {
    cellularAvailable: boolean
    publicIpCellular?: string | null
    publicIpWifi?: string | null
  }) => void
  setProgress: (speedBytesPerSec: number, cellularBytesFetched: number) => void
  setError: (message: string | null) => void
  setAllowRoaming: (allow: boolean) => void
  setSimulateCellular: (simulate: boolean) => void
  setDailyCap: (capBytes: number) => void
  setDailyUsage: (bytes: number) => void
  updateDailyUsage: (bytes: number) => void
  addDiagnostic: (message: string) => void
  clearPairing: () => void
  reset: () => void
}

const initialState = {
  status: 'disconnected' as ConnectionStatus,
  serverName: null,
  serverHost: null,
  serverPort: null,
  pinnedFingerprint: null,
  publicIpCellular: null,
  publicIpWifi: null,
  cellularAvailable: false,
  wifiAcquired: false,
  cellularAcquired: false,
  cellularVerified: false,
  cellularVerifiedReason: null,
  cellularReason: '',
  allowRoaming: false,
  simulateCellular: false,
  speedBytesPerSec: 0,
  cellularBytesFetched: 0,
  dailyCapBytes: 0,
  dailyBytesUsed: 0,
  errorMessage: null,
  diagnostics: [],
}

export const useConnectionStore = create<PhoneState>((set) => ({
  ...initialState,

  setStatus: (status) => set((s) => ({ status, errorMessage: status === 'connected' ? null : s.errorMessage })),

  setWifiStatus: (wifiAcquired) => set({ wifiAcquired }),

  setCellularStatus: (cellularAcquired, cellularReason) =>
    set({ cellularAcquired, cellularAvailable: cellularAcquired, cellularReason }),

  setCellularVerified: (cellularVerified, cellularVerifiedReason) =>
    set({ cellularVerified, cellularVerifiedReason }),

  setServerInfo: (info) => set((s) => ({ ...s, ...info })),

  setCapabilities: ({ cellularAvailable, publicIpCellular, publicIpWifi }) =>
    set((s) => ({
      cellularAvailable: cellularAvailable || s.cellularAcquired,
      publicIpCellular: publicIpCellular ?? null,
      publicIpWifi: publicIpWifi ?? null,
    })),

  setProgress: (speedBytesPerSec, cellularBytesFetched) =>
    set((s) => ({
      speedBytesPerSec,
      cellularBytesFetched: s.cellularBytesFetched + cellularBytesFetched,
    })),

  setError: (errorMessage) =>
    set((s) => ({
      errorMessage,
      status: errorMessage ? 'error' : s.status,
    })),

  setAllowRoaming: (allowRoaming) => set({ allowRoaming }),

  setSimulateCellular: (simulateCellular) => set({ simulateCellular }),

  setDailyCap: (dailyCapBytes) => set({ dailyCapBytes }),
  setDailyUsage: (dailyBytesUsed) => set({ dailyBytesUsed }),

  updateDailyUsage: (bytes) => set((s) => ({ dailyBytesUsed: s.dailyBytesUsed + bytes })),

  addDiagnostic: (message) => set((s) => ({
    diagnostics: [...s.diagnostics, { id: `${Date.now()}-${s.diagnostics.length}`, at: Date.now(), message }].slice(-60),
  })),

  clearPairing: () => set({ ...initialState }),

  reset: () => set(initialState),
}))
