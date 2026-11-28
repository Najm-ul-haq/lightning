import { expect, test } from '@playwright/test'
import { createHmac, randomUUID } from 'node:crypto'
import dgram from 'node:dgram'
import net from 'node:net'
import WebSocket from 'ws'
import { PairingServer } from '../src/main/pairing/pairingServer'
import { PhoneBridge } from '../src/main/download/phone/phoneBridge'
import {
  decodeBinaryFrame,
  encodeBinaryFrame,
  PROTOCOL_VERSION,
  validateMessage
} from '../src/shared/protocol'

interface TunnelMockPhone {
  ws: WebSocket
  deviceId: string
  close: () => Promise<void>
}

async function connectMockTunnelPhone(
  server: PairingServer,
  deviceName = 'Test Phone'
): Promise<TunnelMockPhone> {
  const session = server.startPairingSession(60_000)
  const deviceId = `phone-${randomUUID().slice(0, 8)}`
  const ws = new WebSocket(`wss://127.0.0.1:${server.getPort()}/phone`, {
    rejectUnauthorized: false
  })

  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => {
      ws.send(
        JSON.stringify({
          type: 'hello',
          version: PROTOCOL_VERSION,
          deviceId,
          deviceName,
          token: session.token
        })
      )
    })
    ws.on('message', (raw) => {
      if (Buffer.isBuffer(raw) && raw.length >= 4) {
        const decoded = decodeBinaryFrame(raw)
        if (decoded && decoded.header.type === 'tcp_data') {
          // Echo TCP data back from mock remote server
          const echo = encodeBinaryFrame(
            { type: 'tcp_data', connId: decoded.header.connId, length: decoded.payload.byteLength },
            decoded.payload
          )
          ws.send(echo)
          return
        }
        if (decoded && decoded.header.type === 'udp_data') {
          // Echo UDP datagram back with sender info
          const echo = encodeBinaryFrame(
            {
              type: 'udp_data',
              sockId: decoded.header.sockId,
              host: decoded.header.host,
              port: decoded.header.port,
              length: decoded.payload.byteLength
            },
            decoded.payload
          )
          ws.send(echo)
          return
        }
      }

      const msg = JSON.parse(raw.toString('utf8')) as Record<string, unknown>
      if (msg['type'] === 'auth_success') {
        ws.send(
          JSON.stringify({
            type: 'capabilities',
            cellularAvailable: true,
            publicIpCellular: '198.51.100.77',
            publicIpWifi: '192.0.2.10'
          })
        )
        resolve()
      } else if (msg['type'] === 'auth_challenge') {
        const nonce = String(msg['nonce'])
        const hmac = createHmac('sha256', 'secret').update(nonce).digest('hex')
        ws.send(JSON.stringify({ type: 'auth_response', deviceId, hmac }))
      } else if (msg['type'] === 'tcp_open') {
        ws.send(
          JSON.stringify({
            type: 'tcp_opened',
            connId: msg['connId'],
            remoteAddress: '93.184.216.34',
            remotePort: msg['port']
          })
        )
      } else if (msg['type'] === 'udp_open') {
        ws.send(
          JSON.stringify({
            type: 'udp_opened',
            sockId: msg['sockId'],
            port: 41234,
            address: '0.0.0.0'
          })
        )
      } else if (msg['type'] === 'dns_lookup') {
        ws.send(
          JSON.stringify({
            type: 'dns_result',
            reqId: msg['reqId'],
            address: '198.51.100.99'
          })
        )
      }
    })
    ws.once('error', reject)
  })

  // Wait briefly for capabilities to register on desktop
  await new Promise((r) => setTimeout(r, 50))

  return {
    ws,
    deviceId,
    close: () =>
      new Promise<void>((resolve) => {
        if (ws.readyState === WebSocket.CLOSED) return resolve()
        ws.once('close', () => resolve())
        ws.close()
      })
  }
}

