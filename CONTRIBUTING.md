# Contributing to Lightning

Thanks for taking a look at Lightning. It's a small project, so the process is intentionally lightweight.

## Setup

```bash
npm ci
npm run dev
```

Requires Node.js 22.13+ and npm 9+, on Windows, macOS, or Linux.

## Packaging

Run packaging commands on the corresponding operating system. Packages are written to `dist/`.

- **macOS**: `npm run build:mac` creates Intel and Apple silicon `.dmg` and `.zip` packages. Unpacked apps are in `dist/mac/Lightning.app` and `dist/mac-arm64/Lightning.app`.
- **Windows**: `npm run build:win` creates one installer for x64 and ARM64. `npm run build:unpack` creates an unpacked app for the current architecture; run `dist/win-unpacked/lightning.exe`.
- **Linux**: `npm run build:linux` creates AppImage, `.deb`, `.rpm` and `.tar.gz` packages for x86_64 and ARM64. RPM packaging requires `rpmbuild`; the release workflow installs it through the `rpm` package.

Local builds are unsigned unless signing credentials are configured.

## Browser extension

Build both browser variants:

```bash
npm run build:extension
```

For Chrome, enable **Developer mode** at `chrome://extensions`, choose **Load unpacked**, and select `extension/dist/chrome`.

For Firefox, open `about:debugging#/runtime/this-firefox`, choose **Load Temporary Add-on**, and select `extension/dist/firefox/manifest.json`. Temporary add-ons are removed when Firefox restarts.

Keep Lightning running to test download capture. Rebuild and reload the extension after changing its source.

## Before opening a PR

```bash
npm run lint
npm run typecheck
npm run format
npm run test:e2e:smoke
```

CI runs these checks on every pull request, with formatting checked rather than applied â€” if it flags something, `npm run format` fixes it.

`main` takes changes by pull request only: direct pushes and force-pushes are rejected, and CI has to be green before a PR can merge.

Please describe how you checked your change manually (which URL/file size/interfaces you tried) in the PR description.

## End-to-end tests

On Linux, Electron needs a display even when the test window is hidden. In a headless environment, install Xvfb and run:

```bash
xvfb-run --auto-servernum --server-args="-screen 0 1280x1024x24 -noreset" npm run test:e2e:smoke
```

`e2e/` drives the real built app through the same `window.lightning` API the renderer uses, against a local test server that can drop, stall, corrupt or hold any response at an exact byte. Every test also runs automatic checks: a `completed` download must match the source byte for byte, and anything else must leave no file, part files or open handles behind. The app's window stays hidden while tests run.

```bash
npm run test:e2e:smoke          # smoke tests run on every PR
npm run test:e2e                # everything, including @disk and @chaos
LIGHTNING_CHAOS_RUNS=50 npx playwright test e2e/chaos.spec.ts   # more random sequences
LIGHTNING_CHAOS_SEED=<seed> npx playwright test e2e/chaos.spec.ts  # replay a chaos failure
```

Tests build the app first; set `LIGHTNING_E2E_SKIP_BUILD=1` when `out/` is already fresh. Known bugs are written as `test.fail(...)` â€” when a fix lands, Playwright reports the test as unexpectedly passing, and the marker comes off. Retries are deliberately off: a download test that passes only on a retry has found a race.

## Making changes

- Keep PRs focused â€” one fix or feature per PR is easier to review than a bundle of unrelated changes.
- Match the existing code style (enforced by `eslint`/`prettier`, run `npm run format` before committing).
- If you're changing download/networking behavior (`src/main/download/`, `src/main/network/`), explain the reasoning in the PR â€” a lot of the logic there (resume/retry/stall handling) exists to avoid subtle data-corruption bugs, so tradeoffs matter more than usual.
- UI changes: a screenshot or short screen recording in the PR description is very helpful.

## Releasing

Local packaging commands build installers and archives but do not publish them. The project has no configured website, support destination or update feed, so release publishing and in-app update checks remain disabled until those destinations are configured in `src/shared/brand.ts`.

Version changes still require a matching entry in `docs/changelog.js`. Signing secrets are required for signed macOS and Windows distribution.

## Reporting bugs

When reporting a bug in the source repository, include:

- Operating system and version
- What you were downloading (URL if it's public, or roughly: file size, server type)
- Which network interfaces were involved
- Console/error output if there was a crash

## Ideas / feature requests

Open an issue to discuss before writing a lot of code â€” happy to talk through approach first, especially for anything touching the chunking/resume logic.

