<p align="center">
  <img src="build/icon.png" width="128" alt="Lightning icon">
</p>

<h1 align="center">Lightning</h1>

<p align="center">
  Download files and torrents faster by combining all your internet connections.<br>
  The app combines Wi-Fi, Ethernet, mobile networks, and other available connections to boost download speeds.
</p>

<p align="center">
  <a href="https://">Download</a> ·
  <a href="#features">Features</a> ·
  <a href="#troubleshooting">Troubleshooting</a> ·
  <a href="#how-it-works">How it works</a> ·
  <a href="#build-from-source">Build</a>
</p>

<p align="center">
</p>

<p align="center">



</p>


## Features

### Multi-network downloads

- Combine multiple internet connections for faster downloads
- Enable or disable networks during a download
- Rename networks and customize their colors
- Download file chunks in parallel across connections
- Balance chunks across connections, with faster networks handling more of the download
- Automatically adjust parallel streams to network, server and disk performance
- Race slow chunks on idle connections to avoid a slow finish
- View live speeds, time remaining and per-network progress

### Browser integration

- Capture downloads or send individual links to Lightning
- Download files using your browser’s authenticated session
- Exclude websites and skip small files

### Download management

- Download direct links, magnet links, `.torrent` files and Usenet NZBs
- Select torrent files before or during a download
- Pause and resume supported downloads across restarts
- Automatically reconnect downloads after sleep
- Replace expired links without losing progress
- Queue downloads and configure concurrent downloads
- Pause, resume, retry or remove downloads in bulk

### Bandwidth controls

- Set global and per-network speed limits
- Switch to Slow mode for calls and streaming
- Set daily, weekly or monthly data allowances
- Schedule downloads by time and day

<a id="set-up-more-than-one-network"></a>

## Troubleshooting

If your problem isn't covered here, open an issue.

<details>
<summary><strong>Windows says "Windows protected your PC"</strong></summary>
<br>

The installer isn't code-signed yet. Click **More info**, then **Run anyway**.

</details>

<details>
<summary><strong>A second network doesn't make downloads faster</strong></summary>
<br>

Lightning adds speed only when each network reaches the internet through its own connection. Wi-Fi from your home router plus a phone tethered over USB works. Wi-Fi and Ethernet plugged into the same router doesn't: both share one connection, so the total stays the same.

VPN, virtual, and isolated adapters show up in Lightning too, so check each network's latency and speed there.

</details>

<details>
<summary><strong>A network doesn't appear in Lightning</strong></summary>
<br>

Lightning can use any connection your operating system shows as a network adapter.

- **iPhone on macOS**: in **System Settings › Network**, open **iPhone USB** and turn off **Disable unless needed**
- **Android on macOS**: install TetherKit, as described below
- **Phone on Windows**: install your phone maker's driver if the phone doesn't appear in Network Settings

</details>

<details>
<summary><strong>Windows uses only one network</strong></summary>
<br>

If Windows turns Wi-Fi off when Ethernet is plugged in, open the Group Policy Editor (`gpedit.msc`), go to _Computer Configuration_ › _Administrative Templates_ › _Network_ › _Windows Connection Manager_, and set **Minimize the number of simultaneous connections to the Internet or a Windows domain** to **Disabled**.

If both stay connected but one sits idle in Lightning, Windows may be sending its traffic out the other network. Add your setup to #65.

</details>

<details>
<summary><strong>A network stays idle after reconnecting a phone</strong></summary>
<br>

Pause the download, then resume it.

</details>

<details>
<summary><strong>Downloads to a hard drive are slow</strong></summary>
<br>

Leave **Streams** on **Auto** in **New download**. Auto lowers the streams when the disk can't keep up; a fixed number doesn't.

</details>

### Use an Android phone over USB on macOS

macOS has no driver for RNDIS, the protocol Android's USB tethering uses, so the phone charges but no network adapter appears. [TetherKit](https://github.com/XiaoMiku01/TetherKit) is an open-source app that adds one without a kernel extension.

1. Install TetherKit: `brew install XiaoMiku01/tap/tetherkit`
2. Connect your phone over USB.
3. On the phone, open **Settings › Network & internet › Hotspot & tethering** and turn on **USB tethering**.
4. Open TetherKit. On first run, approve its helper with your password.
5. Pick your phone, click **Connect**, then apply the IP settings.
6. Open Lightning. The phone appears in the networks list.

Thanks to [@XiaoMiku01](https://github.com/XiaoMiku01) for building and open-sourcing TetherKit.

## How it works

Lightning downloads different parts of the same file through each internet connection you select, then assembles them on disk.

For direct downloads, Lightning uses HTTP range requests to fetch chunks in parallel. Streams take new chunks from a shared queue as they finish, so faster connections handle more of the file. Lightning adjusts stream counts to network, server and disk performance. Near the end, idle streams can race slow chunks; the first to finish wins. Servers without range support use a single stream.

For torrents, Lightning distributes peer connections across your selected networks. New peers connect through the network with the fewest peers.

For Usenet NZBs, Lightning shares your news server account's connections evenly across your selected networks. Each article is decoded and written straight to its place in its file; articles the server no longer has are left as gaps. Lightning doesn't repair or unpack downloads.

Each network needs its own internet connection to add bandwidth. Lightning combines connections for its own downloads and requires no VPN or virtual network adapter.

## Build from source

You need Node.js 22.13 or later and npm 9 or later.

Clone the source repository, then install dependencies and run:

```bash
npm ci
npm run dev
```

| Command                   | What it does                                                  |
| ------------------------- | ------------------------------------------------------------- |
| `npm run test:e2e:smoke`  | Playwright smoke tests                                        |
| `npm run test:e2e`        | The full end-to-end suite                                     |
| `npm run build:mac`       | Creates macOS packages in `dist/`                             |
| `npm run build:win`       | Creates the Windows installer in `dist/`                      |
| `npm run build:unpack`    | Creates an unpacked app for the current platform in `dist/`   |
| `npm run build:linux`     | Creates AppImage, `.deb`, `.rpm` and `.tar.gz` in `dist/`     |
| `npm run build:extension` | Builds the Chrome and Firefox extensions in `extension/dist/` |

Run platform packaging commands on the corresponding operating system. Local builds are unsigned unless signing credentials are configured. [CONTRIBUTING.md](CONTRIBUTING.md) covers packaging requirements, extension setup and testing.

## Contributing

Start with open issues, or contribute a reproducible bug report, a fix, network compatibility testing or documentation improvements.

See [CONTRIBUTING.md](CONTRIBUTING.md) for setup, required checks and pull request guidance. For a substantial feature, open an issue to discuss the approach before implementing it.

## Acknowledgements

macOS signing and notarization are configured through the release workflow when signing secrets are available.

## License

See [LICENSE](LICENSE) and [THIRD_PARTY_NOTICES](THIRD_PARTY_NOTICES).
