# Security policy

## Reporting a vulnerability

Do not publish vulnerability details in a public issue. Use the private security reporting process provided by the source repository host. No separate support address is configured.

A useful report includes:

- what an attacker can do, and what they need first (a crafted link or file, a malicious website, code already running on the computer)
- the steps or a small test that shows it, and the Lightning version and operating system
- a suggested fix, if you have one

## What to expect

These are goals rather than promises:

- a reply within a week
- an assessment, and a planned fix or an explanation, within a few weeks
- a release once the fix is ready; automatic update delivery is not configured

The advisory is published once the fix has been released, with credit to you unless you'd rather stay anonymous. Please keep the details private until then.

## Supported versions

Security fixes are made on the current source branch. No in-app update feed is configured; obtain new builds from the distribution channel you use.

## Scope

In scope:

- the Lightning app for macOS, Windows, and Linux, including its download, torrent, and update code
- the browser extension in `extension/`
- the release workflows and build setup in this repository

Out of scope:

- the landing page, unless the problem affects people downloading Lightning
- problems in a dependency that Lightning doesn't expose (please report those upstream)
- a malicious server sending the wrong content for a link you chose to download, unless Lightning makes it worse (for example, by writing outside the folder you picked)
