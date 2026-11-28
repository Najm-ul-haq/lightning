import type { SpeedUnit } from '@shared/types'
import { Settings, Smartphone } from 'lucide-react'
import { useFreeSpace } from '../hooks/useFreeSpace'
import { useAppStore } from '../store/useAppStore'
import { usePhoneStore } from '../store/usePhoneStore'
import { formatBytes } from '../utils/format'
import { useFormatSpeedLimit } from '../hooks/useFormatSpeed'
import { useDownloadSchedule } from '../hooks/useDownloadSchedule'
import { ScreenFooter } from './ScreenFooter'
import { ThemeToggle } from './ThemeToggle'
import { UpdateIndicator } from './UpdateIndicator'
import { Switch } from './ui/switch'
import { ToggleGroup, ToggleGroupItem } from './ui/toggle-group'
import { Tooltip, TooltipContent, TooltipTrigger } from './ui/tooltip'

const isMac = window.lightning.platform === 'darwin'
const SETTINGS_SHORTCUT = isMac ? '⌘,' : 'Ctrl+,'
/** MB/s or Mbps for every speed in the app; sits with the theme toggle as a view preference. */
function SpeedUnitToggle(): React.JSX.Element {
  const speedUnit = useAppStore((store) => store.speedUnit)
  const setSpeedUnit = useAppStore((store) => store.setSpeedUnit)
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <ToggleGroup
            aria-label="Speed units"
            value={[speedUnit]}
            onValueChange={(values) => {
              // Clicking the pressed one would unpress it; one unit is always on.
              if (values[0] !== undefined) setSpeedUnit(values[0] as SpeedUnit)
            }}
            size="xs"
            spacing={0.5}
            className="h-[26px] rounded-[6px] border-[0.5px] border-border p-0.5 [-webkit-app-region:no-drag]"
          >
            {(['bytes', 'bits'] as const).map((unit) => (
              <ToggleGroupItem
                key={unit}
                value={unit}
                className="h-full rounded-[4px] px-1.5 font-mono text-[11px] font-medium text-muted-foreground aria-pressed:bg-background aria-pressed:text-foreground"
              >
                {unit === 'bytes' ? 'MB/s' : 'Mbps'}
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
        }
      />
      <TooltipContent>Speed units</TooltipContent>
    </Tooltip>
  )
}

/** Along the bottom of every screen: the room left where downloads are saved, the queue, the
 * slow mode switch, and view preferences. Speeds and their limits are left to the screens that
 * show them — repeated down here they only doubled up, or read as a limit with no cause. */
export function StatusBar(): React.JSX.Element {
  const formatSpeedLimit = useFormatSpeedLimit()
  const { message } = useDownloadSchedule()
  // A count, not the downloads: progress ticks don't re-render the footer.
  const waiting = useAppStore(
    (store) =>
      Object.values(store.downloads).filter((download) => download.status === 'queued').length
  )
  const slowMode = useAppStore((store) => store.slowMode)
  const slowModeSpeed = useAppStore((store) => store.slowModeSpeed)
  const setSlowMode = useAppStore((store) => store.setSlowMode)
  const openSettings = useAppStore((store) => store.openSettings)
  const destinationDir = useAppStore((store) => store.destinationDir)
  const phoneDevices = usePhoneStore((store) => store.devices)
  const connectedPhones = phoneDevices.filter((d) => d.connected)
  const activePhones = phoneDevices.filter((d) => d.connected && d.verifiedCellular)
  const free = useFreeSpace(destinationDir)

  // Limits show by the speeds they cap (the Downloading screen, the networks menu), not here.
  const status = [
    free !== null && `${formatBytes(free)} free`,
    waiting > 0 && `${waiting} waiting`
  ].filter(Boolean)

  return (
    <ScreenFooter className="gap-4 font-mono text-[11.5px] text-muted-foreground">
      <span className="min-w-0 flex-1 truncate tabular-nums">{status.join(' · ')}</span>
      {message && <span className="truncate">{message}</span>}
      {/* Controls, most-flipped first: the edge holds the set-once view preferences. */}
      <div className="flex shrink-0 items-center gap-3">
        <Tooltip>
          <TooltipTrigger
            render={
              <label className="flex items-center gap-2">
                Slow mode
                <Switch checked={slowMode} onCheckedChange={setSlowMode} />
              </label>
            }
          />
          <TooltipContent>Limit downloads to {formatSpeedLimit(slowModeSpeed)}</TooltipContent>
        </Tooltip>
        <SpeedUnitToggle />
        <Tooltip>
          <TooltipTrigger
            render={
              <button
                type="button"
                aria-label="Phone Network"
                onClick={() => openSettings('phone')}
                className="flex size-[26px] shrink-0 cursor-default items-center justify-center rounded-[6px] border-[0.5px] border-border bg-secondary text-[var(--text-secondary)] hover:text-foreground [-webkit-app-region:no-drag]"
              >
                <div className="relative">
                  <Smartphone className="size-3.5 text-[var(--color-phone)]" />
                  {activePhones.length > 0 ? (
                    <span className="absolute -top-0.5 -right-0.5 size-1.5 rounded-full bg-emerald-500" />
                  ) : connectedPhones.length > 0 ? (
                    <span className="absolute -top-0.5 -right-0.5 size-1.5 rounded-full bg-amber-500" />
                  ) : null}
                </div>
              </button>
            }
          />
          <TooltipContent>
            {activePhones.length > 0
              ? `Phone active (${activePhones.map((p) => p.name).join(', ')})`
              : connectedPhones.length > 0
                ? `Phone connected (${connectedPhones.map((p) => `${p.name} - ${p.verificationReason || 'Cellular unverified'}`).join(', ')})`
                : phoneDevices.length > 0
                  ? `Phone offline (${phoneDevices.map((p) => p.name).join(', ')})`
                  : 'Phone Network — click to pair phone'}
          </TooltipContent>
        </Tooltip>
        <ThemeToggle />
        <UpdateIndicator />
        <Tooltip>
          <TooltipTrigger
            render={
              <button
                type="button"
                aria-label="Settings"
                onClick={() => openSettings()}
                className="flex size-[26px] shrink-0 cursor-default items-center justify-center rounded-[6px] border-[0.5px] border-border bg-secondary text-[var(--text-secondary)] hover:text-foreground [-webkit-app-region:no-drag]"
              >
                <Settings className="size-3.5" />
              </button>
            }
          />
          <TooltipContent>Settings ({SETTINGS_SHORTCUT})</TooltipContent>
        </Tooltip>
      </div>
    </ScreenFooter>
  )
}
