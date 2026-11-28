import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { promisify } from 'node:util'
import type { NetworkInterfaceDiagnostics, NetworkInterfaceInfo } from '../../shared/types'
import { connectRoute } from './deviceBinding'
import type { NetworkRoute } from './routes'

const execFileAsync = promisify(execFile)
const ROUTING_TIMEOUT_MS = 4000
const PROBE_TIMEOUT_MS = 2000
const PROBE_CACHE_TTL_MS = 30_000

const VIRTUAL_ADAPTER_PATTERN =
  /vethernet|hyper-v|vmware|vmnet|virtualbox|vboxnet|npcap\s*loopback|km-test\s*loopback|microsoft\s*wi-fi\s*direct|docker|virbr|\bveth\b|\bdummy\b/i

/**
 * Returns true for host-only, hypervisor, container, or loopback virtual adapters
 * that should not participate in internet downloads. Physical Wi-Fi, Ethernet,
 * and USB tethering (RNDIS / Apple Mobile Device) return false.
 */
export function isVirtualAdapter(name: string, description = ''): boolean {
  const combined = `${name} ${description}`.trim()
  if (!combined) return false
  if (/rndis|remote ndis|tether|apple mobile device/i.test(combined)) return false
  return VIRTUAL_ADAPTER_PATTERN.test(combined)
}

export interface AdapterRoutingInfo {
  hasGateway: boolean
  metric?: number
}

interface WindowsNetRouteRow {
  InterfaceAlias?: string
  NextHop?: string
  RouteMetric?: number
}

interface WindowsNetIfaceRow {
  InterfaceAlias?: string
  InterfaceMetric?: number
}

/**
 * Inspects Windows default routes (0.0.0.0/0, ::/0) and interface metrics.
 * Returns null if PowerShell is unavailable/restricted so callers can fall back safely.
 */
export async function getWindowsRoutingInfo(): Promise<Map<string, AdapterRoutingInfo> | null> {
  if (process.platform !== 'win32') return null
  try {
    const cmd = [
      '$routes = @(Get-NetRoute -AddressFamily IPv4,IPv6 -ErrorAction SilentlyContinue | Where-Object { $_.DestinationPrefix -eq "0.0.0.0/0" -or $_.DestinationPrefix -eq "::/0" } | Select-Object InterfaceAlias, NextHop, RouteMetric);',
      '$ifaces = @(Get-NetIPInterface -ErrorAction SilentlyContinue | Select-Object InterfaceAlias, InterfaceMetric);',
      '[PSCustomObject]@{ Routes = $routes; Interfaces = $ifaces } | ConvertTo-Json -Compress'
    ].join(' ')
    const { stdout } = await execFileAsync(
      'powershell.exe',
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', cmd],
      { windowsHide: true, timeout: ROUTING_TIMEOUT_MS, encoding: 'utf8' }
    )
    const parsed = JSON.parse(stdout.trim().replace(/^\uFEFF/, '')) as {
      Routes?: WindowsNetRouteRow | WindowsNetRouteRow[]
      Interfaces?: WindowsNetIfaceRow | WindowsNetIfaceRow[]
    }
    const routes = Array.isArray(parsed.Routes)
      ? parsed.Routes
      : parsed.Routes
        ? [parsed.Routes]
        : []
    const ifaces = Array.isArray(parsed.Interfaces)
      ? parsed.Interfaces
      : parsed.Interfaces
        ? [parsed.Interfaces]
        : []

    const map = new Map<string, AdapterRoutingInfo>()
    for (const row of ifaces) {
      if (!row.InterfaceAlias) continue
      const existing = map.get(row.InterfaceAlias)
      const metric = typeof row.InterfaceMetric === 'number' ? row.InterfaceMetric : undefined
      if (!existing) {
        map.set(row.InterfaceAlias, { hasGateway: false, metric })
      } else if (metric !== undefined && (existing.metric === undefined || metric < existing.metric)) {
        existing.metric = metric
      }
    }
    for (const row of routes) {
      if (!row.InterfaceAlias) continue
      const nextHop = row.NextHop?.trim()
      const validNextHop = Boolean(nextHop && nextHop !== '0.0.0.0' && nextHop !== '::')
      const entry = map.get(row.InterfaceAlias) ?? { hasGateway: false }
      if (validNextHop) entry.hasGateway = true
      map.set(row.InterfaceAlias, entry)
    }
    return map
  } catch {
    return null
  }
}

/**
 * Reads `/proc/net/route` on Linux to identify interfaces with an IPv4 default gateway (`00000000`).
 * Returns null off Linux or if `/proc/net/route` cannot be read.
 */