test.describe('Wireless Phone Tunnel for BitTorrent', () => {
  test('Protocol validates all TCP, UDP, and DNS tunnel messages & binary frames', () => {
    expect(
      validateMessage({ type: 'tcp_open', connId: 'c1', host: '1.2.3.4', port: 6881 }).valid
    ).toBe(true)
    expect(validateMessage({ type: 'tcp_open', connId: 'c1', host: '1.2.3.4', port: 0 }).valid).toBe(
      false
    )
    expect(validateMessage({ type: 'tcp_opened', connId: 'c1', remotePort: 6881 }).valid).toBe(true)
    expect(validateMessage({ type: 'tcp_close', connId: 'c1', reason: 'EOF' }).valid).toBe(true)
    expect(validateMessage({ type: 'udp_open', sockId: 'u1' }).valid).toBe(true)
    expect(validateMessage({ type: 'udp_opened', sockId: 'u1', port: 5000 }).valid).toBe(true)
    expect(validateMessage({ type: 'udp_close', sockId: 'u1' }).valid).toBe(true)
    expect(validateMessage({ type: 'dns_lookup', reqId: 'd1', host: 'tracker.example' }).valid).toBe(
      true
    )
    expect(validateMessage({ type: 'dns_result', reqId: 'd1', address: '1.2.3.4' }).valid).toBe(true)

    const tcpPayload = new Uint8Array([1, 2, 3, 4, 5])
    const tcpFrame = encodeBinaryFrame(
      { type: 'tcp_data', connId: 'c1', length: tcpPayload.byteLength },
      tcpPayload
    )
    const decodedTcp = decodeBinaryFrame(tcpFrame)
    expect(decodedTcp?.header.type).toBe('tcp_data')
    expect(Buffer.from(decodedTcp!.payload)).toEqual(Buffer.from(tcpPayload))

    const udpPayload = new Uint8Array([9, 8, 7])
    const udpFrame = encodeBinaryFrame(
      { type: 'udp_data', sockId: 'u1', host: '8.8.8.8', port: 6881, length: udpPayload.byteLength },
      udpPayload
    )
    const decodedUdp = decodeBinaryFrame(udpFrame)
    expect(decodedUdp?.header.type).toBe('udp_data')
    expect(Buffer.from(decodedUdp!.payload)).toEqual(Buffer.from(udpPayload))
  })

  test('PhoneTunnelSocket streams TCP over WSS and records cellular usage + enforces cap', async () => {
    const server = new PairingServer({ useTls: true, allowLoopback: true })
    await server.start()
    const bridge = new PhoneBridge({ server })
    const phone = await connectMockTunnelPhone(server)

    try {
      const sock = bridge.tunnel.openTcpSocket(phone.deviceId, '93.184.216.34', 6881)
      await new Promise<void>((resolve, reject) => {
        sock.once('connect', resolve)
        sock.once('error', reject)
      })

      const received = await new Promise<Buffer>((resolve, reject) => {
        sock.once('data', (chunk: Buffer) => resolve(chunk))
        sock.once('error', reject)
        sock.write(Buffer.from('bittorrent-handshake-test'))
      })

      expect(received.toString('utf8')).toBe('bittorrent-handshake-test')
      expect(bridge.getUsage()[phone.deviceId]).toBeGreaterThanOrEqual(50)

      // Enforce data cap
      bridge.setDataLimit(phone.deviceId, 1)
      expect(bridge.isLimitExceeded(phone.deviceId)).toBe(true)
      const errPromise = new Promise<Error>((resolve) => sock.once('error', resolve))
      sock.write(Buffer.from('over-cap'))
      const err = await errPromise
      expect(err.message).toContain('limit reached')
    } finally {
      await phone.close()
      await server.stop()
    }
  })

  test('PhoneUdpSocket & DNS lookup tunnel over WSS cleanly', async () => {
    const server = new PairingServer({ useTls: true, allowLoopback: true })
    await server.start()
    const bridge = new PhoneBridge({ server })
    const phone = await connectMockTunnelPhone(server)

    try {
      const ip = await bridge.tunnel.lookupDns(phone.deviceId, 'router.bittorrent.com')
      expect(ip).toBe('198.51.100.99')

      const udp = bridge.tunnel.openUdpSocket(phone.deviceId)
      await new Promise<void>((resolve) => udp.bind(0, resolve))
      expect(udp.address().port).toBe(41234)

      const pkt = await new Promise<{ msg: Buffer; host: string; port: number }>((resolve) => {
        udp.once('message', (msg: Buffer, rinfo: { address: string; port: number }) => {
          resolve({ msg, host: rinfo.address, port: rinfo.port })
        })
        udp.send(Buffer.from('d1:ad2:id20:01234567890123456789e1:q4:pinge'), 6881, '198.51.100.99')
      })

      expect(pkt.msg.toString('utf8')).toContain('ping')
      expect(pkt.host).toBe('198.51.100.99')
      expect(pkt.port).toBe(6881)
      udp.close()
    } finally {
      await phone.close()
      await server.stop()
    }
  })

  test('PhoneSocks5Relay rejects unauthenticated clients and relays authenticated UDP associate', async () => {
    const server = new PairingServer({ useTls: true, allowLoopback: true })
    await server.start()
    const bridge = new PhoneBridge({ server })
    const phone = await connectMockTunnelPhone(server)
    const proxy = await bridge.tunnel.createTorrentNetworkProxy(phone.deviceId)

    try {
      // Unauthenticated greeting (no username/password method 0x02) must be rejected
      const rejected = await new Promise<Buffer>((resolve) => {
        const c = net.connect(proxy.trackerProxyOpts.socksProxy.port, '127.0.0.1', () => {
          c.write(Buffer.from([0x05, 0x01, 0x00]))
        })
        c.once('data', (d) => {
          c.destroy()
          resolve(d)
        })
      })
      expect(rejected).toEqual(Buffer.from([0x05, 0xff]))

      // Authenticated UDP ASSOCIATE succeeds
      const { socksProxy } = proxy.trackerProxyOpts
      const control = net.connect(socksProxy.port, socksProxy.host)
      await new Promise<void>((r) => control.once('connect', r))
      control.write(Buffer.from([0x05, 0x01, 0x02]))
      const methodReply = await new Promise<Buffer>((r) => control.once('data', r))
      expect(methodReply).toEqual(Buffer.from([0x05, 0x02]))

      const userBuf = Buffer.from(socksProxy.userId)
      const passBuf = Buffer.from(socksProxy.password)
      control.write(
        Buffer.concat([
          Buffer.from([0x01, userBuf.length]),
          userBuf,
          Buffer.from([passBuf.length]),
          passBuf
        ])
      )
      const authReply = await new Promise<Buffer>((r) => control.once('data', r))
      expect(authReply).toEqual(Buffer.from([0x01, 0x00]))

      // Request UDP ASSOCIATE (0x03)
      control.write(Buffer.from([0x05, 0x03, 0x00, 0x01, 0, 0, 0, 0, 0, 0]))
      const assocReply = await new Promise<Buffer>((r) => control.once('data', r))
      expect(assocReply[1]).toBe(0x00)
      const relayPort = assocReply.readUInt16BE(8)
      expect(relayPort).toBeGreaterThan(0)

      const clientUdp = dgram.createSocket('udp4')
      await new Promise<void>((r) => clientUdp.bind(0, '127.0.0.1', r))
      const echoed = await new Promise<Buffer>((resolve) => {
        clientUdp.once('message', (msg) => resolve(msg))
        const socksUdpPkt = Buffer.concat([
          Buffer.from([0x00, 0x00, 0x00, 0x01, 203, 0, 113, 5]),
          Buffer.from([0x1a, 0xe1]), // port 6881
          Buffer.from('tracker-announce')
        ])
        clientUdp.send(socksUdpPkt, relayPort, '127.0.0.1')
      })
      expect(echoed.subarray(10).toString('utf8')).toBe('tracker-announce')
      clientUdp.close()
      control.destroy()
    } finally {
      proxy.cleanup()
      await phone.close()
      await server.stop()
    }
  })

  test('Disconnect mid-session closes all phone tunnel sockets cleanly', async () => {
    const server = new PairingServer({ useTls: true, allowLoopback: true })
    await server.start()
    const bridge = new PhoneBridge({ server })
    const phone = await connectMockTunnelPhone(server)

    try {
      const sock = bridge.tunnel.openTcpSocket(phone.deviceId, '93.184.216.34', 6881)
      const errors: Error[] = []
      sock.on('error', (err) => errors.push(err))
      await new Promise<void>((resolve) => sock.once('connect', resolve))
      const closed = new Promise<void>((resolve) => sock.once('close', resolve))
      await phone.close()
      await closed
      expect(sock.destroyed).toBe(true)
      expect(errors.length).toBeGreaterThan(0)
    } finally {
      await server.stop()
    }
  })
})
