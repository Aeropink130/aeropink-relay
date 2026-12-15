# Aeropink Relay

**Your coding agent. Wherever you are.**

A Windows-local bridge between Grok Build and Telegram. Start a coding session on your PC, step away, and continue the same conversation from your phone.

[![Experimental alpha](https://img.shields.io/badge/release-v0.2.2--alpha-7C3AED)](https://aeropink.dev) ![Windows](https://img.shields.io/badge/platform-Windows-141218) ![Node.js](https://img.shields.io/badge/Node.js-24%2B-141218)

> **Experimental public alpha — not ready for production.** Real-world validation of v0.2.2 and the agent permission audit are pending. Use only an isolated Windows VM or disposable Windows user account without access to valuable files, credentials or production systems, a disposable project, separate Relay data directory and dedicated test bot. A separate project folder alone is not a sandbox. Remote approval is disabled, but Grok may execute its own tools without requesting ACP permission.

## Why Relay?

- Shared ACP sessions: Windows and Telegram are two interfaces to the same Grok Build conversation.
- Detach and reconnect to a live agent without starting a new conversation.
- Explicit session recovery when the agent advertises resume or load support; no silent fallback to a new conversation.
- Concurrent sessions across independent projects, with one active instruction per session.
- Completion notifications, visible response history and session selection on Telegram.
- No additional Relay server, public inbound port or tunnel. Your PC must remain online; Telegram and Grok still use their respective services. Existing provider charges and terms apply.

Grok Build is the only supported agent today. The original terminal mode provides notifications but does not accept remote text.

## Requirements

Windows, Node.js 24 or newer, Grok Build installed and authenticated (`grok.exe` in PATH), internet access and a dedicated Telegram bot. Git is needed to clone the source. The current CLI output is primarily Spanish.

## Getting started (isolated source build)

These instructions are intended for experimental testing only. Use a fresh checkout and a fresh data directory; do not install over a running Relay instance.

```powershell
git clone --branch v0.2.2-alpha https://github.com/Aeropink130/aeropink-relay.git relay-alpha
Set-Location relay-alpha
npm ci
npm run typecheck
npm test
npm run build
$env:AEROPINK_RELAY_HOME = Join-Path $env:LOCALAPPDATA ("aeropink-relay-alpha-" + [guid]::NewGuid())
$relay = (Resolve-Path .\dist\cli.js).Path
node $relay doctor
node $relay setup
```

Create a dedicated bot with Telegram's BotFather, enter its token in the local setup prompt (never on the command line), and send the displayed pairing code to that bot in a private chat. Keep the same isolated data directory for every shell used by this alpha instance; record the path locally, not in Git. Never reuse a bot consumed by another Relay process.

Open a disposable test project and start the shared session:

```powershell
Set-Location C:\path\to\disposable-project
node $relay grok --shared
```

From Telegram, use `/sessions`, `/select` with the desired session ID, then send a normal text instruction while the session is idle. `/result` shows the last visible result; `/stop` requests cancellation; `/pause` blocks new Telegram instructions.

From the same isolated environment:

```powershell
node $relay attach
node $relay history
node $relay sessions
node $relay status
```

To recover a terminated conversation, use `node $relay grok --shared --resume <session-id>` with your own session ID only if the agent supports it. Pending or uncertain instructions are never replayed automatically. Ctrl+D detaches from a shared console; `/shutdown` in that console stops its owner.

See [Windows setup](docs/instalacion-windows.md), [architecture](ARCHITECTURE.md), [security](SECURITY.md) and [changelog](CHANGELOG.md). Some reference documentation remains in Spanish.

## What's new in 0.2.2?

Visible responses up to 1 MiB (UTF-8), explicit truncation and transfer status, numbered Telegram messages or a text attachment above 24 KiB, preserved code formatting, safer startup handling of old Telegram updates, explicit history repair and clearer cancellation states. SQLite schema version 3 is not intended for a live in-place upgrade.

## Validation and safety

The development team reported 125 passing automated tests and 90.81% line coverage. Automated tests use simulated integrations; these figures are not independent security certification or real-agent validation. Real recovery, cancellation, long-running stability and permission behavior are still under review.

Telegram bot conversations are not end-to-end encrypted. Prompt text and visible results may pass through Telegram servers and the agent provider. Do not send secrets, personal data or confidential source code. Local logs and SQLite history are sensitive. DPAPI protection of the bot token is scoped to the Windows user and is not a defense against processes running under that same account. Relay is not a sandbox or permission boundary.

## License and availability

Licensed under the [MIT License](LICENSE). Free to use, modify and redistribute under its terms. Third-party components retain their own licenses. The first distribution is source-only; no standalone executable, installer or npm package is provided. See [GitHub Releases](https://github.com/Aeropink130/aeropink-relay/releases) for the alpha source archive.

An independent experiment by [Aeropink](https://aeropink.dev). Not affiliated with xAI or Telegram.

*Built out of curiosity.*
