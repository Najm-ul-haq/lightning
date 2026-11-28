#!/usr/bin/env node
import http from 'node:http'
import https from 'node:https'
import readline from 'node:readline'
import crypto from 'node:crypto'
import WebSocket from 'ws'
import {
  encodeDataFrame,
  PROTOCOL_VERSION,
  validateMessage,
  validateQrPayload,
  type DataFrameHeader,
  type JobMessage,
  type ProgressMessage
} from '../src/shared/protocol.ts'

async function getPayload(): Promise<string> {
  if (process.argv[2]) {
    return process.argv[2].trim()
  }

  // If piped into stdin or interactive
  if (!process.stdin.isTTY) {
    let input = ''
    for await (const chunk of process.stdin) {
      input += chunk
    }
    return input.trim()
  }

  // Interactive prompt
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
  return new Promise<string>((resolve) => {
    rl.question('Paste QR Pairing JSON payload:\n> ', (ans) => {
      rl.close()
      resolve(ans.trim())
    })
  })
}

async function fetchHttpRange(
  url: string,
  rangeStart: number,
  rangeEnd: number | null,
  signal: AbortSignal,
  onChunk: (chunk: Uint8Array) => Promise<void>
): Promise<void> {
  const parsed = new URL(url)
  const client = parsed.protocol === 'https:' ? https : http

  const rangeHeader = rangeEnd !== null ? `bytes=${rangeStart}-${rangeEnd}` : `bytes=${rangeStart}-`

  return new Promise<void>((resolve, reject) => {
    const req = client.get(
      url,
      {
        headers: { Range: rangeHeader },
        signal
      },
      async (res) => {
        if (res.statusCode !== 200 && res.statusCode !== 206) {
          reject(new Error(`HTTP status ${res.statusCode} for range fetch`))
          return
        }

        try {
          for await (const chunk of res) {
            if (signal.aborted) break
            await onChunk(chunk instanceof Uint8Array ? chunk : Buffer.from(chunk))
          }
          resolve()
        } catch (err) {
          reject(err)
        }
      }
    )

    req.on('error', (err) => {
      if (!signal.aborted) reject(err)
    })
  })
}

async function main(): Promise<void> {
  console.log('[SimPhone] Simulated Phone Client for Lightning Mobile Network')
  console.log('[SimPhone] Reading pairing payload...')

  const raw = await getPayload()
  if (!raw) {
    console.error('[SimPhone] Error: No pairing payload provided.')
    console.error('[SimPhone] Usage: npm run sim:phone -- \'<qr-payload-json>\'')
    process.exit(1)
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    console.error('[SimPhone] Error: Invalid JSON in pairing payload.')
    process.exit(1)
  }

  const payload = validateQrPayload(parsed)
  if (!payload) {
    console.error('[SimPhone] Error: Invalid QR pairing payload structure.')
    process.exit(1)
  }

  const deviceId = `sim-phone-${crypto.randomBytes(4).toString('hex')}`
  const deviceName = 'Simulated Android Phone (Dev)'
  const address = payload.addresses[0] ?? '127.0.0.1'
  const isTls = Boolean(payload.certFingerprint)
  const protocol = isTls ? 'wss:' : 'ws:'
  const wsUrl = `${protocol}//${address}:${payload.port}`

  console.log(`[SimPhone] Connecting to desktop at ${wsUrl}...`)

  const ws = new WebSocket(wsUrl, {
    rejectUnauthorized: false
  })

  const activeJobs = new Map<string, AbortController>()
  let totalCellularBytesFetched = 0

  ws.on('open', () => {
    console.log('[SimPhone] WebSocket connected. Sending hello with pairing token...')
    ws.send(
      JSON.stringify({
        type: 'hello',
        version: PROTOCOL_VERSION,
        deviceId,
        deviceName,
        token: payload.token
      })
    )
  })

  ws.on('message', async (data) => {
    let msgObj: unknown
    try {
      msgObj = JSON.parse(data.toString('utf8'))
    } catch {
      return
    }

    const validated = validateMessage(msgObj)
    if (!validated.valid) {
      console.warn('[SimPhone] Invalid message received from desktop:', validated.error)
      return
    }

    const msg = validated.message

    if (msg.type === 'auth_success') {
      console.log('[SimPhone] Pairing successful! Reporting cellular capabilities...')
      // Report distinct cellular and wifi IPs to satisfy cellular verification
      ws.send(
        JSON.stringify({
          type: 'capabilities',
          cellularAvailable: true,
          publicIpCellular: '198.51.100.42',
          publicIpWifi: '203.0.113.88'
        })
      )
      console.log('[SimPhone] Ready for download jobs.')
    } else if (msg.type === 'job') {
      const job = msg as JobMessage
      console.log(
        `[SimPhone] Received Job ${job.jobId}: Range [${job.rangeStart}-${job.rangeEnd ?? 'end'}] from ${job.url}`
      )

      const controller = new AbortController()
      activeJobs.set(job.jobId, controller)

      let jobBytesFetched = 0
      const startTime = Date.now()

      try {
        await fetchHttpRange(
          job.url,
          job.rangeStart,
          job.rangeEnd,
          controller.signal,
          async (chunk) => {
            if (controller.signal.aborted || ws.readyState !== WebSocket.OPEN) return

            jobBytesFetched += chunk.byteLength
            totalCellularBytesFetched += chunk.byteLength

            // Send binary framed data chunk
            const header: DataFrameHeader = {
              type: 'data_header',
              jobId: job.jobId,
              offset: job.rangeStart + jobBytesFetched - chunk.byteLength,
              length: chunk.byteLength
            }
            const frame = encodeDataFrame(header, chunk)
            ws.send(frame)

            // Send progress update with cellular bytes
            const elapsedSec = Math.max(0.1, (Date.now() - startTime) / 1000)
            const speed = Math.round(jobBytesFetched / elapsedSec)
            const progress: ProgressMessage = {
              type: 'progress',
              jobId: job.jobId,
              bytesDownloaded: jobBytesFetched,
              speedBytesPerSec: speed,
              cellularBytesFetched: totalCellularBytesFetched
            }
            ws.send(JSON.stringify(progress))
          }
        )

        console.log(`[SimPhone] Completed Job ${job.jobId} (${jobBytesFetched} bytes delivered).`)
      } catch (err: unknown) {
        if (!controller.signal.aborted) {
          console.error(`[SimPhone] Error downloading Job ${job.jobId}:`, err)
          ws.send(
            JSON.stringify({
              type: 'error',
              jobId: job.jobId,
              code: 'DOWNLOAD_FAILED',
              message: String(err)
            })
          )
        }
      } finally {
        activeJobs.delete(job.jobId)
      }
    } else if (msg.type === 'cancel') {
      console.log(`[SimPhone] Cancel request for Job ${msg.jobId} (reason: ${msg.reason ?? 'none'})`)
      const ctrl = activeJobs.get(msg.jobId)
      if (ctrl) {
        ctrl.abort()
        activeJobs.delete(msg.jobId)
      }
    }
  })

  ws.on('error', (err) => {
    console.error('[SimPhone] WebSocket error:', err.message)
  })

  ws.on('close', (code, reason) => {
    console.log(`[SimPhone] Connection closed (${code}): ${reason.toString()}`)
    process.exit(0)
  })
}

main().catch((err) => {
  console.error('[SimPhone] Unhandled error:', err)
  process.exit(1)
})
