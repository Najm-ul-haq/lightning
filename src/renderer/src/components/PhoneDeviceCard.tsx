import type { NetworkPreferences, PhoneDeviceInfo, PhoneTransportStatusInfo } from '@shared/types'
import {
  AlertTriangle,
  CheckCircle2,
  RotateCcw,
  Smartphone,
  Trash2,
  Wifi
} from 'lucide-react'
import { useState } from 'react'
import { useAppStore } from '../store/useAppStore'
import { formatBytes, formatSpeed } from '../utils/format'
import { Badge } from './ui/badge'
import { Button } from './ui/button'
import { Input } from './ui/input'
import { Tooltip, TooltipContent, TooltipTrigger } from './ui/tooltip'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle
} from './ui/alert-dialog'

const GB = 1024 ** 3

function transportTitle(transport: PhoneTransportStatusInfo['transport']): string {
  switch (transport) {
    case 'wifi':
      return 'Phone Wi-Fi'
    case 'ethernet':
      return 'Phone Ethernet'
    default:
      return 'Phone Cellular'
  }
}

export function PhoneDeviceCard({
  device,
  usageByNetwork,
  preferences,
  onRevoke,
  onResetUsage,
  onSetLimit
}: {
  device: PhoneDeviceInfo
  usageByNetwork: Record<string, number>
  preferences: NetworkPreferences
  onRevoke: () => void
  onResetUsage: (networkId: string) => void
  onSetLimit: (networkId: string, limitBytes?: number) => void
}): React.JSX.Element {
  const speedUnit = useAppStore((s) => s.speedUnit)
  const downloads = useAppStore((s) => s.downloads)
  const [showRevokeConfirm, setShowRevokeConfirm] = useState(false)
  const cellularLimit = preferences[device.deviceId]?.dataLimit
  const [showLimitInput, setShowLimitInput] = useState(cellularLimit !== undefined)
  const [limitText, setLimitText] = useState(() =>
    cellularLimit !== undefined ? String(Number((cellularLimit / GB).toFixed(1))) : '5'
  )

  const usedBytes = usageByNetwork[device.deviceId] ?? 0
  const isLimitReached = cellularLimit !== undefined && usedBytes >= cellularLimit
  const usagePercent =
    cellularLimit !== undefined && cellularLimit > 0
      ? Math.min(100, (usedBytes / cellularLimit) * 100)
      : 0

  const transports: PhoneTransportStatusInfo[] =
    device.transports && device.transports.length > 0
      ? device.transports
      : [
          {
            transport: 'cellular',
            networkId: device.deviceId,
            available: device.connected,
            verified: device.verifiedCellular,
            reason: device.verificationReason,
            publicIp: device.cellularIp
          }
        ]

  // Live speed per phone transport networkId from active downloads
  const liveSpeeds = new Map<string, number>()
  for (const dl of Object.values(downloads)) {
    if (dl.status !== 'downloading') continue
    for (const net of dl.networks) {
      liveSpeeds.set(net.id, (liveSpeeds.get(net.id) ?? 0) + net.speedBytesPerSec)
    }
  }

  const handleLimitChange = (valStr: string): void => {
    setLimitText(valStr)
    const num = Number(valStr)
    if (!isNaN(num) && num > 0) {
      onSetLimit(device.deviceId, Math.round(num * GB))
    }
  }

  const handleToggleLimit = (): void => {
    if (showLimitInput) {
      setShowLimitInput(false)
      onSetLimit(device.deviceId, undefined)
    } else {
      setShowLimitInput(true)
      const num = Number(limitText)
      onSetLimit(device.deviceId, isNaN(num) || num <= 0 ? 5 * GB : Math.round(num * GB))
    }
  }

  return (
    <div className="flex flex-col gap-3 rounded-xl border border-border bg-card p-4 transition-all">
      {/* Top Header: Device Name, Status, Badges, Revoke */}
      <div className="flex items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2.5">
          <div className="relative flex size-9 shrink-0 items-center justify-center rounded-lg bg-[var(--color-phone-bg)] text-[var(--color-phone-text)]">
            <Smartphone className="size-5" />
            <span
              className={`absolute -right-0.5 -bottom-0.5 size-2.5 rounded-full border-2 border-background ${
                device.connected ? 'bg-emerald-500' : 'bg-muted-foreground/40'
              }`}
            />
          </div>

          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <span className="truncate text-[14px] font-semibold text-foreground">
                {device.name}
              </span>
              <span className="font-mono text-[11px] text-muted-foreground">
                {device.connected ? 'Connected' : 'Offline'}
              </span>
            </div>

            <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
              {device.verifiedCellular ? (
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <Badge
                        variant="secondary"
                        className="h-4.5 gap-1 bg-emerald-500/10 px-1.5 text-[10.5px] text-emerald-600 dark:text-emerald-400"
                      >
                        <CheckCircle2 className="size-3" />
                        Cellular verified
                      </Badge>
                    }
                  />
                  <TooltipContent className="font-mono text-[11px]">
                    Cellular IP: {device.cellularIp ?? 'Unknown'}
                    <br />
                    Wi-Fi IP: {device.wifiIp ?? 'Unknown'}
                  </TooltipContent>
                </Tooltip>
              ) : (
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <Badge
                        variant="secondary"
                        className="h-4.5 gap-1 bg-amber-500/10 px-1.5 text-[10.5px] text-amber-600 dark:text-amber-400"
                      >
                        <AlertTriangle className="size-3" />
                        Cellular unverified
                      </Badge>
                    }
                  />
                  <TooltipContent className="text-[11.5px]">
                    {device.verificationReason ?? 'Awaiting verification from phone'}
                  </TooltipContent>
                </Tooltip>
              )}
            </div>
          </div>
        </div>

        {/* Action: Revoke Device */}
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                className="text-muted-foreground hover:text-destructive"
                onClick={() => setShowRevokeConfirm(true)}
              >
                <Trash2 className="size-4" />
              </Button>
            }
          />
          <TooltipContent>Unpair device</TooltipContent>
        </Tooltip>
      </div>

      {/* Independent Transport Rows (Cellular, Phone Wi-Fi, Phone Ethernet) */}
      <div className="flex flex-col gap-2">
        {transports.map((t) => {
          const tSpeed = liveSpeeds.get(t.networkId) ?? (t.transport === 'cellular' ? device.speedBytesPerSec : 0)
          const tUsed = usageByNetwork[t.networkId] ?? 0
          const tLimit = preferences[t.networkId]?.dataLimit
          const tRemaining = tLimit !== undefined ? Math.max(0, tLimit - tUsed) : undefined
          return (
            <div
              key={t.networkId}
              className="flex flex-col gap-1.5 rounded-lg border border-border/60 bg-muted/30 px-3 py-2 font-mono text-[11.5px]"
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 min-w-0">
                  {t.transport === 'wifi' ? (
                    <Wifi className="size-3.5 shrink-0 text-muted-foreground" />
                  ) : (
                    <Smartphone className="size-3.5 shrink-0 text-muted-foreground" />
                  )}
                  <span className="font-sans text-[12.5px] font-medium text-foreground">
                    {transportTitle(t.transport)}
                  </span>
                  {!device.connected ? (
                    <Badge variant="secondary" className="h-4 px-1.5 text-[10px] text-muted-foreground">
                      Offline
                    </Badge>
                  ) : t.sameWan ? (
                    <Badge
                      variant="secondary"
                      className="h-4 gap-1 bg-amber-500/10 px-1.5 text-[10px] text-amber-600 dark:text-amber-400"
                    >
                      <AlertTriangle className="size-2.5" />
                      Same WAN · Rejected
                    </Badge>
                  ) : t.verified ? (
                    <Badge
                      variant="secondary"
                      className="h-4 gap-1 bg-emerald-500/10 px-1.5 text-[10px] text-emerald-600 dark:text-emerald-400"
                    >
                      <CheckCircle2 className="size-2.5" />
                      Validated
                    </Badge>
                  ) : (
                    <Badge
                      variant="secondary"
                      className="h-4 gap-1 bg-muted px-1.5 text-[10px] text-muted-foreground"
                    >
                      {t.available ? 'Unverified' : 'Unavailable'}
                    </Badge>
                  )}
                </div>
                <div className="flex items-center gap-3 shrink-0 tabular-nums">
                  <span className={tSpeed > 0 ? 'font-semibold text-[var(--color-phone)]' : 'text-muted-foreground'}>
                    {device.connected && tSpeed > 0 ? formatSpeed(tSpeed, speedUnit) : 'Idle'}
                  </span>
                  <span className="text-foreground">
                    {formatBytes(tUsed)}
                    {tRemaining !== undefined ? ` (${formatBytes(tRemaining)} left)` : ''}
                  </span>
                  {tUsed > 0 && (
                    <Tooltip>
                      <TooltipTrigger
                        render={
                          <button
                            type="button"
                            onClick={() => onResetUsage(t.networkId)}
                            aria-label={`Reset ${transportTitle(t.transport)} usage`}
                            className="cursor-pointer text-muted-foreground hover:text-foreground"
                          >
                            <RotateCcw className="size-3" />
                          </button>
                        }
                      />
                      <TooltipContent>Reset usage counter</TooltipContent>
                    </Tooltip>
                  )}
                </div>
              </div>
              {device.connected && t.sameWan && (
                <div className="font-sans text-[11px] text-amber-600 dark:text-amber-400">
                  Phone Wi-Fi shares the same WAN/public IP as your PC Wi-Fi, so it cannot add independent bandwidth.
                </div>
              )}
              {device.connected && !t.verified && !t.sameWan && t.reason && (
                <div className="font-sans text-[11px] text-muted-foreground">{t.reason}</div>
              )}
            </div>
          )
        })}
      </div>

      {/* Data Limit Configuration & Progress */}
      <div className="flex flex-col gap-2 pt-1">
        <div className="flex items-center justify-between text-[12px]">
          <span className="text-[var(--text-secondary)]">Cellular data cap</span>
          <button
            type="button"
            onClick={handleToggleLimit}
            className="cursor-pointer font-mono text-[11px] text-primary hover:underline"
          >
            {showLimitInput ? 'Remove limit' : 'Set limit'}
          </button>
        </div>

        {showLimitInput && (
          <div className="flex flex-col gap-2">
            <div className="flex items-center gap-2">
              <Input
                type="text"
                inputMode="decimal"
                value={limitText}
                onChange={(e) => handleLimitChange(e.target.value)}
                className="h-7 w-20 text-right font-mono text-[12px] tabular-nums"
              />
              <span className="font-mono text-[12px] text-muted-foreground">GB</span>
            </div>

            {/* Usage Bar */}
            <div className="flex flex-col gap-1">
              <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
                <div
                  className="h-full rounded-full transition-all"
                  style={{
                    width: `${usagePercent}%`,
                    background: isLimitReached ? 'var(--color-danger)' : 'var(--color-phone)'
                  }}
                />
              </div>
              <div className="flex justify-between font-mono text-[10.5px]">
                <span
                  className={
                    isLimitReached ? 'font-semibold text-[var(--color-danger)]' : 'text-muted-foreground'
                  }
                >
                  {isLimitReached ? 'Data limit reached' : `${usagePercent.toFixed(0)}% used`}
                </span>
                <span className="text-muted-foreground">
                  {formatBytes(usedBytes)} of {cellularLimit ? formatBytes(cellularLimit) : '—'}
                </span>
              </div>
            </div>
          </div>
        )}
      </div>

      {/* Revoke Confirmation Dialog */}
      <AlertDialog open={showRevokeConfirm} onOpenChange={setShowRevokeConfirm}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Unpair {device.name}?</AlertDialogTitle>
            <AlertDialogDescription>
              This phone will be disconnected and will not be used for mobile data downloads until
              you pair it again with a new QR code.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
              onClick={() => {
                onRevoke()
                setShowRevokeConfirm(false)
              }}
            >
              Unpair
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}
