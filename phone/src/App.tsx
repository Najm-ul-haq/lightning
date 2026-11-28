import React from 'react'
import {
  ActivityIndicator, Alert, BackHandler, Image, Keyboard, KeyboardAvoidingView, Linking, Modal, SafeAreaView,
  NativeModules, Platform, Pressable, ScrollView, StatusBar, StyleSheet, Switch,
  Text, TextInput, View, useColorScheme, PermissionsAndroid,
} from 'react-native'
import { Camera } from 'react-native-camera-kit'
import { BRAND } from './config/brand'
import { useBridgeEvents } from './bridge/useBridgeEvents'
import { useConnectionStore } from './store/useConnectionStore'
import { usePhoneTheme } from './theme'

type LightningPhoneModule = {
  startPairing: (payload: string) => Promise<void>
  pairWithToken: (token: string) => Promise<void>
  reconnect: () => Promise<void>
  getSavedServerInfo: () => Promise<{ serverHost?: string; serverPort?: string; serverName?: string; isPaired?: boolean; dailyCapBytes?: number; dailyBytesUsed?: number; simulateCellular?: boolean }>
  disconnect: () => Promise<void>
  unpair: () => Promise<void>
  setAllowRoaming: (value: boolean) => Promise<void>
  setSimulateCellular: (value: boolean) => Promise<void>
  setDailyCap: (bytes: number) => Promise<void>
  getDebugPreviewState: () => Promise<string | null>
}
const Phone = NativeModules.LightningPhone as LightningPhoneModule
const debugPreviewEnabled = __DEV__ || Boolean((NativeModules.LightningPhone as { debugBuild?: boolean } | undefined)?.debugBuild)
const noopModule: LightningPhoneModule = {
  startPairing: async () => { throw new Error('Native module unavailable') },
  pairWithToken: async () => { throw new Error('Native module unavailable') },
  reconnect: async () => { throw new Error('Native module unavailable') },
  getSavedServerInfo: async () => ({}), disconnect: async () => { }, unpair: async () => { },
  setAllowRoaming: async () => { }, setSimulateCellular: async () => { }, setDailyCap: async () => { },
  getDebugPreviewState: async () => null,
}
const NativePhone = Phone ?? noopModule

type Sheet = 'paste' | 'details' | 'help' | 'limit' | 'preview' | null

function bytes(value: number): string {
  if (value < 1024) return `${value} B`
  if (value < 1024 ** 2) return `${(value / 1024).toFixed(1)} KB`
  if (value < 1024 ** 3) return `${(value / 1024 ** 2).toFixed(2)} MB`
  return `${(value / 1024 ** 3).toFixed(2)} GB`
}
function speed(value: number): string { return `${bytes(value)}/s` }
function formatLimit(value: number): string { return value > 0 ? (value / 1024 ** 3).toFixed(1) : '' }

