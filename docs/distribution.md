# Distribution & Release Guide

This guide explains how to package, verify, and distribute **Video Studio** (`agy-video-plugin`) to users on **macOS and Windows** without requiring them to clone the development repository, install `npm`, manage `node_modules`, or install external tools like `ffmpeg`.

---

## Why Video Studio Ships as a Tiny Portable Bundle

Antigravity plugins run `"command": "node"` using Antigravity's bundled Node.js runtime on both macOS and Windows, and Video Studio renders/encodes video inside the isolated MCP App Chromium view (Canvas2D + WebAudio + WebCodecs). That means end users only need **7 self-contained files**:

```text
agy-video-plugin/
├── plugin.json                    # Antigravity plugin manifest ("Video Studio")
├── mcp_config.json                # Launches node ${PLUGIN_ROOT}/scripts/server.mjs --data-dir ${PLUGIN_DATA}
├── README.md                      # User-facing plugin documentation (displayed in Antigravity UI)
├── assets/
│   └── logo.svg                   # Square plugin icon (light & dark theme safe)
├── skills/
│   └── video-editor/
│       └── SKILL.md               # Co-editor agent skill
├── dist/
│   └── index.html                 # Single-file bundled React/Canvas2D/WebCodecs UI (< 10 MiB limit)
└── scripts/
    └── server.mjs                 # Self-contained ESM MCP + loopback HTTP server (0755)
```

Everything else in the development repository (`AGENTS.md`, `ui/`, `server/`, `shared/`, `docs/`, `node_modules/`, `package*.json`, `tsconfig.json`, `vite.config.ts`) is **excluded** from release bundles:

