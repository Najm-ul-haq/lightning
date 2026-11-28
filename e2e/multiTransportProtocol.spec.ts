import { expect, test } from '@playwright/test'
import { PhoneBridge } from '../src/main/download/phone/phoneBridge'
import { validateMessage, type CapabilitiesMessage } from '../src/shared/protocol'

test.describe('Stage 2: Multi-Transport Protocol & Verification', () => {
  test('validates legacy cellular-only capabilities and multi-transport capabilities', () => {
    const legacy = validateMessage({
      type: 'capabilities',
      cellularAvailable: true,
      publicIpCellular: '198.51.100.10',
      publicIpWifi: '203.0.113.5',
      cellularReason: null
    })
    expect(legacy.valid).toBe(true)

    const multi = validateMessage({
      type: 'capabilities',
      cellularAvailable: true,
      publicIpCellular: '198.51.100.10',
      publicIpWifi: '203.0.113.5',
      transports: [
        {
          transport: 'cellular',
          available: true,
          validated: true,
          metered: true,
          roaming: false,
          publicIp: '198.51.100.10'
        },
        {
          transport: 'wifi',
          available: true,
          validated: true,
          metered: false,
          publicIp: '203.0.113.5'
        },
        {
          transport: 'ethernet',
          available: false,
          validated: false,
          metered: false,
          reason: 'Disconnected'
        }
      ]
    })
    expect(multi.valid).toBe(true)
    if (multi.valid && multi.message.type === 'capabilities') {
      expect(multi.message.transports).toHaveLength(3)
    }

    const bad = validateMessage({
      type: 'capabilities',
      cellularAvailable: false,
      transports: [{ transport: 'bluetooth', available: true, validated: true, metered: false }]
    })
    expect(bad.valid).toBe(false)
  })

  test('validates optional transport field on job, tcp_open, udp_open, dns_lookup', () => {
    expect(
      validateMessage({
        type: 'job',
        jobId: 'j1',
        url: 'https://example.com/file.bin',
        rangeStart: 0,
        rangeEnd: 1023,
        transport: 'wifi'
      }).valid
    ).toBe(true)

    expect(
      validateMessage({
        type: 'tcp_open',
        connId: 'c1',
        host: '1.2.3.4',
        port: 6881,
        transport: 'ethernet'
      }).valid
    ).toBe(true)

    expect(validateMessage({ type: 'udp_open', sockId: 'u1', transport: 'wifi' }).valid).toBe(true)
    expect(
      validateMessage({ type: 'dns_lookup', reqId: 'd1', host: 'example.com', transport: 'wifi' })
        .valid
    ).toBe(true)

    expect(
      validateMessage({ type: 'udp_open', sockId: 'u1', transport: 'invalid' }).valid
    ).toBe(false)
  })

  test('PhoneBridge.verifyTransport distinguishes separate WANs from shared-router phone Wi-Fi', () => {
    const bridge = new PhoneBridge({ desktopPublicIp: '203.0.113.5' })

    const sharedRouterCaps: CapabilitiesMessage = {
      type: 'capabilities',
      cellularAvailable: true,
      publicIpCellular: '198.51.100.10',
      publicIpWifi: '203.0.113.5',
      transports: [
        {
          transport: 'cellular',
          available: true,
          validated: true,
          metered: true,
          publicIp: '198.51.100.10'
        },
        {
          transport: 'wifi',
          available: true,
          validated: true,
          metered: false,
          publicIp: '203.0.113.5'
        }
      ]
    }

    expect(bridge.verifyTransport(sharedRouterCaps, 'cellular')).toEqual({ verified: true })
    const sameWan = bridge.verifyTransport(sharedRouterCaps, 'wifi')
    expect(sameWan.verified).toBe(false)
    expect(sameWan.reason).toContain('same public IP')

    const separateWifiCaps: CapabilitiesMessage = {
      ...sharedRouterCaps,
      publicIpWifi: '192.0.2.88',
      transports: [
        sharedRouterCaps.transports![0],
        {
          transport: 'wifi',
          available: true,
          validated: true,
          metered: false,
          publicIp: '192.0.2.88'
        }
      ]
    }
    expect(bridge.verifyTransport(separateWifiCaps, 'wifi')).toEqual({ verified: true })
  })
})
