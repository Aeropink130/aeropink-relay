# Windows alpha setup

This guide describes a **fresh, isolated** v0.2.2-alpha installation. Do not upgrade or stop an existing installation. Do not use a real work repository or the bot/data directory of any existing Relay instance.

## Prerequisites

Windows, Node.js 24+, Git, Grok Build installed and authenticated, and a separate Telegram bot created through BotFather. Your Windows PC needs internet access and must remain online.

## Build in a new folder

```powershell
git clone https://github.com/Aeropink130/aeropink-relay.git relay-alpha
Set-Location relay-alpha
npm ci
npm run typecheck
npm test
npm run coverage
npm run build
$relay = (Resolve-Path .\dist\cli.js).Path
$env:AEROPINK_RELAY_HOME = Join-Path $env:LOCALAPPDATA ("aeropink-relay-alpha-" + [guid]::NewGuid())
node $relay doctor
node $relay setup
```

Use the same isolated data directory in each shell for this instance. Store the path privately. The default directory is not suitable for parallel testing of versions. If npm blocks dependency scripts, review their provenance and npm's script approval settings before allowing any scripts. The shared ACP mode does not use the original terminal's pseudoconsole.

Enter the dedicated bot token in the hidden setup prompt. Send the generated pairing code to the bot in a private chat. Never share the token or code.

## Shared session

```powershell
Set-Location C:\path\to\disposable-project
node $relay grok --shared
```

In Telegram, use /sessions and /select to choose your session. Send a plain text instruction while idle. /result shows the last visible result, /stop requests cancellation, and /pause blocks new Telegram prompts. The original terminal mode (`grok`) is notification-only; dedicated remote ACP mode is `grok --acp --remote`.

Use `node $relay attach` to reconnect to a live shared agent and `node $relay history` to review locally stored visible history. Explicit recovery uses `node $relay grok --shared --resume <session-id>` only when the agent advertises recovery capabilities. Replace placeholders with your own session ID. Recovery is not yet validated with the real agent in this version.

Ctrl+D detaches. /shutdown stops the shared owner; it is not the same as detaching. Never stop a coordinator belonging to another installation.

## Data and permissions

Remote approval is disabled. Grok can use internal tools without a Relay permission request. Relay is not a sandbox. Telegram bots lack end-to-end encryption; don't send sensitive information. SQLite history and logs are private local data, not release artifacts.

Schema version 3 is introduced in v0.2.2. Do not migrate an active database. No live upgrade or rollback procedure is supported by this alpha guide. Use fresh test data only.

## Validation pending

Real agent permission behavior, recovery after restart, actual cancellation confirmation, concurrent real sessions, response delivery and 24-hour stability must be tested with a dedicated bot, disposable project and isolated storage. Simulated tests do not replace real validation. See [security](../SECURITY.md) and [changelog](../CHANGELOG.md).
