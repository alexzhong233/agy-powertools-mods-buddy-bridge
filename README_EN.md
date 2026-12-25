# agy-powertools-mods-buddy-bridge

An independent companion mod (adapter id `buddy-bridge`, v0.2.4): it bridges the user's **local** `codebuddy` and `opencode` CLIs into Powertools' native Subagents panel and official MCP through the Companion Subagent Adapter Protocol v1 (`subagent-adapter.json` + `adapter.mjs`), and keeps an Aux-Pane Sidecar for local monthly credit tracking, Companion quota, CLI status, and settings.

## Features

- **Native dual-backend subagent**: registered via `subagent-adapter.json` (schemaVersion 1, `defaultModel: codebuddy/default`) and served by `adapter.mjs`, exposed in Powertools' native Subagents panel and official MCP endpoints (`mod:buddy-bridge::default` / `mod:buddy-bridge::<model>`); probes both `codebuddy` (`codebuddy/default`, `codebuddy/<slug>`) and `opencode` (`opencode/default`, `opencode/<provider/model>`), and is available when either CLI is usable.
- **Per-model routing**: `codebuddy/*` and legacy unprefixed slugs run CodeBuddy over ACP stdio (`codebuddy --acp --acp-transport stdio`, with the `codebuddy/` prefix stripped automatically); `opencode` / `opencode/*` run the OpenCode CLI (`opencode run --format json`, `--session` resume, `--auto` for `workspace-exec`/`full-access`).
- **ACP images & live steering**: declares `capabilities.images: true` and `capabilities.steering: true`. Supports base64, data URL, and local image paths (including an allowlist for raster images inside `~/.gemini/antigravity/brain/<id>/.user_uploaded/` with symlink-escape rejection); supports mid-run `steer` via `session/cancel` followed by continuation, and forwards ambiguous `session/request_permission` prompts as `question` / `question_reply`.
- **Four permission tiers**: `read-only` (read-only allowlist), `workspace-write` (workspace boundary guard, shell tools disabled), `workspace-exec` (`--permission-mode auto` security reviewer + workspace write-path boundary guard), and `full-access` (`bypassPermissions` while keeping CodeBuddy's HIGH/CRITICAL guard).
- **Safety guard**: sensitive paths (`.git/hooks`, `.git/config`, `~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.kube`, `~/.gemini/antigravity` (read-only raster image attachments under `brain/<id>/.user_uploaded/` are allowed without symlinks), `.env`/`.env.*`) and high-risk commands (`sudo`, `git branch -D`, `curl/wget ... | sh/bash/zsh/iex`, global `npm/pnpm/yarn -g`) are blocked with an explicit `permission-denied` error event and non-zero exit code — never a silent fake success.
- **Companion quota**: declares `capabilities.quota: true` and serves `action: "quota"` with a monthly quota pill (`remainingFraction`, `usedCredits`, `totalCredits`, `resetsAt`, `detail`, `tone`).
- **Persistent probe cache**: probed model catalogs are cached at `plugin_data/agy-powertools-mods-buddy-bridge/probe-cache.json` (60s TTL) and refreshed after `probe` and successful `run` calls.
- **Model credit multipliers**: model catalog entries prefer local storage metadata and fall back to a built-in multiplier map for `description` (e.g. `x0.00 credits`, `x0.11 credits`, `x0.33 credits`, `x0.69 credits`).
- **Aux-Pane sidecar**: focused on monthly local credit tracking, CLI/catalog status, monthly credit limit & reset day settings, and a manual GitHub Release update check.
- **Automatic settings migration**: data directory defaults to `~/.gemini/config/plugin_data/agy-powertools-mods-buddy-bridge`; when its `settings.json` is missing but `agy-powertools-mods-codebuddy/settings.json` exists, settings (`monthlyCredits`, `resetDay`, etc.) are migrated, read, and persisted automatically.
- **Zero dependencies**: installer and runtime use only Node.js built-in modules.

## Enable in Powertools

After installation, turn on the explicit trust switch before Powertools loads `subagent-adapter.json` and runs `adapter.mjs`:

Settings -> Advanced -> Companion Mods -> Enable as subagent backend.

Once enabled, pick Buddy Bridge in the native Subagents panel, or call it through the official MCP tools `mod:buddy-bridge::default` (default `codebuddy/default`) / `mod:buddy-bridge::<model>`. While the switch is off, `adapter.mjs` is not executed and the local CLI is not invoked.

## Requirements

Node.js **>= 22.13**. On Windows this can come from `node` on PATH or from `%APPDATA%\Antigravity\bin\agy-node.cmd`.

## Install

The plugin is copied to `~/.gemini/config/plugins/agy-powertools-mods-buddy-bridge/`, and only `plugins["agy-powertools-mods-buddy-bridge"] = { "enabled": true }` is written into `~/.gemini/config/config.json`. Installation copies runtime files including `subagent-adapter.json`, `adapter.mjs`, `lib/*.mjs` (including `codebuddy-acp`, `safety-guard`, `probe-cache`, `opencode-bridge`), and the Sidecar.

### Windows (PowerShell)

```powershell
powershell -ExecutionPolicy Bypass -File .\install.ps1
```

The wrapper is ConstrainedLanguage-safe: it uses only basic cmdlets and checks `node` on PATH first, then `%APPDATA%\Antigravity\bin\agy-node.cmd`. If that `agy-node.cmd` path contains non-ASCII characters or is broken, the installer patches the **installed copy** of `sidecars/codebuddy/sidecar.json` to use the verified local Node executable. The source directory is never modified.

### macOS / Linux (POSIX sh)

```sh
sh ./install.sh
```

The wrappers use LF line endings and depend only on POSIX `sh`.

### Node directly

```sh
node scripts/install.mjs --home /path/to/home --json
```

Common flags: `--home PATH` (defaults to the current user's home), `--json` (machine-readable output), `--help`.

## Uninstall

```powershell
powershell -ExecutionPolicy Bypass -File .\uninstall.ps1
# Also delete the plugin state directory:
powershell -ExecutionPolicy Bypass -File .\uninstall.ps1 -PurgeData
```

```sh
sh ./uninstall.sh
sh ./uninstall.sh --purge-data
```

```sh
node scripts/uninstall.mjs --purge-data --json
```

Uninstall removes the plugin directory and its config entry. `plugin_data/agy-powertools-mods-buddy-bridge` is deleted **only** when `--purge-data` / `-PurgeData` is passed explicitly.

## Build a release

```sh
node scripts/build-release.mjs
```

This writes `dist/agy-powertools-mods-buddy-bridge-v<version>.tar.gz`, `dist/agy-powertools-mods-buddy-bridge-v<version>.zip` (pure Node, no external tools), and `dist/SHA256SUMS.txt` (plus per-archive `.sha256` files), then prints a JSON summary. Required files (including all new `lib/*.mjs`) and a zero-symlink bundle are validated first.

## Security and privacy disclosure

- **`adapter.mjs` runs only after explicit trust opt-in**: Powertools loads `subagent-adapter.json` and executes `adapter.mjs` only after the user enables "Enable as subagent backend"; while off, the local CLI is not invoked.
- **Manual-only update check**: clicking "Check updates" in the Aux-Pane performs a read-only GET request to `api.github.com/repos/alexzhong233/agy-powertools-mods-buddy-bridge/releases/latest`; no background polling occurs, and remote code is never downloaded or executed.
- **Read-only `~/.codebuddy`**: only `settings.json`, `local_storage/*.info` and `projects/*.jsonl` are read for model and credit information; that directory is never written.
- **Local CLIs only**: every subagent action goes through the `codebuddy` / `opencode` CLI the user installed. This plugin makes no remote model calls and does not upload those files.
- **Zero Antigravity credential access**: no OAuth token or Antigravity credential is read, transmitted, or stored.
- **Zero app.asar / Powertools writes**: Antigravity and Powertools installation files are never modified.
- **Scoped state**: plugin state lives only in `plugin_data/agy-powertools-mods-buddy-bridge`; it survives uninstall unless explicitly purged.
- **Install write scope**: only `~/.gemini/config/plugins/agy-powertools-mods-buddy-bridge/` and one entry in `~/.gemini/config/config.json`. Symlinked paths are rejected and the source directory is never mutated.
- **No dependencies, no hardcoded personal paths**: no user-specific absolute paths appear in the scripts.

## License

MIT. See [LICENSE](LICENSE).
