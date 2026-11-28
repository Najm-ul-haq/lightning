import { BRAND } from '@shared/brand'
import type { PhoneSchedulerEntry } from '@shared/types'
import {
  Plus,
  Smartphone
} from 'lucide-react'
import { useState } from 'react'
import { useNetworkUsage } from '../hooks/useNetworks'
import { useAppStore } from '../store/useAppStore'
import { usePhoneStore } from '../store/usePhoneStore'
import { formatBytes } from '../utils/format'
import { Badge } from './ui/badge'
import { Button } from './ui/button'
import { Switch } from './ui/switch'
import { PhoneDeviceCard } from './PhoneDeviceCard'
import { PhonePairingDialog } from './PhonePairingDialog'

const sectionClass = 'flex flex-col gap-2.5 border-t-[0.5px] border-border py-4'
const headingClass = 'font-sans text-[14px] leading-none font-semibold text-foreground'
const hintClass = 'text-[12.5px] leading-snug text-[var(--text-secondary)]'

function formatTime(timestamp: number): string {
  const d = new Date(timestamp)
  return d.toTimeString().split(' ')[0]
}

function eventTypeBadge(type: PhoneSchedulerEntry['type']): React.JSX.Element {
  switch (type) {
    case 'block_completed':
      return (
        <Badge
          variant="secondary"
          className="h-4.5 bg-emerald-500/10 text-[10px] text-emerald-600 dark:text-emerald-400"
        >
          Completed
        </Badge>
      )
    case 'job_assigned':
      return (
        <Badge
          variant="secondary"
          className="h-4.5 bg-blue-500/10 text-[10px] text-blue-600 dark:text-blue-400"
        >
          Assigned
        </Badge>
      )
    case 'block_timeout':
      return (
        <Badge
          variant="secondary"
          className="h-4.5 bg-amber-500/10 text-[10px] text-amber-600 dark:text-amber-400"
        >
          Timeout
        </Badge>
      )
    case 'requeue_block':
      return (
        <Badge
          variant="secondary"
          className="h-4.5 bg-amber-500/10 text-[10px] text-amber-600 dark:text-amber-400"
        >
          Requeued
        </Badge>
      )
    case 'split':
      return (
        <Badge
          variant="secondary"
          className="h-4.5 bg-violet-500/10 text-[10px] text-violet-600 dark:text-violet-400"
        >
          Split
        </Badge>
      )
    case 'phone_disconnected':
      return (
        <Badge
          variant="secondary"
          className="h-4.5 bg-destructive/10 text-[10px] text-destructive"
        >
          Disconnected
        </Badge>
      )
    case 'limit_reached':
      return (
        <Badge
          variant="secondary"
          className="h-4.5 bg-destructive/10 text-[10px] text-destructive"
        >
          Cap reached
        </Badge>
      )
    case 'ineligible':
      return (
        <Badge
          variant="secondary"
          className="h-4.5 bg-muted text-[10px] text-muted-foreground"
        >
          Ineligible
        </Badge>
      )
    default:
      return (
        <Badge variant="outline" className="h-4.5 text-[10px]">
          {type}
        </Badge>
      )
  }
}

