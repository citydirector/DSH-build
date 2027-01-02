# DSH-build

**English** · [简体中文](README.zh-CN.md)

[![Build DSH](https://github.com/citydirector/DSH-build/actions/workflows/build-harness.yml/badge.svg)](https://github.com/citydirector/DSH-build/actions/workflows/build-harness.yml) [![Release](https://img.shields.io/github/v/release/citydirector/DSH-build?include_prereleases&label=release)](https://github.com/citydirector/DSH-build/releases) [![License: MIT](https://img.shields.io/badge/license-MIT-green)](LICENSE) [![DSH build](https://img.shields.io/badge/DSH%20build-Windows%20portable%20·%20desktop-blue)](https://github.com/topics/dsh-plugin)

Portable Windows builds of [deepseek-harness](https://github.com/deepseek-ai/deepseek-harness): pulled, patched, built, smoke-tested, and released automatically, following upstream daily.
Downloads are in [Releases](https://github.com/citydirector/DSH-build/releases).

| Artifact | For |
|---|---|
| `dsh-desktop-win64-*.zip` | **Desktop (recommended)**: Electron window + bundled runtime, unzip and run |
| `dsh-portable-win64-*.zip` | Portable: no Electron, uses your browser, about half the size |
| `dsh-npm-tarballs-*.zip` | Every `@deepseek-ai/dsh` package as a tarball, for offline or self-hosted registries |

---

## What we change on top of upstream

Upstream ships installers, writes to the user profile, and has a few problems that only show up in a portable Windows package. This is **every** change this repo makes. Each one is its own script with a regression test, and each fails the build when its upstream anchor drifts, so nothing ships half-patched.

> Legend: 🟢 portable　🔵 desktop　·　**source** = patches upstream TS before the build　**built** = patches compiled lib after the build

### 1. Portable by design

| Change | Effect | Pkg | Script |
|---|---|---|---|
| All state inside the folder | `DSH_HOME` and Electron's userData / cache / logs live in `data/`; unset `XDG_*` variables point at `data/xdg/`, so XDG-following plugins (e.g. billion-context) stay inside too, and the Node process such plugins spawn is pinned to the bundled runtime (`BILLION_CONTEXT_NODE`). No registry, nothing in the user profile; delete the folder to uninstall | 🟢🔵 | `dsh-launcher.cs` · `patch-desktop-portable.mjs` (source) |
| No forced official update | Self-built desktop never polls Platform or shows the mandatory-update overlay; the package has no electron-updater feed | 🔵 | `patch-desktop-update.mjs` (source) |
| Directory-only build | Skips installer preflight and NSIS setup. Native Windows helpers still need their build tools on CI. | 🔵 | `patch-desktop-toolchain.mjs` (source) |

### 2. Updates and plugins

| Change | Effect | Pkg | Script |
|---|---|---|---|
| In-place updater | `update.exe` checks Releases, backs up, and replaces files in place, keeping `data/`; main / dev channels | 🟢🔵 | `dsh-updater.cs` |
| Glue-only updates still arrive | Besides the upstream commit in `VERSION`, packages carry this repo's fingerprint in `GLUE`, so patch, launcher, or updater fixes count as new versions | 🟢🔵 | `dsh-updater.cs` · `ci/` |
| **Plugins follow the runtime** | Before replacing files, checks profile plugins against the new runtime and finds compatible versions for the ones it would break; afterwards upgrades them through the official `dsh plugin add`, which rolls back on failure | 🟢🔵 | `plugin-refresh.mjs` · `dsh-updater.cs` |
| Manual plugin update | `update.exe --plugins` moves every plugin to its newest compatible version | 🟢🔵 | same |
| Desktop plugin startup | Reuse five loader builtins already exposed by the host. Preserve the native policy, Cordis registration order and original fallback. Opt in with `DSH_DESKTOP_FAST_BOOT=1`. | 🔵 | `patch-desktop-plugin-boot.mjs` (built) |
| `dsh plugin` works in portable | Upstream's CLI expects pnpm on PATH; the portable package only had node, so `dsh plugin` always failed with "pnpm was not found". It now ships pnpm (upstream's version) | 🟢 | `dsh-plugin-cli.mjs` · `assemble-runtime.ps1` |
| No "new version available" nag from pnpm | The bundled pnpm's update-notifier phones home after `install` / `add` and suggests upgrading, but the shipped version is pinned to upstream and must not be bumped on its own (`12.x` fails `pnpm run` inside the workspace). Both pnpm entry points — portable `dsh plugin` and the desktop plugin panel — set `PNPM_CONFIG_UPDATE_NOTIFIER=false` | 🟢🔵 | `dsh-plugin-cli.mjs` · `patch-desktop-pnpm-notifier.mjs` (source) |
| Session migration v2/v3 → v4 | Upstream's migrator bundled into one file, run once per version on first start; skipped in milliseconds when everything is already v4 | 🟢🔵 | `build-migrator.mjs` · `dsh-launcher.cs` |
| Restore built-in session modes | Expose Minimal at build time. On upgrade, restore missing Legacy and Chat preferences for recognized older profiles while preserving saved defaults. | 🟢🔵 | `patch-minimal-preset.mjs` · `migrate-profiles.mjs` · `lib/profile-compat.mjs` |
| Desktop's standalone Node follows the build | Upstream pins `primary-runtime`'s standalone Node (the one `load_workspace_dependencies` hands to the agent, and the one plugin child processes get via `BILLION_CONTEXT_NODE`) at 24.22.3. It now follows the Node the build ran on — CI's `engines.node` line, currently 26 — with hashes taken from that release's official `SHASUMS256.txt`; it only ever upgrades. The desktop host and plugins themselves still run on Electron's built-in Node (24.22.3 in Electron 44), which follows upstream's Electron | 🔵 | `patch-desktop-node-runtime.mjs` (source) |

### 3. Official features, bundled

| Change | Effect | Pkg | Script |
|---|---|---|---|
| computer-use | Computer Use is a **complete, default-on** feature for new profiles: on upstream after 51a46e154 it is built in (`dsh-web-app`'s `cua.patch.yml`, `ui-cua` `enabled` defaults to true) and the build fails if that default or any runtime row changes; on older upstream the `dsh-cua-bundle` chain (registry + `dsh-cua` + platform provider) is added to the default templates; the helper is built in CI with upstream's own packaging steps and shipped as a complete `native/bin/win-x64` tree, so user machines need no SDK and no network build; app permissions are still requested at runtime, never pre-granted | 🟢🔵 | `patch-cua-defaults.mjs` (source) · `patch-desktop-computer-use.mjs` (source) · `cua-helper.mjs` · `patch-dep.mjs` |
| browser-use | Registry + runtime + chrome-devtools-mcp provider bundled | 🟢🔵 | `patch-desktop-browser-use.mjs` (source) · `patch-dep.mjs` |
| DevTools for embedded pages | Packaged webview guests open their own DevTools with F12 / Ctrl+Shift+I (`DSH_DESKTOP_GUEST_DEVTOOLS=0` turns it off) | 🔵 | `patch-desktop-guest-devtools.mjs` (source) |

> Why bundle instead of installing into a profile: upstream plugins pin their peer to an **exact** version, so a profile copy fails the compatibility gate on every harness release. `check-peer-pins.mjs` keeps watching that constraint.

**Computer Use details.** Current versions use the chain built into `dsh-web-app`. Older versions use `@deepseek-ai/dsh-cua-bundle`, which registers the provider registry and, on Windows, the `dsh-cua-windows` native provider (`native/bin/win-x64/dsh-cua-windows.exe`, a .NET Framework 4.8 helper published by upstream's own steps). The old `computer-use-cua-driver-*` packages stay on disk so existing custom profiles still resolve, but no default profile row mounts them anymore — one profile carries one chain. On Windows the native provider is strongest for UIA actions; system input (clicks/keys into a real app) needs the target window in the foreground, which is why the plugin asks for per-app permission instead of claiming full background control. Existing profiles are only migrated when the row matches a shape we can prove we shipped: the legacy native row (`- id: computer-use-cua-native` plus the old native package name — exactly what the shipped desktop profile wrote under `- insert:`) and the legacy `computer-use-cua-driver-mcp` row, whose id and package name appear in upstream's own session snapshot. Plugin rows nested under `- insert:` are recognized at any indent, and the paired `- id: computer-use` registry row in the same block is removed with them (the bundle brings its own `cua-provider-registry`; two instances would collide). Explicit `disabled: true`, custom `config:` blocks, rows with extra keys, and rows carrying user comments are all left untouched with a warning, and a profile that already has the new chain is never modified. The migrator appends `@deepseek-ai/dsh-cua-bundle` to the profile's `dsh.profile.bundles` in `package.json`, the only entry point a bundle carrier has — mounting one as a plugin row fails the whole include apply, so a row already written that way is deleted on the next start. Rollback: remove `@deepseek-ai/dsh-cua-bundle` from the profile's `dsh.profile.bundles` (or re-add the legacy row) — the helper payload never leaves `native/bin/win-x64`. On upstream after 51a46e154 the bundle is retired: Computer Use is a built-in runtime group (registry, `dsh-cua-windows`, frame forwarding, app cast, operation animations) switched by `ui-cua`'s `enabled` setting, and upstream's own `migrateCuaBundle` turns a `dsh-cua-bundle` entry in `dsh.profile.bundles` into `ui-cua` with `enabled: true` when the profile loads, so profiles migrated by this build keep Computer Use on. Which chain a build ships is decided by `portable/lib/cua-layout.mjs`; turn it off per profile with the `ui-cua` switch in the built-in plugin settings.

### 4. Bug fixes

| Problem | Fix | Pkg | Script |
|---|---|---|---|
| Browser messages fail to render | Normalize whitespace in native constructor checks, including renamed bundler symbols. Unknown guard comparisons fail the build. | 🟢🔵 | `patch-native-code.mjs` (built) |
| v2 sessions rejected by migration | Adds the historical kind `instruction-hint` to the v2→v3 allow-list, so batch migration rejects nothing | 🟢🔵 | `patch-native-code.mjs` (built) |
| Gemini rejects tool declarations | Remove non-string enums from the final Gemini request only. Other models, stored declarations and examples retain their original constraints. | 🟢🔵 | `patch-tool-schema.mjs` (built) |
| Session write lock stops excluding | Resolve the session directory before naming the Windows semaphore or calling the shared file lock. A junction and its target now contend for one lease | 🟢🔵 | `patch-session-lock.mjs` (built) |
| Long session recovery | Pack nested tool fields as records are decoded. Validation reuses one decoded argument and yields between events. Later reads reuse at most two expanded objects per history during synchronous access. Keep the original snapshot available to background activation while a reader holds it. Check the revision before reuse and queue large files. Keep the full on-disk history. | 🟢🔵 | `patch-ptc-history.mjs` (built) |
| Cooperative frame decoding | `DSH_HISTORY_COOPERATIVE=1` checks for a yield after 4 ms at frame boundaries during Zstandard restore. The default budget remains 500 ms. | 🟢🔵 | `patch-ptc-history.mjs` (built) |
| Managed history | Share cache and I/O limits, compress cold event payloads and index validated frames for browsing. | 🟢🔵 | `patch-ptc-history.mjs` and `patch-lazy-history.mjs` |
| Browse large sessions on demand | For idle, unbranched V4 Zstandard logs from 8 MiB (2 MiB with managed history), the Web client requests up to 12 recent messages. Previews skip automatic skill lookup. Typing `/` requests commands and skills without waiting for the full history to reload. Use **Load earlier** to browse older pages. **Open fully**, sending a message or requesting slash commands restores the session and plugin state. Plugins that explicitly request an Agent can still trigger native recovery. Custom read paths, changed files and unsupported windows use native recovery. On desktop, the performance preset controls this feature. Standalone Web and portable hosts enable it by default and honor `DSH_LAZY_HISTORY=0` at launch. | 🟢🔵 | `patch-lazy-client.mjs` · `patch-lazy-history.mjs` |
| Startup and performance | Desktop settings page with Original as the default, per-option overrides, confirmed reset and one-time recovery. | 🔵 | `patch-desktop-performance.mjs` (source) |
| Optional desktop startup | Set `DSH_DESKTOP_ASYNC_MCP=1` to let eligible optional MCP servers finish connecting after startup. Tools may appear later. `DSH_DESKTOP_STARTUP_TRACE=1` records bounded phase timings under `DSH_HOME`. Both switches default to off. | 🔵 | `patch-desktop-startup.mjs` |
| Desktop session safety | The bundled persistent session service checks its storage provider and write handle before returning new or restored sessions. Missing storage raises an error. | 🔵 | `patch-desktop-persistence.mjs` |
| Desktop send receipts | Submit directly from preview and clear the draft on a successful reply. With `DSH_DESKTOP_DURABLE_PROMPTS=1` the bundled JSONL writer must first confirm the event offset. | 🔵 | `patch-desktop-prompt.mjs` and `patch-lazy-client.mjs` |
| Desktop restore and diagnostics | Opt in to frame slicing, page reuse, receipt indexing, consumed job release, equal MCP string sharing and heartbeat monitoring. | 🔵 | `patch-desktop-managed.mjs` |
| Trial desktop recovery | An optional pass rebuilds native states together. Sparse access, prompt receipt reuse and stall reports have separate switches. | 🔵 | `patch-desktop-trial.mjs` |
| Restart recovery card | Earlier reports are separate from current choices. Closing a report does not block or repeat a pending decision. | 🟢🔵 | `patch-recovery-card.mjs` (source) |
| Desktop startup fails on a reset connection | Retry the initial read of the welcome state once if the same Host is still ready and the response body was interrupted by `ECONNRESET`. | 🔵 | `patch-desktop-welcome-retry.mjs` (source) |
| Every desktop sandbox command exits `0xC0000142` | Electron is a GUI-subsystem image, so the ACL sandbox runner has no console and the restricted child dies in DLL init; the runner now calls `AllocConsole` first | 🔵 | `patch-windows-acl-runner-console.mjs` (source) |

### 5. Build plumbing (invisible, but required)

| Change | Why | Script |
|---|---|---|
| Fill and verify deployment dependencies | Copy missing packages, register plugin dependencies and check required manifests and entry points before packaging. | `patch-peers.mjs` · `patch-dep.mjs` |
| Windows CUA helper is a build artifact | Installation only `access()`es `native/bin/win-<arch>/dsh-cua-windows.exe` and never compiles. A `windows-latest` job reads the run steps of upstream's own `cua-helper-package-windows.yml` from the checkout and executes its unsigned path unchanged (locked restore + Protocol.Tests → publish → `cua-helper.json` schema 1 with per-file SHA256 and build key → zip): signing-only steps (`if: inputs.sign`) are skipped, and step outputs and `GITHUB_ENV` carry between steps as they do on GitHub; a renamed step, or an `if` / `env` expression it cannot evaluate, fails the build. The CUA packages are found under `packages/computer-use/` (upstream 51a46e154 onward) or the older `packages/experimental/`; finding neither or both fails the build. npm and portable stage it the way upstream's `release-publish.yml` does (into a fresh `native/bin/win-x64`) and re-check every file against `cua-helper.json`, in the tarball and in the installed tree; desktop uses the helper upstream's packaging rebuilds and gets the same-format `cua-helper.json`. A read-only audit (`audit-cua-source.mjs --check`) runs before every build to prove the CUA source carries no local injection | `cua-helper.mjs` · `audit-cua-source.mjs` |
| No internal rebuild during desktop packaging | Upstream packaging reruns `build:official` and would wipe built patches; it is switched off and the client build record recomputed | `patch-desktop-runtime-patch.mjs` (source) |
| Field repair tool | Fixes `0xC0000142` on an already-installed older desktop without reinstalling | `tools/repair-windows-acl-runner-console.mjs` |

### Where each patch lands

```mermaid
flowchart LR
  U[Upstream source] --> S[Source patches<br/>portable / update / toolchain<br/>runtime-patch / computer-use<br/>browser-use / guest-devtools<br/>pnpm-notifier / acl<br/>node-runtime]
  S --> B[build:official]
  B --> L[Built patches<br/>native-code / tool-schema<br/>session-lock / ptc-history]
  L --> M[Migrator + plugin-refresh]
  M --> P[Package<br/>no internal rebuild]
  P --> G[Assemble portable package<br/>update.exe / update.json]
  G --> V[Smoke + static checks]
  V --> R[(Release)]
```

The portable build takes the `pnpm deploy` route: deploy → fill deps → built patches → compile `dsh.exe` / `update.exe` → real boot smoke + plugin-manager smoke.

---

## Using it

**Session modes after an update**

A fresh desktop or web profile offers Agent (`ptc`) and Minimal (`minimal`). Minimal uses the bundled tools and permissions. To show Chat (`chat`) or Legacy (`standard`), open **Settings → Session modes → Advanced settings**.

On the first launch after a runtime or build update, a profile with the old deployed `default: standard` can regain all four modes. Startup adds missing `legacyEnabled` and `chatEnabled` preferences independently when the runtime supports them. A saved `selectedDefault: standard` alone can restore Legacy only. A version stamp alone enables neither. Existing switches, disabled entries, shared overrides and custom definitions take precedence. Your saved default and existing sessions stay intact. Ambiguous declarations are reported and left alone.

Before replacing a changed file, startup saves its original bytes under `data/.migrations/profile-backups/<profile>/`. An unchanged file gets no backup. After a write conflict, I/O failure or timeout, the next launch retries. To restore a backup, close both apps, save a copy of the current file, then copy the matching backup to its original filename in `data/profiles/<profile>/`. The portable launcher also supports `dsh.exe --migrate-profiles` for a manual check.

The desktop host requires working storage for new and resumed sessions using the bundled persistence service. If storage is unavailable, check the storage plugin and restart before retrying. `DSH_DESKTOP_REQUIRE_PERSISTENCE=0` restores the previous fallback for intentional in-memory setups. Unsaved sessions can disappear on exit. If storage changes during a fork, the new session may already be saved. Check the session list before retrying.

With `DSH_DESKTOP_ASYNC_MCP=1`, the model sees connection status for deferred servers and the host can evict rebuildable history caches under memory pressure. `DSH_DESKTOP_STARTUP_TRACE=1` also reports anonymous connection states, session writer checks and memory pressure. Original turns both options off. Optimized enables background connections and leaves tracing off.

With tracing on, the report keeps 60 memory and event-loop samples, 32 MCP calls and 32 prompt timings. Calls distinguish FoxMCP from other servers. Output sizes are bounded estimates. Message and tool content are omitted.

The desktop client waits for the prompt reply before clearing the draft or releasing attachments. The portable client keeps the upstream Inbox acceptance behavior. Enable `DSH_DESKTOP_DURABLE_PROMPTS` in Startup and performance to wait for confirmation from the built-in JSONL writer. The host may still need to restore a writable session. If the receipt is uncertain, check history before retrying. The same open session can reuse the request ID for unchanged plain text sent in the same mode. Attachments, closing the view and restarting may prevent reuse. Original turns this option off and Optimized turns it on.

Only manual trial-branch builds accept an upstream release tag in `trial_upstream_tag` (for example `dsh-v0.4.0-rc.1`). Leaving it blank follows upstream master on trial branches. Trial builds upload artifacts only.

### Optional performance experiments

Use Startup and performance in the desktop app. The names below identify the flags and `1` means enabled. The desktop preset and any saved overrides take precedence over inherited values.

- `DSH_DESKTOP_FAST_BOOT=1` reuses available Node loader modules in the desktop host. Plugin activation stays in its original order.
- `DSH_HISTORY_COOPERATIVE=1` yields more often during history restoration. A single large frame can still block, and total restore time may increase.
- `DSH_HISTORY_MANAGED=1` shares a budget for idle caches, indexes and read operations within a host. On resume the host yields between validation and replay steps. Older events keep compressed backing for synchronous reads. Set `DSH_HISTORY_BUDGET_MIB` to an integer from 64 to 512 to override the automatic 64–256 MiB budget. Live backing and application memory are additional.
- `DSH_LAZY_HISTORY` controls read-only browsing for eligible large sessions. On desktop, Original explicitly sets `0`, Optimized explicitly sets `1`, and Custom can override the base preset.

Original also turns off the remaining desktop options. Restore defaults, save and restart to revert. See the [desktop guide](portable/README-desktop.md).

- `DSH_HISTORY_SLICE=1` scans large frames in slices. With `DSH_HISTORY_MANAGED=1`, eligible frames use one output allocation when the budget permits.
- `DSH_HISTORY_PAGE_BATCH=1` reuses charged pages within one event-loop turn under managed history and delays background search warmup under pressure.
- `DSH_HISTORY_RECEIPTS=1` with managed restore and `DSH_DESKTOP_DURABLE_PROMPTS=1` reuses a deduplication index after a full built-in JSONL resume. Writes still require confirmation.
- `DSH_JOBS_RELEASE=1` drops the registry reference once the first consuming response is assembled. `DSH_MCP_SHARE_TEXT=1` shares an identical string between a single text block and a structured result.
- `DSH_DESKTOP_DIAGNOSTICS=1` enables startup tracing and a parent heartbeat monitor. Reports include memory, decode work, admission timings and MCP stdout bytes. Unmeasured transports such as HTTP have a separate counter.
- `DSH_STATE_SLICES=1` rebuilds known built-in states together during managed restore. With `DSH_HISTORY_MANAGED=1` and `DSH_HISTORY_PAGE_BATCH=1`, `DSH_HISTORY_LOCALITY=1` decodes only requested entries and computes the search index prefix hash while each event is in memory.
- `DSH_TOKEN_PREFIX=1` defers copying the pre-assistant token baseline. `DSH_PTC_REUSE=1` lets each module reuse up to eight compressed strings from one reader, with a combined serialized size of at most 1 MiB. The cache clears at the next microtask checkpoint or when the reader changes.
- `DSH_PROMPT_HANDOFF=1` lets durable prompts reuse a verified writer prefix across recovery. A failed check falls back to the native index. The write still needs confirmation.
- `DSH_HISTORY_IO=1` reduces copying while reading large compressed headers. `DSH_STALL_REPORT=1` records up to 32 sampling gaps of at least five seconds. Byte counters measure host operations and decompression separately. They cannot establish device throughput.

### Desktop

1. Unzip to a **short path** such as `D:\dsh-desktop`.
2. Run `DeepSeek Harness.exe` (Web UI on port 19387, so it does not clash with the portable build's 3080).
3. Enter your DeepSeek API key on first use.

**Settings → Startup and performance** sits alongside General in the desktop app. The page and read-only preview follow the DSH interface language. If you haven’t chosen a language, DSH uses your system language preferences. First launch, missing or invalid preferences and Restore defaults select **Original**. It turns off all 20 optimization and diagnostic options and retains portable storage and session write protection. **Optimized** enables the 17 optimizations and leaves all 3 diagnostics off. **Custom** lets you choose a base preset and override individual options. Save applies on the next full launch. Cancelling a restart keeps the saved changes.

Close the app completely before using `DSH-Normal.cmd` (`--dsh-normal`) for a one-time Original launch or `DSH-Fast.cmd` (`--dsh-fast`) for a one-time Optimized launch. Existing preferences keep the internal `fast` identifier, so they still work. Run `DeepSeek Harness.exe --dsh-reset-performance` to reset only these preferences after confirmation. Standalone Web and portable hosts do not read desktop performance preferences, even when they share `data/`.

Details (manifest-driven updates, static checks) are in [portable/README-desktop.md](portable/README-desktop.md).

### Portable

1. Unzip anywhere (avoid `C:\Program Files`).
2. Run `dsh.exe`; it starts the Web UI at `http://127.0.0.1:3080` and opens your browser.
3. Enter your DeepSeek API key on first use.

```
dsh-portable/
├── dsh.exe        # launcher: DSH_HOME=data, migrates sessions; `dsh plugin …` uses bundled pnpm
├── update.exe     # updater: in-place update + plugin refresh
├── node/          # Node.js runtime (highest major line in upstream engines.node, currently 26)
├── app/           # dsh and its deps; vendor/pnpm, plugin-refresh.mjs
├── data/          # your data (kept across updates)
├── VERSION        # upstream commit sha
└── GLUE           # this repo's fingerprint
```

### Session recovery

After an interruption, the default is to ask which sessions to continue and restore one at a time. Explicit `session-auto-resume` settings take precedence. This does not pause scheduled tasks.

“Don’t continue” applies only to the current interruption. **Recovery history** shows earlier startups and their results. You can close a report while a decision is pending. If confirmation is delayed, the app requests a fresh view without resending your decision. If the result is still unclear, check the current status before retrying. A report whose dismissal could not be confirmed reappears.

The query and JSONL caches each budget 64 MiB for idle history. The query cache uses file size; the current JSONL format also accounts for expanded bytes. If the source changes during a read, the query retries once and then reports a conflict instead of caching mismatched data. Active readers keep their snapshots. Requests for the same revision share a load until the last reader cancels. Each JSONL backend reads one current session file over 64 MiB at a time. It reads large Zstandard logs in 4 MiB blocks and carries incomplete frames across blocks. A single frame can require more memory. Reopening a large session can cost extra CPU.

### Updating

Close dsh, then run `update.exe`:

1. It checks Releases; you're up to date only when both the upstream commit **and** `GLUE` match.
2. After download, it checks plugins with the new runtime. If one has no compatible version, press N to cancel, or any other key (or wait 10 seconds) to continue.
3. It backs up to `data/backups/` and replaces files in place, `update.exe` included.
4. It then upgrades the plugins that need it, and pauses if any upgrade failed.

| Command | Does |
|---|---|
| `update.exe --force` | Re-download and replace even when up to date |
| `update.exe --plugins` | Update plugins only, leave dsh alone |
| `dsh.exe plugin --profile <p> add <pkg>@<version>` | Install or upgrade a plugin by hand (portable) |
| `dsh.exe --migrate-sessions` | Re-run session migration (`DSH_SKIP_SESSION_MIGRATION=1` skips it) |

> ⚠️ Older builds cannot read sessions migrated to v4. The first update to a build with plugin refresh still runs the old `update.exe`, so refresh starts with the following update; run `--plugins` once in the meantime.

### Optional settings

- For Gemini gateways that expose an unrelated model name, set `DSH_GEMINI_SCHEMA_MODELS` to a comma-separated list of exact aliases. Names starting with `gemini-` or ending in `/gemini-…` are detected automatically.
- Desktop startup allows 15 minutes for sessions and 5 minutes for profiles. To override either deadline, set `DSH_SESSION_MIGRATION_TIMEOUT_MS` or `DSH_PROFILE_MIGRATION_TIMEOUT_MS` to a positive integer in milliseconds. An interrupted migration retries on the next launch.

### Troubleshooting

- **Slow startup is almost always MCP, not sessions**: startup doesn't read sessions, but each MCP plugin waits for its server and retries with backoff (up to about 150 seconds per server). Add `disabled: true` to servers you rarely use and turn them on from the plugin panel (`patchReload: live` applies at once). `failOnStartupError: true` doesn't speed anything up. Servers started with `npx -y` start faster from a local path.
- **A bundle fails to load**: `node portable/check-bundles.mjs <install>\app\node_modules [--profile <profile>]` lists bundles your profile selects that the package doesn't ship (exit 0 clean / 1 dangling / 2 list unparsable).
- **A plugin got disabled**: run `update.exe --plugins`. If it still says incompatible, its author hasn't released a compatible version yet.

---

## Build and release

| | `dev` (default branch) | `main` |
|---|---|---|
| Purpose | Pre-release, follows upstream | Verified stable |
| Trigger | Daily 06:00 UTC + manual | Push to main + manual |
| Upstream | Head of `master` | `portable/upstream.pin` (reproducible) |
| Publishes to | `dsh-dev-latest` (pre-release) | `dsh-master-latest` |

- The channels differ only in where the upstream commit comes from; the glue is byte-identical. Scheduled runs skip only when both the upstream commit and the glue fingerprint are unchanged; manual runs always build.
- Promote by merging `dev` into `main`. Builds on one channel queue, so they never delete each other's release.
- Pipeline `.github/workflows/build-harness.yml`: `check` → `npm` / `portable` / `desktop` → `release` → `notify-failure`. The workflow only orchestrates; the logic lives in `ci/` and runs locally too.
- pnpm is not pinned by hand: `ci/align-package-manager.mjs` reads the upstream root `package.json`'s `devDependencies.pnpm` (Desktop's `primary-runtime` pnpm is copied from exactly that entry, so the build-time pnpm equals the shipped one), checks it against the forbidden range, and passes it to `pnpm/action-setup` through `$GITHUB_OUTPUT`. Forbidden: `<11.7.1` (hoisting bug, [pnpm#12880](https://github.com/pnpm/pnpm/issues/12880)) and `12.x` (fails `pnpm run` inside the workspace). Set `PNPM_VERSION` only to pin in an emergency — the script then warns that the build-time pnpm differs from the shipped one.
- Node is not pinned by hand either: `ci/align-node.mjs` picks the branch of the upstream root `package.json`'s `engines.node` with the highest major (`^24.22.3 || >=26.13.1` since upstream 0.2.3-alpha.2, so 26), `actions/setup-node` installs that line's latest patch with `check-latest`, and the same rule re-checks the result with `--assert`; the portable smoke test checks the bundled `node.exe` once more. The portable package ships exactly the Node that CI installed, and `patch-desktop-node-runtime.mjs` points Desktop's `primary-runtime` Node at the same version. Set `NODE_VERSION` (a major or a full version) only in an emergency; it must still satisfy upstream's `engines.node`.
- Manual run: Actions → **Build DSH** → `Run workflow`, `channel` = `auto` / `main` / `dev`.
- ⚠️ Don't pin anything older than 0.1.7: those versions have no v3/v4 session codecs.

### Local

```powershell
npm test                            # all patch and tool tests
node portable/build-desktop.mjs     # desktop (--skip-build / --skip-package / --no-verify)
node portable/verify-desktop.mjs --dir <staged package>
node portable/check-peer-pins.mjs <upstream root>   # exact peer pin sentinel
node portable/check-preset-rows.mjs --dir <portable app> | --tarballs <dist/npm> | --asar <app.asar>   # every built-in preset row resolves
node ci/smoke-presets.mjs --app <portable app>     # real boot, then create one session per built-in preset
```

### Writing a patch

- Source patches use `portable/lib/apply-edits.mjs`: declare `EDITS`; each anchor must match exactly once, and applying twice is a no-op.
- Each patch gets a regression test under `tests/`.
- Refer to upstream code by symbol name, never by line number.

## Related projects

More DeepSeek Harness (DSH) projects from [@citydirector](https://github.com/citydirector):

| Project | Kind | What it does |
|---|---|---|
| [dsh-remote-access-proxy](https://github.com/citydirector/dsh-remote-access-proxy) | Plugin | Use the DSH Web GUI from your phone, tablet, or another computer |
| [deepinfra-fusion-proxy](https://github.com/citydirector/deepinfra-fusion-proxy) | Plugin | DeepInfra Standard / Flex switching with automatic fallback, per session |
| [dsh-loop-rescue](https://github.com/citydirector/dsh-loop-rescue) | Plugin | Cut model repetition loops mid-stream, prune them from the log, and resume |
| [dsh-pwsh-plugin](https://github.com/citydirector/dsh-pwsh-plugin) | Plugin | Persistent pwsh session tool (`pwsh_run`), plus a WSL write boundary for `bash` |
| [ui-locate-mcp](https://github.com/citydirector/ui-locate-mcp) | MCP plugin | Pixel-exact coordinates for on-screen text and icons, for desktop automation |
| [dsh-sessionctl](https://github.com/citydirector/dsh-sessionctl) | Offline tool | Upgrade, archive, trash, loop cleanup and repair for DSH sessions |

## License

[MIT](LICENSE). Upstream deepseek-harness is also MIT.
