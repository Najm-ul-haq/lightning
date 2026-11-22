import { useConnectionStore } from '../src/store/useConnectionStore'

describe('Phone companion Zustand Store', () => {
  beforeEach(() => {
    useConnectionStore.getState().reset()
  })

  test('initial state defaults to disconnected', () => {
    const s = useConnectionStore.getState()
    expect(s.status).toBe('disconnected')
    expect(s.cellularAvailable).toBe(false)
    expect(s.speedBytesPerSec).toBe(0)
    expect(s.dailyBytesUsed).toBe(0)
    expect(s.diagnostics).toEqual([])
  })

  test('setCapabilities updates cellular and public IPs', () => {
    useConnectionStore.getState().setCapabilities({
      cellularAvailable: true,
      publicIpCellular: '203.0.113.5',
      publicIpWifi: '198.51.100.8'
    })

    const s = useConnectionStore.getState()
    expect(s.cellularAvailable).toBe(true)
    expect(s.publicIpCellular).toBe('203.0.113.5')
    expect(s.publicIpWifi).toBe('198.51.100.8')
  })

  test('setProgress accumulates cellularBytesFetched and sets current speed', () => {
    useConnectionStore.getState().setProgress(1_500_000, 100_000)
    useConnectionStore.getState().setProgress(2_000_000, 200_000)

    const s = useConnectionStore.getState()
    expect(s.speedBytesPerSec).toBe(2_000_000)
    expect(s.cellularBytesFetched).toBe(300_000)
  })

  test('setError sets error message and status', () => {
    useConnectionStore.getState().setError('Handshake failed')
    expect(useConnectionStore.getState().status).toBe('error')
    expect(useConnectionStore.getState().errorMessage).toBe('Handshake failed')
  })

  test('daily cap tracks limit and usage', () => {
    useConnectionStore.getState().setDailyCap(500 * 1024 * 1024)
    useConnectionStore.getState().updateDailyUsage(100 * 1024 * 1024)

    const s = useConnectionStore.getState()
    expect(s.dailyCapBytes).toBe(500 * 1024 * 1024)
    expect(s.dailyBytesUsed).toBe(100 * 1024 * 1024)
  })

  test('keeps a bounded connection event log for the Details sheet', () => {
    const add = useConnectionStore.getState().addDiagnostic
    add('Connection connecting')
    add('Cellular network acquired')
    expect(useConnectionStore.getState().diagnostics.map((row) => row.message)).toEqual([
      'Connection connecting', 'Cellular network acquired'
    ])
  })

  test('clearing pairing resets connection state and diagnostics', () => {
    useConnectionStore.getState().setServerInfo({ serverName: 'Desktop', serverHost: '192.0.2.10' })
    useConnectionStore.getState().addDiagnostic('Connected')
    useConnectionStore.getState().clearPairing()
    const s = useConnectionStore.getState()
    expect(s.serverName).toBeNull()
    expect(s.serverHost).toBeNull()
    expect(s.diagnostics).toEqual([])
  })
})
