import type { PhoneDeviceInfo } from '@shared/types'
import {
  AlertTriangle,
  CheckCircle2,
  RotateCcw,
  Smartphone,
  Trash2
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

export function PhoneDeviceCard({
  device,
  usedBytes,
  dataLimitBytes,
  onRevoke,
  onResetUsage,
  onSetLimit
}: {
  device: PhoneDeviceInfo
  usedBytes: number
  dataLimitBytes?: number
  onRevoke: () => void
  onResetUsage: () => void
  onSetLimit: (limitBytes?: number) => void
}): React.JSX.Element {
  const speedUnit = useAppStore((s) => s.speedUnit)
  const [showRevokeConfirm, setShowRevokeConfirm] = useState(false)
  const [showLimitInput, setShowLimitInput] = useState(dataLimitBytes !== undefined)
  const [limitText, setLimitText] = useState(() =>
    dataLimitBytes !== undefined ? String(Number((dataLimitBytes / GB).toFixed(1))) : '5'
  )

  const isLimitReached = dataLimitBytes !== undefined && usedBytes >= dataLimitBytes
  const usagePercent =
    dataLimitBytes !== undefined && dataLimitBytes > 0
      ? Math.min(100, (usedBytes / dataLimitBytes) * 100)
      : 0

  const handleLimitChange = (valStr: string): void => {
    setLimitText(valStr)
    const num = Number(valStr)
    if (!isNaN(num) && num > 0) {
      onSetLimit(Math.round(num * GB))
    }
  }

  const handleToggleLimit = (): void => {
    if (showLimitInput) {
      setShowLimitInput(false)
      onSetLimit(undefined)
    } else {
      setShowLimitInput(true)
      const num = Number(limitText)
      onSetLimit(isNaN(num) || num <= 0 ? 5 * GB : Math.round(num * GB))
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

      {/* Metrics Row: Speed, Usage */}
      <div className="grid grid-cols-2 gap-2 rounded-lg bg-muted/40 p-2.5 font-mono text-[12px]">
        <div>
          <span className="text-[11px] text-muted-foreground">Speed</span>
          <div className="font-semibold text-foreground">
            {device.connected && device.speedBytesPerSec > 0
              ? formatSpeed(device.speedBytesPerSec, speedUnit)
              : '—'}
          </div>
        </div>
        <div>
          <span className="text-[11px] text-muted-foreground">Downloaded</span>
          <div className="flex items-center gap-1.5 font-semibold text-foreground">
            <span>{formatBytes(usedBytes)}</span>
            {usedBytes > 0 && (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <button
                      type="button"
                      onClick={onResetUsage}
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
      </div>

      {/* Data Limit Configuration & Progress */}
      <div className="flex flex-col gap-2 pt-1">
        <div className="flex items-center justify-between text-[12px]">
          <span className="text-[var(--text-secondary)]">Data cap</span>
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
                  {formatBytes(usedBytes)} of {dataLimitBytes ? formatBytes(dataLimitBytes) : '—'}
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