export async function getLinuxDefaultRouteDevices(
  routePath = '/proc/net/route'
): Promise<Set<string> | null> {
  if (process.platform !== 'linux' && routePath === '/proc/net/route') return null
  try {
    const content = await readFile(routePath, 'utf8')
    const lines = content.trim().split(/\r?\n/).slice(1)
    const devices = new Set<string>()
    for (const line of lines) {
      const cols = line.trim().split(/\s+/)
      if (cols.length < 4) continue
      const [iface, dest, , flagsHex] = cols
      const flags = parseInt(flagsHex, 16)
      // Destination 00000000 with RTF_UP (0x1) & RTF_GATEWAY (0x2)
      if (dest === '00000000' && (flags & 0x3) === 0x3) {
        devices.add(iface)
      }
    }
    return devices
  } catch {
    return null
  }
}

interface ProbeCacheEntry {
  reachable: boolean
  expiresAt: number
}

const probeCache = new Map<string, ProbeCacheEntry>()

export interface ProbeTarget {
  host: string
  port: number
  family: 4 | 6
}

const DEFAULT_PROBE_TARGETS: readonly ProbeTarget[] = [
  { host: '1.1.1.1', port: 443, family: 4 },
  { host: '8.8.8.8', port: 443, family: 4 },
  { host: '2606:4700:4700::1111', port: 443, family: 6 }
]

/**
 * Tests actual outbound internet reachability by opening a TCP handshake bound
 * strictly to `iface` via `connectRoute` (never falling back to the OS default route).
 */
export async function probeInterfaceInternet(
  iface: NetworkInterfaceInfo,
  options: { targets?: readonly ProbeTarget[]; timeoutMs?: number; bypassCache?: boolean } = {}
): Promise<boolean> {
  const addrKey = iface.addresses.map((a) => `${a.family}:${a.address}`).join(',')
  const cacheKey = `${iface.id}|${addrKey}`
  const now = Date.now()
  if (!options.bypassCache) {
    const cached = probeCache.get(cacheKey)
    if (cached && cached.expiresAt > now) return cached.reachable
  }

  const targets = options.targets ?? DEFAULT_PROBE_TARGETS
  const timeoutMs = options.timeoutMs ?? PROBE_TIMEOUT_MS
  const routes: NetworkRoute[] = []
  for (const t of targets) {
    const local = iface.addresses.find((a) => a.family === t.family)
    if (local) {
      routes.push({
        device: iface.device,
        localAddress: local.address,
        remoteAddress: t.host,
        family: t.family
      })
    }
  }
  if (routes.length === 0) return false

  const tryRoute = (route: NetworkRoute, port: number): Promise<boolean> =>
    new Promise((resolve) => {
      let settled = false
      const sock = connectRoute(route, port)
      const done = (ok: boolean): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        sock.destroy()
        resolve(ok)
      }
      const timer = setTimeout(() => done(false), timeoutMs)
      sock.once('connect', () => done(true))
      sock.once('error', () => done(false))
    })

  let reachable = false
  for (let i = 0; i < routes.length; i++) {
    const target = targets.find(
      (t) => t.host === routes[i].remoteAddress && t.family === routes[i].family
    )!
    if (await tryRoute(routes[i], target.port)) {
      reachable = true
      break
    }
  }

  probeCache.set(cacheKey, { reachable, expiresAt: Date.now() + PROBE_CACHE_TTL_MS })
  return reachable
}

export function clearProbeCache(): void {
  probeCache.clear()
}

export function buildInterfaceDiagnostics(input: {
  isVirtual: boolean
  hasGateway: boolean
  internetReachable?: boolean
  metric?: number
}): NetworkInterfaceDiagnostics {
  if (input.isVirtual) {
    return {
      hasGateway: input.hasGateway,
      isVirtual: true,
      internetReachable: false,
      metric: input.metric,
      ineligibleReason: 'Virtual / host-only adapter'
    }
  }
  if (!input.hasGateway) {
    return {
      hasGateway: false,
      isVirtual: false,
      internetReachable: false,
      metric: input.metric,
      ineligibleReason: 'No default gateway (LAN-only)'
    }
  }
  if (input.internetReachable === false) {
    return {
      hasGateway: true,
      isVirtual: false,
      internetReachable: false,
      metric: input.metric,
      ineligibleReason: 'No internet access'
    }
  }
  return {
    hasGateway: true,
    isVirtual: false,
    internetReachable: input.internetReachable,
    metric: input.metric
  }
}
