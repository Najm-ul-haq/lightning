import { expect, test } from '@playwright/test'
import { createHash, createHmac, randomUUID } from 'node:crypto'
import { mkdtemp, open, readFile, rm, writeFile } from 'node:fs/promises'
import { createWriteStream } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import WebSocket from 'ws'
import { PairingServer } from '../src/main/pairing/pairingServer'
import { PhoneBridge, phoneTransportNetworkId } from '../src/main/download/phone/phoneBridge'
import {
  decodeBinaryFrame,
  encodeBinaryFrame,
  PROTOCOL_VERSION,
  type PhoneTransportKind
} from '../src/shared/protocol'

interface MultiTransportMock {
  ws: WebSocket
  deviceId: string
  observedJobTransports: string[]
  observedTcpTransports: string[]
  observedUdpTransports: string[]
  observedDnsTransports: string[]
  sendCapabilities: (caps: {
    cellularIp?: string | null
    wifiIp?: string | null
    cellularAvailable?: boolean
    wifiAvailable?: boolean
  }) => void
  close: () => Promise<void>
}

async function connectMultiTransportMock(
  server: PairingServer,
  payload: Uint8Array,
  opts: {
    cellularIp?: string | null
    wifiIp?: string | null
    cellularAvailable?: boolean
    wifiAvailable?: boolean
    failTransport?: PhoneTransportKind
  } = {}
): Promise<MultiTransportMock> {
  const session = server.startPairingSession(60_000)
  const deviceId = `phone-${randomUUID().slice(0, 8)}`
  const ws = new WebSocket(`wss://127.0.0.1:${server.getPort()}/phone`, {
    rejectUnauthorized: false
  })

  const observedJobTransports: string[] = []
  const observedTcpTransports: string[] = []
  const observedUdpTransports: string[] = []
  const observedDnsTransports: string[] = []

  const sendCapabilities = (caps: {
    cellularIp?: string | null
    wifiIp?: string | null
    cellularAvailable?: boolean
    wifiAvailable?: boolean
  }): void => {
    const cellAvail = caps.cellularAvailable ?? true
    const wifiAvail = caps.wifiAvailable ?? true
    ws.send(
      JSON.stringify({
        type: 'capabilities',
        cellularAvailable: cellAvail,
        publicIpCellular: caps.cellularIp ?? null,
        publicIpWifi: caps.wifiIp ?? null,
        transports: [
          {
            transport: 'cellular',
            available: cellAvail,
            validated: cellAvail && Boolean(caps.cellularIp),
            metered: true,
            publicIp: caps.cellularIp ?? null
          },
          {
            transport: 'wifi',
            available: wifiAvail,
            validated: wifiAvail && Boolean(caps.wifiIp),
            metered: false,
            publicIp: caps.wifiIp ?? null
          }
        ]
      })
    )
  }

  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => {
      ws.send(
        JSON.stringify({
          type: 'hello',
          version: PROTOCOL_VERSION,
          deviceId,
          deviceName: 'Pixel MultiWAN',
          token: session.token
        })
      )
    })

    ws.on('message', (raw) => {
      if (Buffer.isBuffer(raw) && raw.length >= 4) {
        const decoded = decodeBinaryFrame(raw)
        if (decoded && decoded.header.type === 'tcp_data') {
          ws.send(
            encodeBinaryFrame(
              { type: 'tcp_data', connId: decoded.header.connId, length: decoded.payload.byteLength },
              decoded.payload
            )
          )
          return
        }
        if (decoded && decoded.header.type === 'udp_data') {
          ws.send(
            encodeBinaryFrame(
              {
                type: 'udp_data',
                sockId: decoded.header.sockId,
                host: decoded.header.host,
                port: decoded.header.port,
                length: decoded.payload.byteLength
              },
              decoded.payload
            )
          )
          return
        }
      }

      const msg = JSON.parse(raw.toString('utf8')) as Record<string, unknown>
      if (msg['type'] === 'auth_success') {
        sendCapabilities({
          cellularAvailable: opts.cellularAvailable ?? true,
          wifiAvailable: opts.wifiAvailable ?? true,
          cellularIp: opts.cellularIp === undefined ? '198.51.100.10' : opts.cellularIp,
          wifiIp: opts.wifiIp === undefined ? '192.0.2.88' : opts.wifiIp
        })
        resolve()
      } else if (msg['type'] === 'auth_challenge') {
        const nonce = String(msg['nonce'])
        const hmac = createHmac('sha256', 'secret').update(nonce).digest('hex')
        ws.send(JSON.stringify({ type: 'auth_response', deviceId, hmac }))
      } else if (msg['type'] === 'job') {
        const transport = (msg['transport'] as string | undefined) ?? 'cellular'
        observedJobTransports.push(transport)
        const jobId = String(msg['jobId'])
        if (opts.failTransport === transport) {
          ws.send(
            JSON.stringify({
              type: 'error',
              jobId,
              code: 'NO_TRANSPORT',
              message: `Transport ${transport} failed`
            })
          )
          return
        }
        const start = Number(msg['rangeStart'])
        const end = msg['rangeEnd'] === null ? payload.length - 1 : Number(msg['rangeEnd'])
        const slice = payload.subarray(start, end + 1)
        const frame = encodeBinaryFrame(
          { type: 'data_header', jobId, offset: start, length: slice.byteLength },
          slice
        )
        ws.send(frame)
        ws.send(JSON.stringify({ type: 'complete', jobId, bytesDownloaded: slice.byteLength }))
      } else if (msg['type'] === 'tcp_open') {
        observedTcpTransports.push((msg['transport'] as string | undefined) ?? 'cellular')
        ws.send(
          JSON.stringify({
            type: 'tcp_opened',
            connId: msg['connId'],
            remoteAddress: '93.184.216.34',
            remotePort: msg['port']
          })
        )
      } else if (msg['type'] === 'udp_open') {
        observedUdpTransports.push((msg['transport'] as string | undefined) ?? 'cellular')
        ws.send(JSON.stringify({ type: 'udp_opened', sockId: msg['sockId'], port: 42000 }))
      } else if (msg['type'] === 'dns_lookup') {
        observedDnsTransports.push((msg['transport'] as string | undefined) ?? 'cellular')
        ws.send(
          JSON.stringify({ type: 'dns_result', reqId: msg['reqId'], address: '198.51.100.55' })
        )
      }
    })
    ws.once('error', reject)
  })

  await new Promise((r) => setTimeout(r, 60))
  return {
    ws,
    deviceId,
    observedJobTransports,
    observedTcpTransports,
    observedUdpTransports,
    observedDnsTransports,
    sendCapabilities,
    close: () =>
      new Promise<void>((resolve) => {
        if (ws.readyState === WebSocket.CLOSED) return resolve()
        ws.once('close', () => resolve())
        ws.close()
      })
  }
}

