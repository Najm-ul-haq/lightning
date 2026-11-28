/**
 * Native Bridge Event Listener Hook
 * Subscribes to events emitted by the native Kotlin NetworkEngine / PhoneModule.
 */
import { useEffect } from 'react'
import { DeviceEventEmitter } from 'react-native'
import { useConnectionStore, ConnectionStatus } from '../store/useConnectionStore'

export function useBridgeEvents(): void {
  const setStatus = useConnectionStore((s) => s.setStatus)
  const setError = useConnectionStore((s) => s.setError)
  const setServerInfo = useConnectionStore((s) => s.setServerInfo)
  const setCapabilities = useConnectionStore((s) => s.setCapabilities)
  const setProgress = useConnectionStore((s) => s.setProgress)
  const updateDailyUsage = useConnectionStore((s) => s.updateDailyUsage)
  const setAllowRoaming = useConnectionStore((s) => s.setAllowRoaming)
  const setWifiStatus = useConnectionStore((s) => s.setWifiStatus)
  const setCellularStatus = useConnectionStore((s) => s.setCellularStatus)
  const setCellularVerified = useConnectionStore((s) => s.setCellularVerified)
  const addDiagnostic = useConnectionStore((s) => s.addDiagnostic)

  useEffect(() => {
    const wifiSub = DeviceEventEmitter.addListener('lightning_wifi_status', (event: any) => {
      console.log('[NativeBridge] lightning_wifi_status:', event)
      setWifiStatus(Boolean(event?.acquired))
      addDiagnostic(`Wi-Fi ${event?.acquired ? 'network acquired' : 'network unavailable'}`)
    })

    const cellSub = DeviceEventEmitter.addListener('lightning_cellular_status', (event: any) => {
      console.log('[NativeBridge] lightning_cellular_status:', event)
      setCellularStatus(Boolean(event?.acquired), String(event?.reason ?? ''))
      addDiagnostic(event?.acquired ? 'Cellular network acquired' : `Cellular unavailable${event?.reason ? `: ${event.reason}` : ''}`)
    })

    const statusSub = DeviceEventEmitter.addListener('lightning_status', (event: any) => {
      console.log('[NativeBridge] lightning_status:', event)
      if (event?.status) {
        setStatus(event.status as ConnectionStatus)
        addDiagnostic(`Connection ${String(event.status)}`)
      }
      if (event?.error) {
        setError(String(event.error))
        addDiagnostic(`Error: ${String(event.error)}`)
      } else if (event?.status === 'connected') {
        setError(null)
      }
      if (event?.host) {
        setServerInfo({ serverHost: String(event.host), serverPort: event.port ? Number(event.port) : null })
      }
    })

    const authSub = DeviceEventEmitter.addListener('lightning_auth_success', (event: any) => {
      console.log('[NativeBridge] lightning_auth_success:', event)
      setStatus('connected')
      setError(null)
      addDiagnostic('Desktop authenticated')
    })

    const capsSub = DeviceEventEmitter.addListener('lightning_capabilities', (event: any) => {
      console.log('[NativeBridge] lightning_capabilities:', event)
      setCapabilities({
        cellularAvailable: Boolean(event?.cellularAvailable),
        publicIpCellular: event?.publicIpCellular ?? null,
        publicIpWifi: event?.publicIpWifi ?? null,
      })
      addDiagnostic(event?.cellularAvailable ? 'Cellular capability available' : 'Cellular capability unavailable')
    })

    const progSub = DeviceEventEmitter.addListener('lightning_progress', (event: any) => {
      const speed = Number(event?.speed ?? 0)
      const bytes = Number(event?.bytes ?? 0)
      setProgress(speed, bytes)
      if (bytes > 0) {
        updateDailyUsage(bytes)
      }
    })

    const roamSub = DeviceEventEmitter.addListener('lightning_roaming', (event: any) => {
      console.log('[NativeBridge] lightning_roaming:', event)
      setAllowRoaming(Boolean(event?.allowRoaming))
      addDiagnostic(`Roaming ${event?.allowRoaming ? 'allowed' : 'blocked'}`)
    })

    const verifSub = DeviceEventEmitter.addListener('lightning_verification', (event: any) => {
      console.log('[NativeBridge] lightning_verification:', event)
      const verified = Boolean(event?.verified)
      const reason = event?.reason ? String(event.reason) : null
      setCellularVerified(verified, reason)
      addDiagnostic(verified ? 'Cellular verified by desktop' : `Cellular unverified: ${reason ?? 'Unknown'}`)
    })

    return () => {
      wifiSub.remove()
      cellSub.remove()
      statusSub.remove()
      authSub.remove()
      capsSub.remove()
      progSub.remove()
      roamSub.remove()
      verifSub.remove()
    }
  }, [setStatus, setError, setServerInfo, setCapabilities, setProgress, updateDailyUsage, setAllowRoaming, setWifiStatus, setCellularStatus, setCellularVerified, addDiagnostic])
}
