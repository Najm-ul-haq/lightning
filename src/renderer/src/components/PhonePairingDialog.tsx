import { BRAND } from '@shared/brand'
import { AlertTriangle, Clock, Copy, RefreshCw, Smartphone } from 'lucide-react'
import { useEffect, useState } from 'react'
import { usePhoneStore } from '../store/usePhoneStore'
import { Button } from './ui/button'
import { Dialog, DialogContent, DialogTitle } from './ui/dialog'

function formatCountdown(ms: number): string {
  if (ms <= 0) return '00:00'
  const totalSeconds = Math.ceil(ms / 1000)
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`
}

export function PhonePairingDialog({
  open,
  onOpenChange
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
}): React.JSX.Element {
  const pairingState = usePhoneStore((s) => s.pairingState)
  const pairingSession = usePhoneStore((s) => s.pairingSession)
  const startPairing = usePhoneStore((s) => s.startPairing)
  const cancelPairing = usePhoneStore((s) => s.cancelPairing)
  const expirePairing = usePhoneStore((s) => s.expirePairing)

  const [remainingMs, setRemainingMs] = useState(0)
  const [elapsedSeconds, setElapsedSeconds] = useState(0)
  const [copied, setCopied] = useState(false)

  // Start pairing session whenever dialog opens and isn't already waiting
  useEffect(() => {
    if (open && pairingState !== 'waiting') {
      void startPairing()
    }
  }, [open, pairingState, startPairing])

  // Countdown timer and elapsed counter
  useEffect(() => {
    if (!open || pairingState !== 'waiting' || !pairingSession) return

    const updateTimer = (): void => {
      const left = pairingSession.expiresAt - Date.now()
      if (left <= 0) {
        setRemainingMs(0)
        expirePairing()
      } else {
        setRemainingMs(left)
        setElapsedSeconds((sec) => sec + 1)
      }
    }

    updateTimer()
    const timer = setInterval(updateTimer, 1000)
    return () => clearInterval(timer)
  }, [open, pairingState, pairingSession, expirePairing])

  const handleClose = (): void => {
    if (pairingState === 'waiting') {
      void cancelPairing()
    }
    onOpenChange(false)
  }

  const isDev = !import.meta.env.PROD || process.env.NODE_ENV !== 'production'

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) handleClose()
      }}
    >
      <DialogContent
        showCloseButton
        className="flex max-w-[420px] flex-col items-center gap-4 p-6 text-center"
      >
        <div className="flex size-12 items-center justify-center rounded-full bg-[var(--color-phone-bg)] text-[var(--color-phone-text)]">
          <Smartphone className="size-6" />
        </div>

        <DialogTitle className="font-sans text-[18px] font-semibold">Pair Phone</DialogTitle>

        {pairingState === 'waiting' && pairingSession && (
          <>
            <p className="text-[13px] leading-relaxed text-[var(--text-secondary)]">
              Scan this QR code with the {BRAND.name} mobile app to link your phone.
            </p>

            <div className="flex items-center justify-center p-2">
              <img
                src={pairingSession.qrDataUrl}
                alt="Pairing QR code"
                className="size-52 rounded-xl border border-border bg-white p-2 shadow-sm"
              />
            </div>

            <div className="flex flex-col items-center gap-1.5 font-mono text-[12px] text-muted-foreground">
              <div className="flex items-center gap-1.5">
                <Clock className="size-3.5" />
                <span>Expires in {formatCountdown(remainingMs)}</span>
              </div>

              {pairingSession.addresses && pairingSession.addresses.length > 1 && (
                <div className="flex items-center gap-2 pt-1 font-sans text-[11.5px]">
                  <span>Server IP:</span>
                  <select
                    value={pairingSession.selectedAddress ?? pairingSession.addresses[0]}
                    onChange={(e) => void startPairing(e.target.value)}
                    className="rounded border border-border bg-background px-1.5 py-0.5 text-[11px] text-foreground"
                  >
                    {pairingSession.addresses.map((addr) => (
                      <option key={addr} value={addr}>
                        {addr}
                      </option>
                    ))}
                  </select>
                </div>
              )}
            </div>

            {elapsedSeconds >= 30 && (
              <div className="flex flex-col gap-1 rounded-md border border-amber-500/20 bg-amber-500/10 p-2.5 text-left text-[11.5px] text-amber-600 dark:text-amber-400">
                <span className="font-semibold">Taking longer than expected?</span>
                <ul className="list-inside list-disc space-y-0.5 text-[11px] opacity-90">
                  <li>Ensure your phone and PC are on the exact same Wi-Fi network.</li>
                  <li>Check Windows Firewall allows private network traffic for {BRAND.name}.</li>
                  <li>Check if your Wi-Fi router has AP/Client isolation enabled.</li>
                </ul>
              </div>
            )}

            <div className="flex w-full items-center justify-between pt-2">
              {isDev && pairingSession.rawPayload ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="h-8 gap-1.5 text-[11px]"
                  onClick={() => {
                    void navigator.clipboard.writeText(pairingSession.rawPayload ?? '')
                    setCopied(true)
                    setTimeout(() => setCopied(false), 2000)
                  }}
                >
                  <Copy className="size-3" />
                  {copied ? 'Copied!' : 'Copy payload'}
                </Button>
              ) : (
                <div />
              )}
              <Button type="button" variant="secondary" onClick={handleClose}>
                Cancel
              </Button>
            </div>
          </>
        )}

        {pairingState === 'waiting' && !pairingSession && (
          <div className="flex flex-col items-center gap-3 py-8">
            <RefreshCw className="size-8 animate-spin text-muted-foreground" />
            <p className="font-mono text-[13px] text-muted-foreground">
              Generating pairing code…
            </p>
          </div>
        )}

        {pairingState === 'expired' && (
          <div className="flex flex-col items-center gap-4 py-4">
            <div className="flex size-10 items-center justify-center rounded-full bg-amber-500/10 text-amber-500">
              <AlertTriangle className="size-5" />
            </div>
            <div className="flex flex-col gap-1">
              <h4 className="font-medium text-foreground">Pairing code expired</h4>
              <p className="text-[12.5px] text-[var(--text-secondary)]">
                The one-time QR code expired before being scanned.
              </p>
            </div>
            <div className="flex gap-2 pt-2">
              <Button type="button" variant="secondary" onClick={handleClose}>
                Close
              </Button>
              <Button type="button" onClick={() => void startPairing()}>
                <RefreshCw className="mr-1.5 size-3.5" />
                Generate new code
              </Button>
            </div>
          </div>
        )}

        {pairingState === 'failed' && (
          <div className="flex flex-col items-center gap-4 py-4">
            <div className="flex size-10 items-center justify-center rounded-full bg-destructive/10 text-destructive">
              <AlertTriangle className="size-5" />
            </div>
            <div className="flex flex-col gap-1">
              <h4 className="font-medium text-foreground">Pairing failed</h4>
              <p className="text-[12.5px] text-[var(--text-secondary)]">
                Unable to start the pairing server on the local network.
              </p>
            </div>
            <div className="flex gap-2 pt-2">
              <Button type="button" variant="secondary" onClick={handleClose}>
                Close
              </Button>
              <Button type="button" onClick={() => void startPairing()}>
                Retry
              </Button>
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  )
}