- **Tiny footprint**: ~1.9 MiB unpacked / **~500 KiB** zipped (actual size scales slightly as UI features grow; `dist/index.html` must stay strictly under Antigravity's `10 MiB` resource limit).
- **Zero strict-validator warnings**: The dev repo intentionally keeps contributor rules in root `AGENTS.md` (which produces one expected warning under raw `agy plugin validate --strict .`). Because the release bundle omits root `AGENTS.md`, both the staged folder and the `.zip` archive pass `agy plugin validate --strict` with **0 errors and 0 warnings**.
- **Zero OS-locked binaries**: No `.node` native addons, no bundled `ffmpeg`, and identical files across macOS (Apple Silicon & Intel) and Windows (x64 & ARM64).

### Where Local Transcription Models & Runtimes Live

Optional local speech-to-text models and native/accelerated runtimes are **never bundled** inside the portable `.zip` archive. Instead, Video Studio downloads models on demand into `${PLUGIN_DATA}/models/` and stages optional helper runtimes under `${PLUGIN_DATA}/runtimes/`:

| On-Demand Runtime | Target Platform | Runtime Location (`${PLUGIN_DATA}/runtimes/`) | Models Stored in `${PLUGIN_DATA}/models/` |
| :--- | :--- | :--- | :--- |
| **`cohere-transcribe`** | macOS Apple Silicon | `${PLUGIN_DATA}/runtimes/cohere-transcribe/` (built on demand via Swift from `mweinbach/cohere-whisper-coreai`, or resolved via `COHERE_TRANSCRIBE_BIN` / `PATH`) | Apple Core AI + Metal `.aimodel` bundles (`cohere-nano-coreai-lut`, `cohere-2b-coreai-lut`) |
| **`winml-transcribe`** | Windows 10/11 (x64 & ARM64) | `${PLUGIN_DATA}/runtimes/winml-transcribe/` (Windows ML / ONNX Runtime DirectML GPU & NPU runner with `onnxruntime-node` + `@huggingface/transformers` and automatic CPU fallback) | FP16 / Q4F16 ONNX Whisper models (`winml-whisper-tiny-en`, `winml-whisper-base-en`, `winml-whisper-small-en`, `winml-whisper-turbo`) |
| **`whisper-cli`** | Cross-platform (macOS & Windows) | `${PLUGIN_DATA}/runtimes/whisper-cli/` (official `whisper.cpp` Windows release binary on Windows, or discovered via `WHISPER_CLI_PATH` / Homebrew / `PATH`) | Cross-platform GGML Whisper models (`whisper-tiny.en`, `whisper-base.en`, `whisper-small.en`, `whisper-tiny`) |

- Antigravity keeps `${PLUGIN_ROOT}` (`~/.gemini/config/plugins/agy-video-plugin` or `%USERPROFILE%\.gemini\config\plugins\agy-video-plugin`) read-only and replaces it on plugin upgrades, while `${PLUGIN_DATA}` is a separate persistent writable directory.
- Keeping all three optional runtimes, downloaded models, and user projects (`${PLUGIN_DATA}/projects/`) in `${PLUGIN_DATA}` keeps the plugin `.zip` around ~500 KiB with zero OS-specific native binaries and ensures users never lose downloaded models, runtimes, or video projects when upgrading Video Studio.

---

## Verified Antigravity CLI Target Support

Before picking a distribution channel, note the exact targets accepted by the `agy plugin` CLI:

| CLI Command | Supported Targets | Notes |
| :--- | :--- | :--- |
| `agy plugin install <target>` | • Local plugin directory (`./agy-video-plugin`)<br>• GitHub repo URL (`https://github.com/mweinbach/agy-video-plugin`)<br>• Marketplace ID (`<name>` or `<name>@antigravity-plugins-partners`) | Passing a `.zip` file directly returns `Error: install target must be a directory`. Passing a non-GitHub `https://` URL returns `currently only supports github.com`. Extract `.zip` archives first (or unzip straight into Antigravity's `plugins/` folder). |
| `agy plugin validate [target] [--strict] [--json]` | • Local plugin directory or `plugin.json`<br>• Local `.zip` file or `https://` `.zip` URL<br>• GitHub repo URL (including `/tree/<branch>/<path>` subfolder)<br>• Local or `https://` `marketplace.json` | Inspects the bundle without installing or executing anything. Use `--strict` on packaged release directories and `.zip` archives. |

---

## Building a Release Package

The packager (`scripts/package-plugin.mjs`) uses **only Node.js built-ins** (`node:fs`, `node:zlib`, `node:crypto`, `node:child_process`) — no Unix `zip`, no PowerShell `Compress-Archive`, and no extra npm dependencies — so it produces identical cross-platform archives on macOS, Windows, and Linux.

```bash
# 1. Build the single-file UI (dist/index.html) and MCP server (scripts/server.mjs)
npm run build

# 2. Stage release/agy-video-plugin/, build the .zip + .sha256, and run strict validation
npm run package
# (equivalent to: node scripts/package-plugin.mjs)
```

### Packager Outputs

Running `node scripts/package-plugin.mjs` creates three outputs under `release/` (gitignored):

| Artifact | Purpose |
| :--- | :--- |
| `release/agy-video-plugin/` | Clean 7-file runtime directory (ready for `agy plugin install`, `.agents/plugins/`, or direct copying). |
| `release/agy-video-plugin-v<version>.zip` | Standard ZIP 2.0 archive with a single `agy-video-plugin/` top-level directory and POSIX `0755` attributes preserved on `scripts/server.mjs`. |
| `release/agy-video-plugin-v<version>.zip.sha256` | Standard `<sha256>  <filename>` checksum file compatible with `shasum -a 256 -c`, `sha256sum -c`, and PowerShell `Get-FileHash`. |

### Useful Packager Flags & Options

- `--skip-validate`: Skip `agy plugin validate --strict` (used in CI runners where the `agy` CLI is not installed). If `agy` is not on `PATH`, the script automatically prints a notice and skips validation instead of failing.
- `--out-dir <dir>`: Write staged files and `.zip` to a custom directory instead of `./release`.
- `SOURCE_DATE_EPOCH=<unix-seconds>`: Pin ZIP entry timestamps for byte-for-byte reproducible release builds (by default, repeated runs without source edits are already deterministic using file mtimes).

---

## Distribution Channels

Choose the channel that matches your audience:

| Channel | Best For | End-User Prerequisites |
| :--- | :--- | :--- |
| **1. Portable `.zip` Release** | Sharing over Slack/email or GitHub Releases with non-developers | Antigravity only (no `git`, `npm`, or CLI required) |
| **2. GitHub Repository URL** | Technical users who already use `agy` CLI + Git | Antigravity CLI (`agy`) + Git |
| **3. Team Workspace Sharing** | Shipping Video Studio automatically to everyone in a shared repo | Git clone of the team repo + Antigravity |
| **4. Antigravity Marketplace** | Public one-click discovery & install inside the Antigravity App and CLI | Antigravity App or CLI (signed in) |

---

### Channel 1: Portable `.zip` Release (Slack, Email, or GitHub Releases)

Send a single ~500 KiB `agy-video-plugin-v<version>.zip` file to anyone on macOS or Windows. Because the archive wraps its 7 files inside a top-level `agy-video-plugin/` directory, extracting directly into Antigravity's global `plugins/` folder installs (or cleanly upgrades) the plugin in one step.

#### Option A — Automated GitHub Releases (`.github/workflows/ci-release.yml`)

This repository ships a ready-to-use GitHub Actions workflow at [`.github/workflows/ci-release.yml`](../.github/workflows/ci-release.yml):

- **On push / PR to `main`**: Runs `npm ci`, `npm run typecheck`, `npm run build`, `npm test`, `node scripts/package-plugin.mjs --skip-validate`, verifies `dist/index.html < 10 MiB`, validates ZIP integrity (`unzip -t`), verifies the exact 7-file allowlist and `0755` mode on `scripts/server.mjs`, checks SHA-256, and uploads the `.zip` + `.sha256` as workflow artifacts.
- **On pushing a `v*` tag** (for example `v0.2.0`): Verifies that the Git tag matches `"version"` in `plugin.json` (`v<version>`), publishes a GitHub Release with macOS & Windows one-line install instructions, and attaches both `agy-video-plugin-v<version>.zip` and `agy-video-plugin-v<version>.zip.sha256`.

To cut a release:

```bash
# 1. Bump "version" in plugin.json (and package.json) to e.g. "0.2.0"
# 2. Commit, tag, and push
git tag v0.2.0
git push origin main --tags
```

#### Option B — Install from a `.zip` on macOS

**Direct one-liner from a GitHub Release (no `git` or `npm` required):**

```bash
mkdir -p ~/.gemini/config/plugins \
  && curl -fsSL "https://github.com/mweinbach/agy-video-plugin/releases/download/v0.1.0/agy-video-plugin-v0.1.0.zip" -o /tmp/agy-video-plugin.zip \
  && rm -rf ~/.gemini/config/plugins/agy-video-plugin \
  && unzip -qo /tmp/agy-video-plugin.zip -d ~/.gemini/config/plugins \
  && rm -f /tmp/agy-video-plugin.zip
```

**From a `.zip` received via Slack or email:**

```bash
# Optional: verify checksum if .sha256 was shared alongside the .zip
shasum -a 256 -c agy-video-plugin-v0.1.0.zip.sha256

# Option 1: Extract directly into Antigravity's global plugins folder (no CLI needed)
mkdir -p ~/.gemini/config/plugins
rm -rf ~/.gemini/config/plugins/agy-video-plugin
unzip -qo agy-video-plugin-v0.1.0.zip -d ~/.gemini/config/plugins

# Option 2: Extract anywhere (or double-click in Finder) and install via the CLI
unzip agy-video-plugin-v0.1.0.zip
agy plugin install ./agy-video-plugin
```

#### Option C — Install from a `.zip` on Windows

**Direct one-liner from a GitHub Release (PowerShell, no `git` or `npm` required):**

```powershell
$p = "$env:USERPROFILE\.gemini\config\plugins"
$z = "$env:TEMP\agy-video-plugin-v0.1.0.zip"
New-Item -ItemType Directory -Force -Path $p | Out-Null
Invoke-WebRequest -Uri "https://github.com/mweinbach/agy-video-plugin/releases/download/v0.1.0/agy-video-plugin-v0.1.0.zip" -OutFile $z
Remove-Item -Recurse -Force "$p\agy-video-plugin" -ErrorAction SilentlyContinue
Expand-Archive -Path $z -DestinationPath $p -Force
Remove-Item -Force $z
```

**From a `.zip` received via Slack or email (PowerShell or File Explorer):**

```powershell
# Optional: verify checksum against the value in agy-video-plugin-v0.1.0.zip.sha256
(Get-FileHash .\agy-video-plugin-v0.1.0.zip -Algorithm SHA256).Hash.ToLower()

# Option 1: Extract directly into Antigravity's global plugins folder (no CLI needed)
$p = "$env:USERPROFILE\.gemini\config\plugins"
New-Item -ItemType Directory -Force -Path $p | Out-Null
Remove-Item -Recurse -Force "$p\agy-video-plugin" -ErrorAction SilentlyContinue
Expand-Archive -Path .\agy-video-plugin-v0.1.0.zip -DestinationPath $p -Force

# Option 2: Extract via File Explorer ("Extract All...") or PowerShell, then install via CLI
Expand-Archive -Path .\agy-video-plugin-v0.1.0.zip -DestinationPath .\unpacked -Force
agy plugin install .\unpacked\agy-video-plugin
```

> **Windows File Explorer tip (zero terminal):** Right-click `agy-video-plugin-v0.1.0.zip` -> **Extract All...** -> set the destination folder to `%USERPROFILE%\.gemini\config\plugins` -> click **Extract**. You should end up with `%USERPROFILE%\.gemini\config\plugins\agy-video-plugin\plugin.json`.

---

### Channel 2: GitHub Repository URL

Users with the Antigravity CLI (`agy`) and Git installed can install directly from a GitHub repository on both macOS and Windows:

```bash
agy plugin install https://github.com/mweinbach/agy-video-plugin
```

#### Important Publisher Requirements for GitHub URL Installs

1. **Built artifacts must be present in the repository**: `agy plugin install` clones the GitHub repository and stages its files without running `npm install` or `npm run build`. Keep up-to-date built copies of `dist/index.html` and `scripts/server.mjs` committed on your default branch (or publish a dedicated clean distribution repo/branch containing the 7 files from `release/agy-video-plugin/`).
2. **Pre-flight remote validation**: Before sharing a GitHub URL, verify it with:
   ```bash
   agy plugin validate https://github.com/mweinbach/agy-video-plugin
   ```
3. **Root `AGENTS.md` warning is non-blocking**: If installing from the full dev repository (which keeps contributor instructions at root `AGENTS.md`), `agy plugin validate` prints one expected warning (`AGENTS.md: never loaded: plugins load rules only from rules/`). Antigravity ignores root `AGENTS.md` at runtime and `agy plugin install` succeeds normally.

---

### Channel 3: Team Workspace Sharing (`.agents/plugins/`)

To ship Video Studio automatically to every teammate working in a shared Git repository (with zero per-developer install steps):

1. Build and stage the minimal 7-file runtime bundle:
   ```bash
   npm run build
   node scripts/package-plugin.mjs
   ```
2. Copy the staged folder into your team repository's `.agents/plugins/` directory:
   ```bash
   # macOS / Linux
   mkdir -p /path/to/team-repo/.agents/plugins
   rm -rf /path/to/team-repo/.agents/plugins/agy-video-plugin
   cp -R release/agy-video-plugin /path/to/team-repo/.agents/plugins/agy-video-plugin
   ```
   ```powershell
   # Windows (PowerShell)
   New-Item -ItemType Directory -Force -Path C:\path\to\team-repo\.agents\plugins | Out-Null
   Remove-Item -Recurse -Force C:\path\to\team-repo\.agents\plugins\agy-video-plugin -ErrorAction SilentlyContinue
   Copy-Item -Recurse release\agy-video-plugin C:\path\to\team-repo\.agents\plugins\agy-video-plugin
   ```
3. Commit `.agents/plugins/agy-video-plugin/` to Git (~1.9 MiB total, zero `node_modules`).
4. When any teammate opens that repository in Antigravity on macOS or Windows, Antigravity automatically discovers `.agents/plugins/agy-video-plugin/` and activates Video Studio for that workspace.

> **Workspace precedence**: Workspace-scoped plugins under `.agents/plugins/` take priority over global plugins in `~/.gemini/config/plugins/` if both share the same `name`.

---

### Channel 4: Antigravity Marketplace Submission

Publishing to the **Antigravity Marketplace** gives users one-click discovery and install from **Customizations > Marketplace** in the Antigravity App and via `agy plugin install <name>@antigravity-plugins-partners` in the CLI.

#### Exact Manifest (`plugin.json`) Requirements

Per Antigravity's official plugin specification (`https://antigravity.google/schemas/v1/plugin.json`), Marketplace submissions require:

| Field | Required for Marketplace | Current Status & Guidance |
| :--- | :--- | :--- |
| `$schema` | Recommended | Present (`https://antigravity.google/schemas/v1/plugin.json`). |
| `name` | **Required** | Lowercase `kebab-case` (`^[a-z0-9]+(-[a-z0-9]+)*$`). Note: Marketplace branding guidelines recommend product names that do **not** start with `"Antigravity"`, `"Gemini"`, `"Claude"`, or `"Cursor"` (consider keeping `displayName: "Video Studio"` and verifying whether the Marketplace reviewer prefers a non-`agy-` slug such as `video-studio`). |
| `displayName` | **Required** | Present (`"Video Studio"`). Omit suffixes like `"Plugin"` or `"MCP"`. |
| `description` | **Required** | Present (concise 1–2 sentence summary; 120–160 chars recommended). |
| `version` | **Required** | Present (SemVer `"0.1.0"`). Increment on every release so clients detect updates. |
| `logo` | **Required** | Present (`"assets/logo.svg"`, bundled 1:1 square icon legible on light & dark themes). |
| `suggestedPrompts` | Recommended | Present (3 actionable starter prompts — exact maximum displayed as chips). |
| `author` | **Required** | Present (`{ "name": "mweinbach", "url": "https://github.com/mweinbach" }`). |
| `homepage` | Recommended | Present (`https://github.com/mweinbach/agy-video-plugin#readme`). |
| `repository` | Optional | Present (`https://github.com/mweinbach/agy-video-plugin`). |
| `license` | Recommended | Present (`"MIT"`). |
| `keywords` | Recommended | Present (6 lowercase search keywords). |

> **Schema warning**: `plugin.json` has `"additionalProperties": false` in the official schema. Never add unknown top-level keys.

#### Pre-Publish Checklist

Before submitting to the Marketplace:

- [x] **`author`, `homepage`, and `repository` configured** in `plugin.json`.
- [ ] **Build and package cleanly**: Run `npm run typecheck && npm run build && node scripts/package-plugin.mjs`.
- [ ] **Pass strict validation with zero warnings**:
  ```bash
  agy plugin validate --strict release/agy-video-plugin
  agy plugin validate --strict release/agy-video-plugin-v<version>.zip
  ```
- [ ] **Verify component structure**:
  - `skills/video-editor/SKILL.md` frontmatter `name` matches its parent directory name (`video-editor`).
  - `mcp_config.json` uses `${PLUGIN_ROOT}` and `${PLUGIN_DATA}` only (no hardcoded absolute paths, no `PLUGIN_ROOT`/`PLUGIN_DATA` duplicated in `"env"`).
  - `scripts/server.mjs` resides under `scripts/` and retains `0755` executable mode in the bundle.
  - `dist/index.html` is a single self-contained HTML file strictly under `10 MiB` with zero external CDN requests.
  - `README.md` is clear and end-user focused (the Marketplace detail page displays `README.md`).
- [ ] **Smoke-test on both macOS and Windows** (open Video Studio side pane & full-page view, create/edit a project, export MP4, confirm `${PLUGIN_DATA}` persistence across restart).
- [ ] **Submit via the official intake form**: [Antigravity Marketplace partner intake form](https://forms.gle/2EX5RFYPoJe1UgxR9).

#### Sharing Deep Links After Approval

Once published to `antigravity-plugins-partners`, share one-click deep links and CLI install commands in your docs and release notes:

- **App detail page**: `antigravity://customizations/marketplaces/antigravity-plugins-partners/plugins/<plugin-name>`
- **Short link**: `antigravity://plugin/<plugin-name>?marketplace=antigravity-plugins-partners`
- **CLI install**: `agy plugin install <plugin-name>@antigravity-plugins-partners`

---

## Launching & Upgrading After Install

### First Launch

New plugins placed in `~/.gemini/config/plugins/` (macOS) or `%USERPROFILE%\.gemini\config\plugins\` (Windows) or installed via `agy plugin install` are discovered automatically by Antigravity without restarting the app:

- **Side panel**: Click **`+`** in the side panel (or **Overview > Plugins**) and select **Video Studio**.
- **Full page**: Open **Plugins > Video Studio** from the left sidebar.
- **Natural language**: Ask the agent *"Open Video Studio and turn the clips in my workspace into a 9:16 reel"*.

Verify installation from the CLI anytime:

```bash
agy plugin list
```

### Upgrading an Existing Installation

When replacing an already-installed plugin directory with a newer `.zip` release:

1. Extract the new `.zip` over the existing plugin directory (removing the old `agy-video-plugin/` folder first as shown in the one-liners above so stale files are never left behind).
2. Restart the already-running MCP server from **Customizations > Installed > Video Studio > MCP > Restart** (so Antigravity spawns the updated `scripts/server.mjs`).
3. Close and reopen the **Video Studio** panel to pick up the updated `dist/index.html`.

Your projects, exports, and downloaded local transcription models & runtimes (`cohere-transcribe`, `winml-transcribe`, `whisper-cli`) in `${PLUGIN_DATA}` are preserved automatically across upgrades.

---

## Troubleshooting

| Symptom | Cause | Fix |
| :--- | :--- | :--- |
| `Error: install target must be a directory: ...zip` when running `agy plugin install` | `agy plugin install` installs local **directories**, GitHub URLs, or Marketplace IDs — not raw `.zip` files. | Extract the `.zip` first (`unzip agy-video-plugin-v*.zip`), then run `agy plugin install ./agy-video-plugin`, or unzip directly into `~/.gemini/config/plugins/` (macOS) / `%USERPROFILE%\.gemini\config\plugins\` (Windows). |
| Plugin doesn't appear after manual unzip | Nested folder mistake (e.g., `plugins/agy-video-plugin/agy-video-plugin/plugin.json`) or files extracted loose directly into `plugins/`. | Ensure `plugin.json` is at exactly `~/.gemini/config/plugins/agy-video-plugin/plugin.json` (macOS) or `%USERPROFILE%\.gemini\config\plugins\agy-video-plugin\plugin.json` (Windows). |
| UI or server still shows old version after upgrading | Antigravity keeps an already-running MCP server process alive until restarted. | Open **Customizations > Installed > Video Studio > MCP > Restart**, then close and reopen the Video Studio panel. |
| `Error: missing build artifact(s): dist/index.html, scripts/server.mjs` when packaging | Packager was run before compiling the UI and server. | Run `npm run build` first, then `node scripts/package-plugin.mjs`. |
| `agy plugin validate --strict .` fails in the dev repo on `AGENTS.md` | The dev repo intentionally keeps contributor rules at root `AGENTS.md` (so they never leak into end-user sessions). | In the dev repo, run `npm run validate` (which allows only that single expected warning). For release bundles, run `node scripts/package-plugin.mjs` — both `release/agy-video-plugin/` and `release/agy-video-plugin-v*.zip` pass `agy plugin validate --strict` with 0 warnings. |
| `dist/index.html` fails packaging with `>= 10 MiB` error | Antigravity caps MCP App UI resources at `10 MiB`. | Check what grew the Vite bundle (`npm run build:ui`), remove accidental large binary/model imports from `ui/`, and ensure models/assets stay in `${PLUGIN_DATA}` or loopback HTTP instead of being inlined into `dist/index.html`. |
| Windows PowerShell says `Expand-Archive` failed or file is locked | An active `node` process (`agy-video-plugin_app`) holds a lock on `scripts/server.mjs` on Windows. | Temporarily disable or stop the **Video Studio** MCP server in **Customizations > Installed > Video Studio**, extract the new `.zip`, then re-enable it. |
| Need to free disk space from downloaded local transcription models or runtimes | Models (Core AI, Windows ML ONNX, GGML Whisper) and optional local runtimes (`cohere-transcribe`, `winml-transcribe`, `whisper-cli`) are cached in `${PLUGIN_DATA}/models/` and `${PLUGIN_DATA}/runtimes/` (outside the plugin install folder). | Delete unused models from Video Studio's **Models** dialog, or remove folders inside `${PLUGIN_DATA}/models/` and `${PLUGIN_DATA}/runtimes/`. Uninstalling the plugin code alone does not bloat the plugin zip. |