export function App(): React.ReactElement {
  useBridgeEvents()
  const theme = usePhoneTheme()
  const colorScheme = useColorScheme()
  const store = useConnectionStore()
  const [paired, setPaired] = React.useState(false)
  const [scanner, setScanner] = React.useState(false)
  const [sheet, setSheet] = React.useState<Sheet>(null)
  const [manualCode, setManualCode] = React.useState('')
  const [capText, setCapText] = React.useState(formatLimit(store.dailyCapBytes))
  const [busy, setBusy] = React.useState(false)
  const [inlineMessage, setInlineMessage] = React.useState('')
  const [permissionBlocked, setPermissionBlocked] = React.useState<'camera' | 'notifications' | null>(null)
  const [notificationDenied, setNotificationDenied] = React.useState(false)
  const [ipsOpen, setIpsOpen] = React.useState(false)

  React.useEffect(() => {
    NativePhone.getSavedServerInfo().then((info) => {
      if (!info?.serverHost) return
      store.setServerInfo({
        serverName: info.serverName ?? null,
        serverHost: info.serverHost ?? null,
        serverPort: info.serverPort ? Number(info.serverPort) : null,
      })
      if (info.dailyCapBytes) store.setDailyCap(Number(info.dailyCapBytes))
      store.setDailyUsage(Number(info.dailyBytesUsed ?? 0))
      if (typeof info.simulateCellular === 'boolean') store.setSimulateCellular(info.simulateCellular)
      setPaired(Boolean(info.isPaired))
      if (info.isPaired) void NativePhone.reconnect().catch((error) => setInlineMessage(String(error)))
    }).catch(() => { })
  }, [])

  React.useEffect(() => {
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      if (Keyboard.isVisible()) { Keyboard.dismiss(); return true }
      if (scanner) { setScanner(false); return true }
      if (sheet) { setSheet(null); return true }
      return false
    })
    return () => sub.remove()
  }, [scanner, sheet])

  const requestNotifications = React.useCallback(async (): Promise<boolean> => {
    if (Platform.OS !== 'android' || typeof Platform.Version !== 'number' || Platform.Version < 33) return true
    const permission = 'android.permission.POST_NOTIFICATIONS' as Parameters<typeof PermissionsAndroid.check>[0]
    const allowed = await PermissionsAndroid.check(permission)
    if (allowed) return true
    const result = await PermissionsAndroid.request(permission, {
      title: `${BRAND.name} notifications`,
      message: 'Notifications keep the cellular transfer service visible while it runs.',
      buttonPositive: 'Allow', buttonNegative: 'Not now',
    })
    if (result === PermissionsAndroid.RESULTS.NEVER_ASK_AGAIN) {
      setPermissionBlocked('notifications'); setInlineMessage('Allow notifications to keep transfers running in the background.')
      return false
    }
    if (result !== PermissionsAndroid.RESULTS.GRANTED) {
      setNotificationDenied(true); setInlineMessage('Background transfers may stop without notification permission.')
      return true
    }
    setPermissionBlocked(null); setNotificationDenied(false); return true
  }, [])

  const beginPairing = React.useCallback(async (work: () => Promise<void>) => {
    setBusy(true); setInlineMessage('')
    try {
      if (!(await requestNotifications())) return
      await work()
      setPaired(true)
    } catch (error) { setInlineMessage(String(error)) }
    finally { setBusy(false) }
  }, [requestNotifications])

  const startScan = React.useCallback(async () => {
    if (Platform.OS !== 'android') { setScanner(true); return }
    const camera = PermissionsAndroid.PERMISSIONS.CAMERA
    if (await PermissionsAndroid.check(camera)) { setPermissionBlocked(null); setScanner(true); return }
    const result = await PermissionsAndroid.request(camera, {
      title: `${BRAND.name} camera`,
      message: 'Camera access is used only to scan your desktop pairing QR code.',
      buttonPositive: 'Allow', buttonNegative: 'Not now',
    })
    if (result === PermissionsAndroid.RESULTS.GRANTED) { setPermissionBlocked(null); setScanner(true) }
    else {
      const blocked = result === PermissionsAndroid.RESULTS.NEVER_ASK_AGAIN
      setPermissionBlocked(blocked ? 'camera' : null)
      setInlineMessage(blocked ? 'Camera access is blocked. Open app settings to scan a QR code.' : 'Camera access is needed to scan the QR code.')
    }
  }, [])

  const onQr = React.useCallback((event: any) => {
    const payload = event?.nativeEvent?.codeStringValue ?? event?.codeStringValue
    if (typeof payload !== 'string' || busy) return
    setScanner(false)
    void beginPairing(async () => {
      await NativePhone.startPairing(payload)
      const info = await NativePhone.getSavedServerInfo()
      store.setServerInfo({ serverHost: info.serverHost ?? null, serverName: info.serverName ?? null, serverPort: info.serverPort ? Number(info.serverPort) : null })
    })
  }, [beginPairing, busy])

  const verified = store.cellularVerified || Boolean(store.publicIpCellular && store.publicIpWifi && store.publicIpCellular !== store.publicIpWifi)
  const online = store.status === 'connected'
  const capReached = store.dailyCapBytes > 0 && store.dailyBytesUsed >= store.dailyCapBytes
  const pct = store.dailyCapBytes > 0 ? Math.min(100, store.dailyBytesUsed / store.dailyCapBytes * 100) : 0
  const statusColor = online ? theme.success : store.status === 'error' ? theme.danger : theme.textMuted

  const setCap = async () => {
    const n = Number(capText)
    if (capText.trim() && (!Number.isFinite(n) || n <= 0)) { setInlineMessage('Enter a limit greater than 0 GB.'); return }
    const amount = capText.trim() ? Math.round(n * 1024 ** 3) : 0
    try {
      await NativePhone.setDailyCap(amount)
      store.setDailyCap(amount)
      setSheet(null); setInlineMessage('')
    } catch (error) { setInlineMessage(String(error)) }
  }

  const unpair = () => Alert.alert('Unpair this desktop?', `This will remove the saved pairing with ${store.serverName || 'your desktop'}.`, [
    { text: 'Cancel', style: 'cancel' },
    {
      text: 'Unpair', style: 'destructive', onPress: () => {
        void NativePhone.unpair().then(() => { store.clearPairing(); setPaired(false); setScanner(false); setInlineMessage('') })
          .catch((error) => setInlineMessage(String(error)))
      }
    },
  ])

  const preview = (state: string) => {
    setSheet(null); setInlineMessage(''); setPermissionBlocked(null); setPaired(state !== 'not paired' && state !== 'paste pairing')
    if (state === 'not paired' || state === 'paste pairing') {
      store.clearPairing()
      if (state === 'paste pairing') setSheet('paste')
      return
    }
    if (state === 'details' || state === 'help' || state === 'limit settings') setPaired(true)
    if (state === 'details' || state === 'help' || state === 'limit settings') {
      setSheet(state === 'details' ? 'details' : state === 'help' ? 'help' : 'limit')
    }
    store.setServerInfo({ serverName: 'DESKTOP-PC', serverHost: '192.168.1.20', serverPort: 7443 })
    if (state === 'scanning') { setScanner(true); return }
    store.setCapabilities({ cellularAvailable: true, publicIpCellular: '203.0.113.18', publicIpWifi: '198.51.100.24' })
    store.setProgress(3.2 * 1024 ** 2, 0)
    store.addDiagnostic('Pairing QR code accepted')
    store.addDiagnostic('Connecting over Wi-Fi')
    store.addDiagnostic('Desktop authenticated')
    store.addDiagnostic('Cellular network acquired')
    if (state === 'connecting') store.setStatus('connecting')
    if (state === 'connected and verified') store.setStatus('connected')
    if (state === 'offline') { store.setStatus('disconnected'); store.setCapabilities({ cellularAvailable: false, publicIpCellular: null, publicIpWifi: null }) }
    if (state === 'cellular unverified') { store.setStatus('connected'); store.setCapabilities({ cellularAvailable: true, publicIpCellular: '198.51.100.24', publicIpWifi: '198.51.100.24' }) }
    if (state === 'cap reached') { store.setStatus('connected'); store.setDailyCap(2 * 1024 ** 3); store.setDailyUsage(2 * 1024 ** 3) }
    if (state === 'roaming blocked') { store.setStatus('connected'); store.setAllowRoaming(false); store.setCellularStatus(false, 'Roaming is off') }
    if (state === 'permission blocked') { setPermissionBlocked('notifications'); setInlineMessage('Allow notifications to keep transfers running in the background.'); store.setStatus('connected') }
    if (state === 'error') { store.setStatus('error'); store.setError('Mobile data is off. Turn it on in Android settings.'); store.setCellularStatus(false, 'Mobile data is off.') }
    if (state === 'details' || state === 'help' || state === 'limit settings') store.setStatus('connected')
    if (state !== 'cap reached') { store.setDailyCap(0); store.setDailyUsage(128 * 1024 ** 2) }
  }

  React.useEffect(() => {
    void NativePhone.getDebugPreviewState().then((state) => { if (state) preview(state) }).catch(() => { })
  }, [])

  const styles = makeStyles(theme)
  return (
    <SafeAreaView style={styles.root}>
      <StatusBar barStyle={colorScheme === 'dark' ? 'light-content' : 'dark-content'} backgroundColor={theme.background} />
      {!paired ? (
        <View style={styles.entryWrap}>
          <Image source={require('./assets/logo.png')} style={{ width: 64, height: 64, borderRadius: 16, marginBottom: 14 }} />
          <Text style={styles.brand}>{BRAND.name}</Text>
          <Text style={styles.entrySubtitle}>Use your phone’s mobile data wirelessly for HTTP and BitTorrent downloads.</Text>
          {inlineMessage ? <View style={styles.notice}><Text style={styles.noticeText}>{inlineMessage}</Text>{permissionBlocked && <Button title="Open settings" onPress={() => void Linking.openSettings()} style={styles.noticeAction} textStyle={styles.secondaryText} />}</View> : null}
          {notificationDenied && <Text style={styles.permissionHint}>Background transfers may stop without notification permission.</Text>}
          <Button title={busy ? 'Connecting…' : 'Scan QR code'} disabled={busy} onPress={() => void startScan()} style={styles.primaryButton} textStyle={styles.primaryText} />
          <Button title="Paste pairing code" onPress={() => setSheet('paste')} style={styles.textButton} textStyle={styles.linkText} />
          {debugPreviewEnabled && <Button title="Preview states" onPress={() => setSheet('preview')} style={styles.textButton} textStyle={styles.linkText} />}
          {busy && <ActivityIndicator color={theme.phone} style={{ marginTop: 14 }} />}
        </View>
      ) : (
        <ScrollView contentContainerStyle={styles.homeContent} keyboardShouldPersistTaps="handled">
          <View style={styles.topBar}><Text style={styles.brandSmall}>{BRAND.name}</Text><Button title="Help" accessibilityLabel="Open settings and help" onPress={() => setSheet('help')} style={styles.helpButton} textStyle={styles.helpText} /></View>
          <View style={styles.deviceCard}>
            <View style={styles.deviceHeader}>
              <View style={styles.deviceGlyphBox}><Text style={styles.deviceGlyph}>▯</Text><View style={[styles.onlineDot, { backgroundColor: statusColor }]} /></View>
              <View style={styles.deviceNames}><Text numberOfLines={1} style={styles.desktopName}>{store.serverName || 'Desktop'}</Text><Text style={styles.stateText}>{online ? 'Connected through mobile data' : store.status === 'reconnecting' ? 'Reconnecting…' : store.status === 'connecting' || store.status === 'pairing' ? 'Connecting…' : store.status === 'error' ? 'Connection error' : 'Phone disconnected'}</Text></View>
              <Pressable accessibilityRole="button" accessibilityLabel={verified ? 'Cellular verified. Show network IP addresses' : 'Cellular unverified. Show network IP addresses'} onPress={() => setIpsOpen(!ipsOpen)} style={[styles.badge, verified ? styles.verifiedBadge : styles.unverifiedBadge]}>
                <Text style={[styles.badgeIcon, { color: verified ? theme.success : theme.warning }]}>{verified ? '✓' : '!'}</Text><Text style={[styles.badgeText, { color: verified ? theme.success : theme.warning }]}>{verified ? 'Cellular verified' : 'Cellular unverified'}</Text>
              </Pressable>
            </View>
            {ipsOpen && <View style={styles.ipBox}><Text style={styles.ipLine}>Cellular IP  <Text style={styles.ipValue}>{store.publicIpCellular || 'Not available'}</Text></Text><Text style={styles.ipLine}>Wi-Fi IP  <Text style={styles.ipValue}>{store.publicIpWifi || 'Not available'}</Text></Text>{store.cellularReason ? <Text style={styles.ipHint}>{store.cellularReason}</Text> : null}</View>}
            <View style={styles.statsPanel}><Stat label="Speed" value={online ? speed(store.speedBytesPerSec) : '—'} styles={styles} /><View style={styles.statDivider} /><Stat label="Downloaded" value={bytes(store.cellularBytesFetched)} styles={styles} /></View>
            <View style={styles.capSection}>
              <View style={styles.capHeader}><Text style={styles.label}>Data used today</Text><Button title="Set limit" onPress={() => { setCapText(formatLimit(store.dailyCapBytes)); setSheet('limit') }} style={styles.setLimitButton} textStyle={styles.linkTextSmall} /></View>
              <View accessibilityRole="progressbar" accessibilityLabel={`${bytes(store.dailyBytesUsed)} of ${store.dailyCapBytes ? bytes(store.dailyCapBytes) : 'no daily limit'} used`} accessibilityValue={{ min: 0, max: 100, now: pct }} style={styles.progressTrack}><View style={[styles.progressFill, { width: `${pct}%`, backgroundColor: capReached ? theme.danger : theme.phone }]} /></View>
              <View style={styles.capFooter}><Text style={[styles.capStatus, capReached && { color: theme.danger }]}>{capReached ? 'Daily limit reached' : store.dailyCapBytes ? `${pct.toFixed(0)}% used` : 'No limit set'}</Text><Text style={styles.capAmount}>{bytes(store.dailyBytesUsed)}{store.dailyCapBytes ? ` of ${bytes(store.dailyCapBytes)}` : ''}</Text></View>
            </View>
          </View>
          {(inlineMessage || store.errorMessage || (!verified && (store.cellularVerifiedReason || store.cellularReason))) ? (
            <View style={[styles.statusNotice, styles.warningNotice]}>
              <Text style={styles.statusNoticeText}>
                {inlineMessage || store.errorMessage || store.cellularVerifiedReason || store.cellularReason || 'Cellular data unverified'}
              </Text>
              {permissionBlocked && <Button title="Open settings" onPress={() => void Linking.openSettings()} style={styles.inlineSettings} textStyle={styles.secondaryText} />}
            </View>
          ) : null}
          <View style={styles.controlCard}>
            <View style={styles.roamingRow}>
              <View style={{ flex: 1, paddingRight: 10 }}>
                <Text style={styles.controlTitle}>Allow on roaming</Text>
                <Text style={styles.controlHelp}>Use cellular data while roaming</Text>
              </View>
              <Switch value={store.allowRoaming} onValueChange={async (value) => { store.setAllowRoaming(value); try { await NativePhone.setAllowRoaming(value) } catch { store.setAllowRoaming(!value) } }} trackColor={{ false: theme.track, true: theme.phone }} thumbColor={theme.white} accessibilityLabel="Allow cellular data while roaming" />
            </View>
            {debugPreviewEnabled && (
              <View style={[styles.roamingRow, { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.border }]}>
                <View style={{ flex: 1, paddingRight: 10 }}>
                  <Text style={styles.controlTitle}>Simulate cellular (Test mode)</Text>
                  <Text style={styles.controlHelp}>Verify &amp; forward download blocks over Wi-Fi when SIM has no data</Text>
                </View>
                <Switch value={store.simulateCellular} onValueChange={async (value) => { store.setSimulateCellular(value); try { await NativePhone.setSimulateCellular(value) } catch { store.setSimulateCellular(!value) } }} trackColor={{ false: theme.track, true: theme.phone }} thumbColor={theme.white} accessibilityLabel="Simulate cellular for testing" />
              </View>
            )}
          </View>
          <Button title="Details" accessibilityRole="button" onPress={() => setSheet('details')} style={styles.disclosure} textStyle={styles.disclosureText} />
          <Button title="Unpair" accessibilityRole="button" onPress={unpair} style={styles.unpairButton} textStyle={styles.unpairText} />
          {debugPreviewEnabled && <Button title="Preview states" onPress={() => setSheet('preview')} style={styles.textButton} textStyle={styles.linkText} />}
        </ScrollView>
      )}
      <Modal visible={scanner} animationType="slide" onRequestClose={() => setScanner(false)} statusBarTranslucent>
        <View style={styles.scannerRoot}><Text style={styles.scannerTitle}>Scan pairing QR code</Text><Text style={styles.scannerHint}>Point your camera at the code on your desktop.</Text><Camera style={styles.camera} scanBarcode onReadCode={onQr} showFrame laserColor={theme.phone} frameColor="#ffffff" /><Button title="Cancel" onPress={() => setScanner(false)} style={styles.secondaryButton} textStyle={styles.secondaryText} /></View>
      </Modal>
      <Modal visible={sheet !== null} animationType="slide" transparent onRequestClose={() => { Keyboard.dismiss(); setSheet(null) }}>
        <View style={styles.sheetBackdrop}><Pressable style={StyleSheet.absoluteFill} onPress={() => setSheet(null)} accessibilityLabel="Close sheet" /><KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : undefined} style={styles.sheetKeyboard}><View style={styles.sheet}>
          <View style={styles.sheetHandle} />
          {sheet === 'paste' && <><Text style={styles.sheetTitle}>Paste pairing code</Text><Text style={styles.sheetDescription}>Paste the code shown in your desktop pairing window.</Text><TextInput accessibilityLabel="Pairing code" value={manualCode} onChangeText={setManualCode} autoCapitalize="none" autoCorrect={false} multiline style={styles.textInput} placeholder="Pairing code" placeholderTextColor={theme.textMuted} /><Button title={busy ? 'Pairing…' : 'Connect'} disabled={!manualCode.trim() || busy} onPress={() => void beginPairing(() => NativePhone.pairWithToken(manualCode.trim()))} style={styles.primaryButton} textStyle={styles.primaryText} /></>}
          {sheet === 'limit' && <><Text style={styles.sheetTitle}>Daily data limit</Text><Text style={styles.sheetDescription}>Choose the maximum mobile data used each day. Leave blank for no limit.</Text><View style={styles.limitInputRow}><TextInput accessibilityLabel="Daily limit in gigabytes" value={capText} onChangeText={setCapText} keyboardType="decimal-pad" selectTextOnFocus style={styles.limitInput} placeholder="5" placeholderTextColor={theme.textMuted} /><Text style={styles.unit}>GB</Text></View><Button title="Save limit" onPress={() => void setCap()} style={styles.primaryButton} textStyle={styles.primaryText} /><Button title="Remove limit" onPress={() => { setCapText(''); void NativePhone.setDailyCap(0).then(() => { store.setDailyCap(0); setSheet(null) }) }} style={styles.textButton} textStyle={styles.linkText} /></>}
          {sheet === 'details' && <><Text style={styles.sheetTitle}>Connection details</Text><Text style={styles.sheetDescription}>Recent connection steps</Text><ScrollView style={styles.logList}>{store.diagnostics.length ? [...store.diagnostics].reverse().map((entry) => <View key={entry.id} style={styles.logRow}><Text style={styles.logTime}>{new Date(entry.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}</Text><Text style={styles.logMessage}>{entry.message}</Text></View>) : <Text style={styles.emptyLog}>Waiting for connection events.</Text>}</ScrollView><Text style={styles.lastErrorLabel}>Last error</Text><Text style={styles.lastError}>{store.errorMessage || 'None'}</Text><Text style={styles.metaLine}>Wi-Fi {store.wifiAcquired ? 'available' : 'not acquired'} · Cellular {store.cellularAcquired ? 'available' : 'not acquired'}</Text></>}
          {sheet === 'help' && <><Text style={styles.sheetTitle}>Settings & help</Text><Text style={styles.helpHeading}>Permissions</Text><Text style={styles.sheetDescription}>Camera scans the desktop QR code. Notifications keep Android’s transfer service visible.</Text><Button title="Open app settings" onPress={() => void Linking.openSettings()} style={styles.secondaryButton} textStyle={styles.secondaryText} /><Text style={styles.helpHeading}>Battery optimization</Text><Text style={styles.sheetDescription}>If transfers stop in the background, open Android battery settings for this app and allow background activity. Menu names vary by phone.</Text><Button title="Open battery settings" onPress={() => void Linking.sendIntent('android.settings.IGNORE_BATTERY_OPTIMIZATION_SETTINGS').catch(() => Linking.openSettings())} style={styles.secondaryButton} textStyle={styles.secondaryText} /><Text style={styles.metaLine}>You can also manage camera and notification access from app settings.</Text></>}
          {sheet === 'preview' && <><Text style={styles.sheetTitle}>Debug state preview</Text><Text style={styles.sheetDescription}>Choose a simulated state. This control is available in debug builds only.</Text>{['not paired', 'paste pairing', 'scanning', 'connecting', 'connected and verified', 'offline', 'cellular unverified', 'cap reached', 'roaming blocked', 'permission blocked', 'error', 'details', 'limit settings', 'help'].map((state) => <Button key={state} title={state} onPress={() => preview(state)} style={styles.previewRow} textStyle={styles.disclosureText} />)}</>}
        </View></KeyboardAvoidingView></View>
      </Modal>
    </SafeAreaView>
  )
}

