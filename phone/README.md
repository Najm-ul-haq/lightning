# Lightning Phone Companion App

Android companion app for Lightning that downloads chunks over mobile cellular data and streams them to the desktop over local Wi-Fi.

## Architecture

- **Control plane**: WebSocket over Wi-Fi (`wss://<LAN_IP>:<PORT>/phone`), authenticated by SHA-256 TLS certificate fingerprint and HMAC-SHA256 challenge-response.
- **Data plane**: HTTP range requests over Cellular network (`network.socketFactory` + cellular DNS). Block data frames never cross the React Native JavaScript bridge.
- **TLS Security**: `PinnedTrustManager` and `PinnedHostnameVerifier` enforce constant-time SHA-256 comparison of the leaf certificate against the pinned fingerprint from the QR pairing payload.
- **Service**: Runs as an Android Foreground Service (`foregroundServiceType="dataSync"`) holding partial wake lock and Wi-Fi performance lock during active transfers.

---

## Required Tooling

- **JDK**: Java 17 (`JAVA_HOME` pointing to JDK 17)
- **Android SDK**: API 35 (`compileSdk 35`, `targetSdk 34`, `minSdk 26`)
- **Build Tools**: `35.0.0`
- **NDK**: `26.1.10909125`
- **CMake**: `3.22.1`

---

## Windows PowerShell Commands

### 1. Install JavaScript Dependencies
```powershell
cd phone
npm install
cd ..
```

### 2. Generate Wrapper & Keystore (if not present)
```powershell
cd phone\android

# Generate Gradle wrapper JAR (Gradle 8.10.2)
gradle wrapper --gradle-version 8.10.2

# Generate debug keystore
keytool -genkey -v -keystore app\debug.keystore -storepass android -alias androiddebugkey -keypass android -keyalg RSA -keysize 2048 -validity 10000 -dname "CN=Android Debug,O=Android,C=US"
```

### 3. Run Kotlin JVM Unit Tests
```powershell
.\gradlew.bat test
```

### 4. Build Self-Contained Debug APK
```powershell
# Bundles index.android.bundle into app-debug.apk automatically via debuggableVariants = []
.\gradlew.bat assembleDebug
```
*Output APK*: `phone\android\app\build\outputs\apk\debug\app-debug.apk`

### 5. Install on Device via ADB
```powershell
adb install -r app\build\outputs\apk\debug\app-debug.apk
```
