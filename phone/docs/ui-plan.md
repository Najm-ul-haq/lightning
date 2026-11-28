# Phone UI redesign plan

## Inventory and decisions

Inventory covers the current `App`, `PairScreen`, and `StatusScreen` UI and the actions reachable from them.

| Current item | Decision | Reason |
|---|---|---|
| Pair and Status tabs | REMOVE | The app has one paired home and one unpaired entry screen; tabs let users enter irrelevant states. |
| Pair screen product heading and instructions | MERGE | Keep the configured product name and one short explanation on the unpaired screen. |
| Scan QR Code action | KEEP | Required pairing path; becomes the primary action. |
| Camera scanner and Cancel | KEEP | Required QR flow; present as a dedicated full-screen scanner with Android Back support. |
| Manual token field and Connect action | MERGE | Keep behind the small “Paste pairing code” link and a compact entry sheet. |
| Reconnect button | MERGE | Reconnect automatically when saved pairing info exists; surface connecting/offline state on Home. |
| Pairing/connecting card and target host | MERGE | Show a concise inline connection state and desktop name on Home. |
| Pairing error card, raw error, and Wi-Fi hint | MERGE | Show a short actionable status line on Home; retain full last error in Details. |
| Camera permission dialogs and blocked panel | MERGE | Explain inline; show Open settings only after Android reports the permission is permanently blocked. |
| Notification permission dialogs | MERGE | Request when pairing needs the foreground service; explain inline and offer settings if blocked. |
| Status screen “Control” status and target | MERGE | Use the desktop name plus Online/Offline dot in the Home device card. |
| Wi-Fi and cellular interface rows | MERGE | Summarize as cellular verification and show cellular/Wi-Fi IPs on tap; detailed connectivity issue goes into status/Details. |
| Cellular verification card | MERGE | Render as the compact verified/unverified badge matching the desktop card. |
| Speed card | MERGE | Move into a two-column Speed/Downloaded stat panel. |
| Total cellular fetched text | MERGE | Keep as Downloaded stat, using the existing store counter. |
| Daily Mobile Data card and cap progress | MERGE | Keep used-versus-cap, progress, and Set limit in Home. |
| Allow on Roaming switch and explanation | KEEP | Required control, simplified to a labeled switch row. |
| Disconnect button | MERGE | Rename to Unpair and require confirmation, matching the required pairing lifecycle. |
| Unused `warnCard` / `warnText` styles | REMOVE | No corresponding rendered UI. |
| Alerts for routine pairing failures | MERGE | Use inline error feedback so the primary screen remains coherent and accessible. |
| Brand strings from `BRAND` | KEEP | Product naming must remain sourced only from brand configuration. |
| Existing Zustand store and native bridge events | KEEP | Continue rendering state from the established store/event path. |

The current phone UI does not have a Settings, Help, or Diagnostics screen. These are not added as pages: help and a rolling event-backed connection history live in the Home Details sheet. The Android `LightningConn` step logs are currently Logcat-only and no native API exposes them to JS; Details will show the sequence inferred from the existing bridge events and the last error from the existing store. This keeps the native engine untouched.

## Desktop reference and visual extraction

Reviewed `src/renderer/src/theme.ts`, `src/renderer/src/assets/main.css`, `PhoneDeviceCard.tsx`, `PhoneNetworkPage.tsx`, `PhonePairingDialog.tsx`, `NetworkRow.tsx`, and `e2e/screenshots/{1-pairing-dialog,2-phone-connected,3-download-phone-row,4-phone-revoked}.png`.

- **Colors:** Lightning surfaces use Catppuccin-like light neutrals (`#eff1f5`, `#e6e9ef`) and dark graphite (`#181825`, `#1e1e2e`). Phone accent is violet: light `#6c5ac4` / tint `#f3f0fc` / border `#d4ccf7` / text `#514299`; dark `#9c8fd6` / tint `#2b2540` / border `#473e6b` / text `#beb5ec`. Success uses emerald, caution amber, errors red.
- **Typography:** Manrope for interface text; Roboto Mono for numeric stats, IP addresses, counters, and diagnostic timestamps. Desktop uses 14px device names, 10–12px secondary labels, and 11–12px metrics. Phone sizes are scaled for legibility and obey system font scaling.
- **Spacing and shape:** 8px base rhythm, 12–16px card padding, 8px standard radius (12px for larger cards), thin neutral borders, restrained tinted surfaces.
- **Card / badge style:** compact bordered cards. Status is a small colored dot beside Online/Offline. Verified uses a green check badge; unverified uses an amber warning icon and short label. Tapping the badge reveals both network IPs.
- **Stats / progress:** Speed and Downloaded share a muted inset two-column panel. Data usage has a thin rounded violet progress track, percentage, and “used of cap” values; reached-cap state uses danger color.
- **Controls / wording:** direct labels (“Set limit”, “Allow on roaming”, “Unpair”), destructive confirmation, and compact short help text. Lucide line icons are used on desktop; phone will use a small set of simple native vector-like line glyphs to avoid an unverified icon dependency.

## Phone theme token mapping

