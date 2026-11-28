import { useEffect } from 'react'
import { usePhoneStore } from '../store/usePhoneStore'

/**
 * Subscribes to phone-network push events for the lifetime of the app.
 * Must be called once in the root App component alongside useDownloadEvents.
 */
export function usePhoneEvents(): void {
  const receiveDeviceChanged = usePhoneStore((s) => s.receiveDeviceChanged)
  const receivePaired = usePhoneStore((s) => s.receivePaired)
  const receiveActivity = usePhoneStore((s) => s.receiveActivity)
  const loadDevices = usePhoneStore((s) => s.loadDevices)
  const loadUsage = usePhoneStore((s) => s.loadUsage)

  useEffect(() => {
    // Load initial state
    void loadDevices()
    void loadUsage()

    const unsubDeviceChanged = window.lightning.onPhoneDeviceChanged(receiveDeviceChanged)
    const unsubPaired = window.lightning.onPhonePaired(receivePaired)
    const unsubActivity = window.lightning.onPhoneActivity(receiveActivity)

    return () => {
      unsubDeviceChanged()
      unsubPaired()
      unsubActivity()
    }
  }, [receiveDeviceChanged, receivePaired, receiveActivity, loadDevices, loadUsage])
}
