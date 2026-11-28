import { expect, test } from '@playwright/test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { listActiveInterfaces, listAllInterfacesWithDiagnostics } from '../src/main/network/interfaces'
import {
  buildInterfaceDiagnostics,
  clearProbeCache,
  getLinuxDefaultRouteDevices,
  isVirtualAdapter,
  probeInterfaceInternet
} from '../src/main/network/reachability'
import type { NetworkInterfaceInfo } from '../src/shared/types'

test.describe('Stage 1: Desktop Adapter Gateway & Reachability Detection', () => {
  test('isVirtualAdapter flags hypervisor/host-only adapters and preserves physical/USB tethering', () => {
    expect(isVirtualAdapter('vEthernet (WSL)', 'Hyper-V Virtual Ethernet Adapter')).toBe(true)
    expect(isVirtualAdapter('VMware Network Adapter VMnet8', 'VMware Virtual Ethernet Adapter')).toBe(
      true
    )
    expect(isVirtualAdapter('Ethernet 3', 'VirtualBox Host-Only Ethernet Adapter')).toBe(true)
    expect(isVirtualAdapter('Npcap Loopback Adapter', 'Npcap Loopback Adapter')).toBe(true)
    expect(isVirtualAdapter('docker0', 'docker0')).toBe(true)

    expect(isVirtualAdapter('Wi-Fi', 'Intel(R) Wi-Fi 6 AX201 160MHz')).toBe(false)
    expect(isVirtualAdapter('Ethernet', 'Realtek PCIe GbE Family Controller')).toBe(false)
    expect(isVirtualAdapter('Ethernet 5', 'Remote NDIS based Internet Sharing Device')).toBe(false)
    expect(isVirtualAdapter('Ethernet 4', 'Apple Mobile Device Ethernet')).toBe(false)
  })

  test('getLinuxDefaultRouteDevices parses /proc/net/route default gateways accurately', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lightning-route-'))
    try {
      const routeFile = join(dir, 'route')
      await writeFile(
        routeFile,
        [
          'Iface\tDestination\tGateway\tFlags\tRefCnt\tUse\tMetric\tMask\tMTU\tWindow\tIRTT',
          'wlan0\t00000000\t0101A8C0\t0003\t0\t0\t600\t00000000\t0\t0\t0',
          'eth0\t0001A8C0\t00000000\t0001\t0\t0\t100\t00FFFFFF\t0\t0\t0',
          'usb0\t00000000\t012AA8C0\t0003\t0\t0\t100\t00000000\t0\t0\t0'
        ].join('\n'),
        'utf8'
      )

      const devices = await getLinuxDefaultRouteDevices(routeFile)
      expect(devices).not.toBeNull()
      expect(devices!.has('wlan0')).toBe(true)
      expect(devices!.has('usb0')).toBe(true)
      expect(devices!.has('eth0')).toBe(false) // LAN-only subnet route, no default gateway
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('buildInterfaceDiagnostics assigns accurate ineligible reasons and metrics', () => {
    expect(buildInterfaceDiagnostics({ isVirtual: true, hasGateway: false, metric: 5000 })).toEqual({
      hasGateway: false,
      isVirtual: true,
      internetReachable: false,
      metric: 5000,
      ineligibleReason: 'Virtual / host-only adapter'
    })

    expect(buildInterfaceDiagnostics({ isVirtual: false, hasGateway: false, metric: 25 })).toEqual({
      hasGateway: false,
      isVirtual: false,
      internetReachable: false,
      metric: 25,
      ineligibleReason: 'No default gateway (LAN-only)'
    })

    expect(
      buildInterfaceDiagnostics({
        isVirtual: false,
        hasGateway: true,
        internetReachable: false,
        metric: 35
      })
    ).toEqual({
      hasGateway: true,
      isVirtual: false,
      internetReachable: false,
      metric: 35,
      ineligibleReason: 'No internet access'
    })

    expect(
      buildInterfaceDiagnostics({
        isVirtual: false,
        hasGateway: true,
        internetReachable: true,
        metric: 25
      })
    ).toEqual({
      hasGateway: true,
      isVirtual: false,
      internetReachable: true,
      metric: 25
    })
  })

  test('probeInterfaceInternet verifies bound TCP reachability and detects unreachable endpoints', async () => {
    clearProbeCache()
    const server = net.createServer((sock) => sock.end())
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as net.AddressInfo

    const deadServer = net.createServer()
    await new Promise<void>((resolve) => deadServer.listen(0, '127.0.0.1', resolve))
    const closedPort = (deadServer.address() as net.AddressInfo).port
    await new Promise<void>((resolve) => deadServer.close(() => resolve()))

    try {
      const iface: NetworkInterfaceInfo = {
        id: 'test-lo',
        device: 'lo',
        displayName: 'Test Loopback',
        kind: 'ethernet',
        addresses: [{ address: '127.0.0.1', family: 4, netmask: '255.0.0.0', subnet: '127.0.0.0/8' }]
      }

      const ok = await probeInterfaceInternet(iface, {
        targets: [{ host: '127.0.0.1', port, family: 4 }],
        timeoutMs: 1000,
        bypassCache: true
      })
      expect(ok).toBe(true)

      const fail = await probeInterfaceInternet(iface, {
        targets: [{ host: '127.0.0.1', port: closedPort, family: 4 }],
        timeoutMs: 500,
        bypassCache: true
      })
      expect(fail).toBe(false)
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  test('live OS adapter discovery populates diagnostics without breaking active interfaces', async () => {
    const all = await listAllInterfacesWithDiagnostics()
    const active = await listActiveInterfaces()

    for (const iface of active) {
      expect(iface.diagnostics?.isVirtual).not.toBe(true)
      expect(iface.diagnostics?.hasGateway).not.toBe(false)
    }
    expect(active.length).toBeLessThanOrEqual(all.length)
  })
})