test.describe('Stage 3: Desktop Multi-Transport Integration', () => {
  test('routes HTTP blocks simultaneously over phone cellular and separate-WAN phone Wi-Fi with exact SHA-256 & separate counters', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lightning-s3-http-'))
    const filePath = join(dir, 'sample.bin')
    const payload = Buffer.alloc(128 * 1024)
    for (let i = 0; i < payload.length; i++) payload[i] = (i * 31) & 0xff
    await writeFile(filePath, Buffer.alloc(payload.length))

    const server = new PairingServer({ useTls: true, allowLoopback: true })
    await server.start()
    const bridge = new PhoneBridge({ server, desktopPublicIp: '203.0.113.5' })
    const phone = await connectMultiTransportMock(server, payload, {
      cellularIp: '198.51.100.10',
      wifiIp: '192.0.2.88'
    })

    try {
      const cellNetId = phoneTransportNetworkId(phone.deviceId, 'cellular')
      const wifiNetId = phoneTransportNetworkId(phone.deviceId, 'wifi')
      expect(cellNetId).toBe(phone.deviceId)
      expect(wifiNetId).toBe(`${phone.deviceId}:wifi`)

      expect(bridge.getVerifiedExtraTransports(phone.deviceId)).toEqual(['wifi'])
      expect(bridge.getTransportState(cellNetId).verified).toBe(true)
      expect(bridge.getTransportState(wifiNetId).verified).toBe(true)

      await Promise.all([
        bridge.fetchBlock({
          url: 'https://example.com/sample.bin',
          rangeStart: 0,
          rangeEnd: 64 * 1024 - 1,
          networkId: cellNetId,
          blockIndex: 0,
          signal: new AbortController().signal,
          createDestination: () => createWriteStream(filePath, { flags: 'r+', start: 0 }),
          throttle: () => 0,
          onNetworkProgress: () => {},
          onProgress: () => {}
        }),
        bridge.fetchBlock({
          url: 'https://example.com/sample.bin',
          rangeStart: 64 * 1024,
          rangeEnd: 128 * 1024 - 1,
          networkId: wifiNetId,
          blockIndex: 1,
          signal: new AbortController().signal,
          createDestination: () => createWriteStream(filePath, { flags: 'r+', start: 64 * 1024 }),
          throttle: () => 0,
          onNetworkProgress: () => {},
          onProgress: () => {}
        })
      ])

      expect(phone.observedJobTransports.sort()).toEqual(['cellular', 'wifi'])
      const usage = bridge.getUsage()
      expect(usage[cellNetId]).toBe(64 * 1024)
      expect(usage[wifiNetId]).toBe(64 * 1024)

      const written = await readFile(filePath)
      const expectedSha = createHash('sha256').update(payload).digest('hex')
      const actualSha = createHash('sha256').update(written).digest('hex')
      expect(actualSha).toBe(expectedSha)
    } finally {
      await phone.close()
      await server.stop()
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('rejects same-WAN phone Wi-Fi and never silently falls back to cellular', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lightning-s3-samewan-'))
    const filePath = join(dir, 'file.bin')
    await writeFile(filePath, Buffer.alloc(1024))

    const server = new PairingServer({ useTls: true, allowLoopback: true })
    await server.start()
    const bridge = new PhoneBridge({ server, desktopPublicIp: '203.0.113.5' })
    const phone = await connectMultiTransportMock(server, Buffer.alloc(1024), {
      cellularIp: '198.51.100.10',
      wifiIp: '203.0.113.5' // Same public IP as desktop!
    })

    try {
      expect(bridge.getVerifiedExtraTransports(phone.deviceId)).toEqual([])
      const wifiNetId = phoneTransportNetworkId(phone.deviceId, 'wifi')
      const state = bridge.getTransportState(wifiNetId)
      expect(state.verified).toBe(false)
      expect(state.reason).toContain('same public IP')

      const h = await open(filePath, 'r+')
      await h.close()

      await expect(
        bridge.fetchBlock({
          url: 'https://example.com/file.bin',
          rangeStart: 0,
          rangeEnd: 1023,
          networkId: wifiNetId,
          blockIndex: 0,
          signal: new AbortController().signal,
          createDestination: () => createWriteStream(filePath, { flags: 'r+', start: 0 }),
          throttle: () => 0,
          onNetworkProgress: () => {},
          onProgress: () => {}
        })
      ).rejects.toThrow(/ineligible/i)

      // Must NEVER silently dispatch over cellular when wifi was requested
      expect(phone.observedJobTransports).toEqual([])
    } finally {
      await phone.close()
      await server.stop()
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('routes BitTorrent TCP/UDP/DNS over phone Wi-Fi and isolates transport loss without dropping cellular', async () => {
    const server = new PairingServer({ useTls: true, allowLoopback: true })
    await server.start()
    const bridge = new PhoneBridge({ server, desktopPublicIp: '203.0.113.5' })
    const phone = await connectMultiTransportMock(server, Buffer.alloc(1024), {
      cellularIp: '198.51.100.10',
      wifiIp: '192.0.2.88'
    })

    try {
      const cellNetId = phoneTransportNetworkId(phone.deviceId, 'cellular')
      const wifiNetId = phoneTransportNetworkId(phone.deviceId, 'wifi')

      const cellSock = bridge.tunnel.openTcpSocket(cellNetId, '93.184.216.34', 6881)
      const wifiSock = bridge.tunnel.openTcpSocket(wifiNetId, '93.184.216.34', 6882)
      const wifiErrors: Error[] = []
      wifiSock.on('error', (e) => wifiErrors.push(e))

      await Promise.all([
        new Promise<void>((r) => cellSock.once('connect', r)),
        new Promise<void>((r) => wifiSock.once('connect', r))
      ])

      const dnsIp = await bridge.tunnel.lookupDns(wifiNetId, 'router.bittorrent.com')
      expect(dnsIp).toBe('198.51.100.55')

      const udp = bridge.tunnel.openUdpSocket(wifiNetId)
      await new Promise<void>((r) => udp.bind(0, r))

      expect(phone.observedTcpTransports.sort()).toEqual(['cellular', 'wifi'])
      expect(phone.observedUdpTransports).toEqual(['wifi'])
      expect(phone.observedDnsTransports).toEqual(['wifi'])

      // Simulate phone Wi-Fi dropping onto the same WAN as desktop (or losing internet)
      const wifiClosed = new Promise<void>((r) => wifiSock.once('close', r))
      phone.sendCapabilities({
        cellularAvailable: true,
        wifiAvailable: false,
        cellularIp: '198.51.100.10',
        wifiIp: null
      })
      await wifiClosed

      expect(wifiSock.destroyed).toBe(true)
      expect(wifiErrors.length).toBeGreaterThan(0)
      // Cellular TCP tunnel must stay completely alive!
      expect(cellSock.destroyed).toBe(false)

      const cellReply = await new Promise<Buffer>((r) => {
        cellSock.once('data', r)
        cellSock.write(Buffer.from('still-alive-on-cellular'))
      })
      expect(cellReply.toString('utf8')).toBe('still-alive-on-cellular')
      cellSock.destroy()
      udp.close()
    } finally {
      await phone.close()
      await server.stop()
    }
  })
})