`phone/src/theme.ts` will export light/dark semantic palettes and a `useColorScheme()` resolver. React Native `fontScale` remains enabled, and platform appearance determines the palette.

| Desktop token/source | Phone theme key | Light | Dark |
|---|---|---:|---:|
| `--bg` | `background` | `#eff1f5` | `#181825` |
| `--bg-secondary` | `surface` | `#e6e9ef` | `#1e1e2e` |
| `--bg-tertiary` / `--track-bg` | `surfaceRaised` / `track` | `#dce0e8` / `#ccd0da` | `#313244` |
| `--text` | `text` | `#4c4f69` | `#cdd6f4` |
| `--text-secondary` | `textSecondary` | `#5c5f77` | `#a6adc8` |
| `--text-tertiary` | `textMuted` | `#6c6f85` | `#9399b2` |
| `--border` | `border` | `#ccd0da` | `#45475a` |
| `--color-phone` | `phone` | `#6c5ac4` | `#9c8fd6` |
| `--color-phone-bg` | `phoneTint` | `#f3f0fc` | `#2b2540` |
| `--color-phone-border` | `phoneBorder` | `#d4ccf7` | `#473e6b` |
| `--color-phone-text` | `phoneText` | `#514299` | `#beb5ec` |
| emerald semantic | `success` / `successTint` | `#059669` / `#ecfdf5` | `#34d399` / `#102b25` |
| amber semantic | `warning` / `warningTint` | `#b45309` / `#fffbeb` | `#fbbf24` / `#33291a` |
| `--color-danger` | `danger` | `#d20f39` | `#f38ba8` |
| desktop 8px `--radius` | `radius` / `radiusLarge` | `8` / `12` dp | `8` / `12` dp |
| Manrope / Roboto Mono | `fontSans` / `fontMono` | system sans / monospace | system sans / monospace |

## Target screens and overlays

1. **Unpaired:** product name from `BRAND`, one-line explanation, primary “Scan QR code”, secondary “Paste pairing code”. Permission explanation is inline as needed. Show Open settings only for permanently blocked camera or notification permission.
2. **Paired Home:** desktop name, Online/Offline dot, tappable Cellular verified/unverified badge and IP details, Speed/Downloaded boxes, today usage against cap with progress, Set limit, roaming switch, Details, and Unpair confirmation. Short network/error status appears only when useful.
3. **Scanner overlay:** camera preview, concise framing instruction, Cancel; Back closes the scanner.
4. **Bottom sheets:** pairing code entry, Details (event-backed connection steps and full last error), and Settings & help (permission status, battery optimization guidance, system settings links).

No extra pages are planned. Sheets and the camera scanner are transient overlays over the two top-level screens.

## State matrix

| State | Appearance |
|---|---|
| Not paired | Unpaired screen with Scan QR code and Paste pairing code. |
| Scanning | Full-screen camera overlay with framing guide and Cancel; camera permission is explained inline before opening when needed. |
| Connecting | Home shows amber progress dot and “Connecting to [desktop]…” status. |
| Connected and verified | Green Online dot, green Cellular verified badge; IPs are available by tapping the badge. |
| Offline | Muted Offline dot; show reconnecting/offline hint and last error if present. |
| Cellular unverified | Amber “Cellular unverified” warning badge; tap exposes available IPs and reason. |
| Cap reached | Red progress bar and “Daily limit reached”; cellular fetching is represented as paused by existing state only. |
| Roaming blocked | Roaming switch off and short “Roaming is off” status when reason/event indicates blocked roaming. |
| Permission blocked | Inline camera or notification message with Open settings; only shown when Android reports never-ask-again. |
| Error | Short plain-language status on Home; detailed last error and recent bridge-event steps in Details. |

## Mobile requirements

- Use safe area insets and a status bar that follows the selected light/dark surface.
- Keep primary touch targets at least 48 dp; avoid dense desktop-sized controls.
- Follow system light/dark appearance and allow system font scaling.
- Use wrapping and vertical scrolling only; prevent horizontal overflow.
- The pairing-code sheet uses a scroll-aware keyboard layout, decimal/text keyboard as appropriate, and a visible submit action.
- Android Back closes the keyboard first (platform default), then the active sheet/scanner, then allows normal app background behavior.
- Keep labels short; include accessibility labels/roles/states for icon-only controls, verification badge, switch, progress, and disclosure buttons.

## Dependencies

No dependencies planned. No icon library is needed for the few line icons; use small local React Native drawing primitives so native build compatibility is unchanged. A debug-only state preview is included to capture the requested simulated states.

## Risks

- The native bridge had cap write but no read operation and no true unpair action. Two narrow bridge methods now expose saved daily-cap/usage values and stop the service while deleting the app's encrypted pairing fields; transfer and connection logic are unchanged.
- The current native engine exposes step logs only through `Log.*` tagged `LightningConn`. The Details history can accurately summarize existing store/event transitions and the last error, but cannot display raw Logcat lines without a new native bridge API, which is outside the UI-only scope.
- Runtime notification permission is requested at pairing time; denial must remain visible and not be mistaken for successful background setup.
- Device screenshots and real-device availability depend on ADB/device connectivity. The requested Gradle install and screenshot capture will be attempted after implementation.