function Stat({ label, value, styles }: { label: string; value: string; styles: ReturnType<typeof makeStyles> }): React.ReactElement { return <View style={styles.stat}><Text style={styles.statLabel}>{label}</Text><Text numberOfLines={1} adjustsFontSizeToFit style={styles.statValue}>{value}</Text></View> }
function Button({ title, onPress, style, textStyle, disabled, accessibilityLabel, accessibilityRole = 'button' }: { title: string; onPress: () => void; style: any; textStyle: any; disabled?: boolean; accessibilityLabel?: string; accessibilityRole?: 'button' }): React.ReactElement { return <Pressable accessibilityRole={accessibilityRole} accessibilityLabel={accessibilityLabel || title} disabled={disabled} onPress={onPress} style={({ pressed }) => [style, disabled && { opacity: 0.55 }, pressed && !disabled && { opacity: 0.8 }]}><Text style={textStyle}>{title}</Text></Pressable> }

function makeStyles(t: ReturnType<typeof usePhoneTheme>) {
  return StyleSheet.create({
    root: { flex: 1, backgroundColor: t.background }, entryWrap: { flex: 1, justifyContent: 'center', alignItems: 'center', paddingHorizontal: 28, paddingBottom: 24 },
    brandMark: { width: 56, height: 56, borderRadius: 17, backgroundColor: t.phoneTint, borderColor: t.phoneBorder, borderWidth: 1, alignItems: 'center', justifyContent: 'center', marginBottom: 16 }, brandGlyph: { fontSize: 28, fontWeight: '700', color: t.phone }, brand: { fontSize: 26, fontWeight: '700', color: t.text, letterSpacing: -0.4 }, entrySubtitle: { fontSize: 15, lineHeight: 22, color: t.textSecondary, textAlign: 'center', marginTop: 8, marginBottom: 30, maxWidth: 320 },
    primaryButton: { height: 52, minHeight: 48, borderRadius: 10, backgroundColor: t.phone, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 18 }, primaryText: { fontSize: 16, fontWeight: '700', color: '#ffffff' }, textButton: { minHeight: 48, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 16 }, linkText: { fontSize: 14, fontWeight: '600', color: t.phone }, linkTextSmall: { fontSize: 13, fontWeight: '600', color: t.phone },
    notice: { alignSelf: 'stretch', padding: 12, borderWidth: 1, borderRadius: 10, borderColor: t.warning, backgroundColor: t.warningTint, marginBottom: 16 }, noticeText: { color: t.text, fontSize: 14, lineHeight: 20 }, noticeAction: { marginTop: 8 }, permissionHint: { fontSize: 12, lineHeight: 18, color: t.warning, textAlign: 'center', marginTop: -22, marginBottom: 10 }, secondaryText: { fontSize: 14, fontWeight: '600', color: t.text },
    homeContent: { paddingHorizontal: 18, paddingTop: 12, paddingBottom: 32 }, topBar: { minHeight: 48, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: 8 }, brandSmall: { fontSize: 17, fontWeight: '700', color: t.text }, helpButton: { minHeight: 48, minWidth: 48, alignItems: 'flex-end', justifyContent: 'center', paddingHorizontal: 4 }, helpText: { fontSize: 14, color: t.phone, fontWeight: '600' },
    deviceCard: { borderWidth: 1, borderColor: t.border, borderRadius: 14, backgroundColor: t.surface, padding: 16, gap: 15 }, deviceHeader: { minHeight: 52, flexDirection: 'row', alignItems: 'center', gap: 10, flexWrap: 'wrap' }, deviceGlyphBox: { width: 40, height: 40, borderRadius: 11, backgroundColor: t.phoneTint, alignItems: 'center', justifyContent: 'center', position: 'relative' }, deviceGlyph: { fontSize: 24, color: t.phone, lineHeight: 28 }, onlineDot: { position: 'absolute', width: 10, height: 10, borderRadius: 5, bottom: -1, right: -1, borderWidth: 2, borderColor: t.surface }, deviceNames: { flex: 1, minWidth: 100 }, desktopName: { fontSize: 16, fontWeight: '700', color: t.text }, stateText: { fontSize: 12, color: t.textMuted, marginTop: 2 }, badge: { minHeight: 30, borderRadius: 7, paddingHorizontal: 8, flexDirection: 'row', alignItems: 'center', gap: 5, borderWidth: 1 }, verifiedBadge: { backgroundColor: t.successTint, borderColor: t.successTint }, unverifiedBadge: { backgroundColor: t.warningTint, borderColor: t.warningTint }, badgeIcon: { fontSize: 14, fontWeight: '800' }, badgeText: { fontSize: 11, fontWeight: '600' },
    ipBox: { borderWidth: 1, borderColor: t.border, borderRadius: 8, padding: 10, gap: 6 }, ipLine: { fontSize: 12, color: t.textSecondary }, ipValue: { fontFamily: Platform.OS === 'android' ? 'monospace' : undefined, color: t.text, fontWeight: '500' }, ipHint: { fontSize: 12, color: t.warning }, statsPanel: { borderRadius: 9, backgroundColor: t.background, paddingVertical: 12, paddingHorizontal: 12, flexDirection: 'row', alignItems: 'center' }, stat: { flex: 1, minWidth: 0, gap: 4 }, statLabel: { fontSize: 12, color: t.textMuted }, statValue: { fontSize: 16, fontWeight: '700', color: t.text, fontFamily: Platform.OS === 'android' ? 'monospace' : undefined }, statDivider: { width: 1, height: 34, backgroundColor: t.border, marginHorizontal: 12 },
    capSection: { gap: 9 }, capHeader: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', minHeight: 40 }, label: { fontSize: 13, color: t.textSecondary }, setLimitButton: { minHeight: 44, minWidth: 72, alignItems: 'flex-end', justifyContent: 'center', paddingLeft: 8 }, progressTrack: { height: 7, borderRadius: 5, backgroundColor: t.track, overflow: 'hidden' }, progressFill: { height: 7, borderRadius: 5 }, capFooter: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: 8 }, capStatus: { fontSize: 11, color: t.textMuted }, capAmount: { fontSize: 11, color: t.textSecondary, fontFamily: Platform.OS === 'android' ? 'monospace' : undefined, textAlign: 'right' },
    statusNotice: { borderWidth: 1, borderColor: t.phoneBorder, borderRadius: 10, backgroundColor: t.phoneTint, padding: 12, marginTop: 12 }, warningNotice: { borderColor: t.warning, backgroundColor: t.warningTint }, statusNoticeText: { fontSize: 13, lineHeight: 19, color: t.text }, inlineSettings: { alignSelf: 'flex-start', minHeight: 48, justifyContent: 'center', paddingHorizontal: 0 },
    controlCard: { borderWidth: 1, borderColor: t.border, borderRadius: 12, backgroundColor: t.surface, paddingHorizontal: 15, marginTop: 12 }, roamingRow: { minHeight: 68, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }, controlTitle: { fontSize: 14, fontWeight: '600', color: t.text }, controlHelp: { fontSize: 12, color: t.textMuted, marginTop: 3 }, disclosure: { minHeight: 52, marginTop: 12, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', borderWidth: 1, borderColor: t.border, borderRadius: 10, backgroundColor: t.surface }, disclosureText: { fontSize: 14, fontWeight: '600', color: t.text }, unpairButton: { minHeight: 52, marginTop: 8, alignItems: 'center', justifyContent: 'center' }, unpairText: { fontSize: 14, color: t.danger, fontWeight: '600' },
    scannerRoot: { flex: 1, backgroundColor: t.background, paddingTop: Platform.OS === 'android' ? 28 : 48, paddingBottom: 20, paddingHorizontal: 18 }, scannerTitle: { fontSize: 20, fontWeight: '700', color: t.text, marginBottom: 6 }, scannerHint: { fontSize: 14, color: t.textSecondary, marginBottom: 16 }, camera: { flex: 1, borderRadius: 14, overflow: 'hidden' }, secondaryButton: { minHeight: 50, borderWidth: 1, borderColor: t.border, borderRadius: 10, alignItems: 'center', justifyContent: 'center', marginTop: 14, backgroundColor: t.surface }, previewRow: { minHeight: 48, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: t.border, justifyContent: 'center' },
    sheetBackdrop: { flex: 1, justifyContent: 'flex-end', backgroundColor: 'rgba(0,0,0,0.38)' }, sheetKeyboard: { justifyContent: 'flex-end' }, sheet: { maxHeight: '90%', borderTopLeftRadius: 20, borderTopRightRadius: 20, backgroundColor: t.background, paddingHorizontal: 20, paddingTop: 10, paddingBottom: 28, gap: 12 }, sheetHandle: { width: 38, height: 4, borderRadius: 2, backgroundColor: t.textMuted, opacity: 0.45, alignSelf: 'center', marginBottom: 4 }, sheetTitle: { fontSize: 20, fontWeight: '700', color: t.text }, sheetDescription: { fontSize: 14, lineHeight: 20, color: t.textSecondary }, textInput: { minHeight: 100, maxHeight: 180, borderWidth: 1, borderColor: t.border, borderRadius: 10, backgroundColor: t.surface, padding: 12, fontSize: 15, color: t.text, textAlignVertical: 'top' }, limitInputRow: { height: 52, flexDirection: 'row', alignItems: 'center', borderWidth: 1, borderColor: t.border, borderRadius: 10, backgroundColor: t.surface, paddingHorizontal: 12 }, limitInput: { flex: 1, fontSize: 18, color: t.text }, unit: { fontSize: 15, fontWeight: '600', color: t.textSecondary },
    logList: { maxHeight: 240, borderWidth: 1, borderColor: t.border, borderRadius: 10, backgroundColor: t.surface, paddingHorizontal: 10 }, logRow: { minHeight: 42, flexDirection: 'row', alignItems: 'center', gap: 10, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: t.border }, logTime: { fontSize: 11, color: t.textMuted, fontFamily: Platform.OS === 'android' ? 'monospace' : undefined }, logMessage: { flex: 1, fontSize: 13, color: t.text }, emptyLog: { paddingVertical: 18, fontSize: 13, color: t.textMuted }, lastErrorLabel: { fontSize: 12, fontWeight: '700', color: t.textSecondary, marginTop: 4 }, lastError: { fontSize: 13, lineHeight: 19, color: t.danger }, metaLine: { fontSize: 12, lineHeight: 18, color: t.textMuted, marginTop: 2 }, helpHeading: { fontSize: 15, fontWeight: '700', color: t.text, marginTop: 8 },
  })
}
