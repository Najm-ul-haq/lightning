import type { PhoneDataLimit, PhoneDeviceInfo, PhonePairingSession, PhoneSchedulerEntry } from '@shared/types'
import { create } from 'zustand'

export type PairingState = 'idle' | 'waiting' | 'expired' | 'cancelled' | 'failed'

const MAX_ACTIVITY_ENTRIES = 100

interface PhoneStore {
  pairingState: PairingState
  pairingSession: PhonePairingSession | null
  devices: PhoneDeviceInfo[]
  phoneEnabled: boolean
  usage: Record<string, number>
  activity: PhoneSchedulerEntry[]

  // Actions
  startPairing: (preferredAddress?: string) => Promise<void>
  cancelPairing: () => Promise<void>
  revokeDevice: (deviceId: string) => Promise<void>
  setPhoneEnabled: (enabled: boolean) => Promise<void>
  setDataLimit: (deviceId: string, limit: PhoneDataLimit) => Promise<void>
  resetUsage: (deviceId: string) => Promise<void>
  loadDevices: () => Promise<void>
  loadUsage: () => Promise<void>
  expirePairing: () => void

  // Push-event receivers (called by usePhoneEvents hook)
  receiveDeviceChanged: (devices: PhoneDeviceInfo[]) => void
  receivePaired: (device: PhoneDeviceInfo) => void
  receiveActivity: (entry: PhoneSchedulerEntry) => void
}

export const usePhoneStore = create<PhoneStore>()((set, get) => ({
  pairingState: 'idle',
  pairingSession: null,
  devices: [],
  phoneEnabled: true,
  usage: {},
  activity: [],

  startPairing: async (preferredAddress?: string) => {
    set({ pairingState: 'waiting', pairingSession: null })
    try {
      const session = await window.lightning.phoneStartPairing(preferredAddress)
      set({ pairingSession: session, pairingState: 'waiting' })
    } catch {
      set({ pairingState: 'failed', pairingSession: null })
    }
  },

  cancelPairing: async () => {
    try {
      await window.lightning.phoneCancelPairing()
    } catch {
      // Best-effort
    }
    set({ pairingState: 'cancelled', pairingSession: null })
  },

  revokeDevice: async (deviceId) => {
    await window.lightning.phoneRevokeDevice(deviceId)
    set((state) => ({
      devices: state.devices.filter((d) => d.deviceId !== deviceId)
    }))
  },

  setPhoneEnabled: async (enabled) => {
    await window.lightning.phoneSetEnabled(enabled)
    set({ phoneEnabled: enabled })
  },

  setDataLimit: async (deviceId, limit) => {
    await window.lightning.phoneSetDataLimit(deviceId, limit)
  },

  resetUsage: async (deviceId) => {
    await window.lightning.phoneResetUsage(deviceId)
    set((state) => {
      const usage = { ...state.usage }
      delete usage[deviceId]
      return { usage }
    })
  },

  loadDevices: async () => {
    try {
      const devices = await window.lightning.phoneListDevices()
      set({ devices })
    } catch {
      // Best-effort
    }
  },

  loadUsage: async () => {
    try {
      const usage = await window.lightning.phoneGetUsage()
      set({ usage })
    } catch {
      // Best-effort
    }
  },

  expirePairing: () => {
    const { pairingState } = get()
    if (pairingState === 'waiting') {
      set({ pairingState: 'expired', pairingSession: null })
    }
  },

  receiveDeviceChanged: (devices) => {
    set({ devices })
  },

  receivePaired: (device) => {
    set((state) => {
      const existing = state.devices.find((d) => d.deviceId === device.deviceId)
      if (existing) {
        return {
          devices: state.devices.map((d) => (d.deviceId === device.deviceId ? device : d)),
          pairingState: 'idle' as PairingState,
          pairingSession: null
        }
      }
      return {
        devices: [...state.devices, device],
        pairingState: 'idle' as PairingState,
        pairingSession: null
      }
    })
  },

  receiveActivity: (entry) => {
    set((state) => {
      const activity = [...state.activity, entry]
      if (activity.length > MAX_ACTIVITY_ENTRIES) {
        return { activity: activity.slice(activity.length - MAX_ACTIVITY_ENTRIES) }
      }
      return { activity }
    })
  }
}))

if (typeof window !== 'undefined') {
  ;(window as unknown as Record<string, unknown>).__phoneStore = usePhoneStore
}