export function PhoneNetworkPage(): React.JSX.Element {
  const [pairingOpen, setPairingOpen] = useState(false)
  const [usageRevision, setUsageRevision] = useState(0)

  const devices = usePhoneStore((s) => s.devices)
  const phoneEnabled = usePhoneStore((s) => s.phoneEnabled)
  const setPhoneEnabled = usePhoneStore((s) => s.setPhoneEnabled)
  const activity = usePhoneStore((s) => s.activity)
  const revokeDevice = usePhoneStore((s) => s.revokeDevice)
  const resetUsage = usePhoneStore((s) => s.resetUsage)
  const setDataLimit = usePhoneStore((s) => s.setDataLimit)
  const preferences = useAppStore((s) => s.networkPreferences)
  const setNetworkPreference = useAppStore((s) => s.setNetworkPreference)
  const usage = useNetworkUsage(true, usageRevision)

  const handleSetLimit = (networkId: string, limitBytes?: number): void => {
    setNetworkPreference(networkId, { dataLimit: limitBytes })
    void setDataLimit(networkId, { limitBytes })
  }

  const handleResetUsage = async (networkId: string): Promise<void> => {
    await resetUsage(networkId)
    setUsageRevision((r) => r + 1)
  }

  return (
    <div className="flex flex-col gap-4">
      {/* Page Title & Master Toggle */}
      <div className="flex items-start justify-between gap-4 pb-1">
        <div className="flex flex-col gap-1">
          <div className="flex items-center gap-2">
            <h3 className="font-sans text-[18px] leading-none font-semibold text-foreground">
              Phone Network
            </h3>
            <Badge
              variant="secondary"
              className="bg-[var(--color-phone-bg)] text-[11px] text-[var(--color-phone-text)]"
            >
              Multi-Transport
            </Badge>
          </div>
          <p className="text-[12.5px] leading-snug text-[var(--text-secondary)]">
            Route download chunks or BitTorrent traffic through your phone’s independent cellular,
            Wi-Fi, or Ethernet connections over local Wi-Fi.
          </p>
        </div>

        <div className="flex items-center gap-2 pt-1">
          <span className="font-mono text-[12px] text-muted-foreground">
            {phoneEnabled ? 'Enabled' : 'Disabled'}
          </span>
          <Switch
            checked={phoneEnabled}
            onCheckedChange={(checked) => void setPhoneEnabled(checked)}
            aria-label="Toggle Phone Network"
          />
        </div>
      </div>

      {/* Paired Devices Section */}
      <section className={sectionClass}>
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <h4 className={headingClass}>Paired Phones</h4>
            <span className="font-mono text-[11px] text-muted-foreground">
              ({devices.length})
            </span>
          </div>

          <Button
            type="button"
            size="xs"
            onClick={() => setPairingOpen(true)}
            className="gap-1.5"
          >
            <Plus className="size-3.5" />
            Pair Phone
          </Button>
        </div>

        {devices.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-2.5 rounded-xl border border-dashed border-border py-8 text-center">
            <div className="flex size-10 items-center justify-center rounded-full bg-muted text-muted-foreground">
              <Smartphone className="size-5" />
            </div>
            <div className="flex flex-col gap-0.5">
              <span className="text-[13px] font-medium text-foreground">No phones paired</span>
              <span className="max-w-[280px] text-[12px] text-[var(--text-secondary)]">
                Scan a QR code from the {BRAND.name} Android app to start using mobile data.
              </span>
            </div>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => setPairingOpen(true)}
              className="mt-1"
            >
              Pair Phone
            </Button>
          </div>
        ) : (
          <div className="flex flex-col gap-3">
            {devices.map((device) => (
              <PhoneDeviceCard
                key={device.deviceId}
                device={device}
                usageByNetwork={usage}
                preferences={preferences}
                onRevoke={() => void revokeDevice(device.deviceId)}
                onResetUsage={(networkId) => void handleResetUsage(networkId)}
                onSetLimit={(networkId, limitBytes) => handleSetLimit(networkId, limitBytes)}
              />
            ))}
          </div>
        )}
      </section>

      {/* Scheduler Activity Log Section */}
      <section className={sectionClass}>
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <h4 className={headingClass}>Scheduler Decisions</h4>
            <span className="font-mono text-[11px] text-muted-foreground">
              ({activity.length} events)
            </span>
          </div>
        </div>
        <p className={hintClass}>
          Real-time log of work assigned to paired phones and scheduling events.
        </p>

        {activity.length === 0 ? (
          <div className="rounded-lg border border-border bg-muted/20 p-4 text-center font-mono text-[12px] text-muted-foreground">
            No scheduling decisions recorded yet.
          </div>
        ) : (
          <div className="flex max-h-56 flex-col gap-1.5 overflow-y-auto rounded-lg border border-border bg-card p-2 font-mono text-[11px]">
            {[...activity].reverse().map((entry) => (
              <div
                key={entry.id}
                className="flex items-start gap-2 rounded px-2 py-1 hover:bg-muted/40"
              >
                <span className="text-muted-foreground">{formatTime(entry.timestamp)}</span>
                <span className="shrink-0">{eventTypeBadge(entry.type)}</span>
                <span className="truncate text-foreground">
                  {entry.blockIndex !== undefined && `Block #${entry.blockIndex} `}
                  {entry.bytesReceived !== undefined &&
                    `(${formatBytes(entry.bytesReceived)}) `}
                  {entry.reason && `— ${entry.reason}`}
                </span>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Pairing Dialog modal */}
      <PhonePairingDialog open={pairingOpen} onOpenChange={setPairingOpen} />
    </div>
  )
}
