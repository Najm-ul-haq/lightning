declare module 'ws' {
  import { EventEmitter } from 'node:events'
  import { IncomingMessage, Server as HttpServer } from 'node:http'
  import { Server as HttpsServer } from 'node:https'
  import { Duplex } from 'node:net'
  import { URL } from 'node:url'

  export type RawData = Buffer | ArrayBuffer | Buffer[]

  export interface ClientOptions {
    ca?: string | Buffer | (string | Buffer)[]
    rejectUnauthorized?: boolean
    [key: string]: unknown
  }

  export interface WebSocketServerOptions {
    host?: string
    port?: number
    server?: HttpServer | HttpsServer
    noServer?: boolean
    clientTracking?: boolean
    maxPayload?: number
    verifyClient?: (
      info: { origin: string; secure: boolean; req: IncomingMessage },
      cb: (res: boolean, code?: number, message?: string) => void
    ) => void
  }

  export class WebSocket extends EventEmitter {
    static readonly CONNECTING: 0
    static readonly OPEN: 1
    static readonly CLOSING: 2
    static readonly CLOSED: 3

    constructor(address: string | URL, options?: ClientOptions)

    readonly readyState: number
    readonly bufferedAmount: number

    send(data: string | Buffer | Uint8Array, cb?: (err?: Error) => void): void
    close(code?: number, data?: string): void
    terminate(): void
    ping(data?: unknown, mask?: boolean, cb?: (err?: Error) => void): void
    pong(data?: unknown, mask?: boolean, cb?: (err?: Error) => void): void

    on(event: 'close', listener: (code: number, reason: Buffer) => void): this
    on(event: 'error', listener: (err: Error) => void): this
    on(event: 'message', listener: (data: RawData, isBinary: boolean) => void): this
    on(event: 'open', listener: () => void): this
    on(event: 'upgrade', listener: (response: IncomingMessage) => void): this
    on(event: 'ping' | 'pong', listener: (data: Buffer) => void): this
    on(event: string | symbol, listener: (...args: unknown[]) => void): this
  }

  export class WebSocketServer extends EventEmitter {
    constructor(options?: WebSocketServerOptions, callback?: () => void)
    readonly clients: Set<WebSocket>
    close(cb?: (err?: Error) => void): void
    handleUpgrade(
      request: IncomingMessage,
      socket: Duplex,
      upgradeHead: Buffer,
      callback: (client: WebSocket, request: IncomingMessage) => void
    ): void

    on(event: 'connection', listener: (socket: WebSocket, request: IncomingMessage) => void): this
    on(event: 'error', listener: (error: Error) => void): this
    on(event: 'close', listener: () => void): this
    on(event: 'listening', listener: () => void): this
    on(event: string | symbol, listener: (...args: unknown[]) => void): this
  }

  export default WebSocket
}
