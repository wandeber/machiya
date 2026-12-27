# Machiya for macOS and Windows

The desktop app combines native Tauri 2 windows and menus with the office scene,
conversations, run inspector and settings from the local console.

Download the [latest desktop release](https://github.com/wandeber/machiya/releases/latest).
On Apple Silicon with macOS 14 or later, open the DMG and drag Machiya
to Applications. The app is ad hoc signed and has not been notarized by Apple.
On Windows x64, use the per-user installer. It is unsigned. Your operating
system may warn or block installation.

### Check for updates

Choose **Go → Check for Updates…** or use the tray. The adjacent item shows
the newer version when available and opens the latest GitHub release.
The desktop checks weekly in the background. Set `MACHIYA_DISABLE_UPDATE_CHECK=1`
to disable automatic requests. Manual checks remain available.

## Windows x64 preview

Run the per-user `*-setup.exe` installer. The default destination is
`%LOCALAPPDATA%\Machiya`. The app uses Microsoft Edge WebView2. The
installer can download its bootstrapper if needed. Local builds are unsigned.
Node, SQLite and the console are bundled. No development tools are required
to open the installed app. Closing the main window hides it. Click the tray
icon or launch Machiya again to bring it back. Right-click the tray
icon for navigation and **Quit Machiya**.

The desktop shell, service and Windows runtime are built from the same
sources as macOS. The Windows target is x64. Native WebView2, tray, IPC,
microphone and harness behavior still require validation on a Windows machine.

## Voice Input Gate on macOS

Machiya currently enables only direct **AirPods Mute** for the explicitly
selected Bluetooth microphone. The stem gesture changes that input's hardware
mute for every app using the microphone; no output, default device, or volume
is changed. A minimal capture session discards every sample, and audio is never
recorded, saved, or sent.

### Recovery, Stop, and limits

- Machiya remembers the microphone you select, even if you only wear one
  AirPod. **Start AirPods Mute for all apps using that mic** arms it for this
  session. The first start opens the chooser if no microphone is saved.
- **Start AirPods Mute and Resume on Launch** opts in to restarting that same
  input with the installed app. This takes effect only after a successful
  start and requires existing microphone permission on the next launch.
  **Stop Voice Input** cancels the opt-in. A normal quit preserves it.
- Once per second, the controller requires the UID to be in the live HAL device
  list and to still match. If it is missing, the controller waits for that same
  UID; a different microphone is never substituted.
- A helper crash, persistent interruption, or no `READY` within 35 seconds
  triggers recovery with exponential backoff capped at 30 seconds. The
  timeout starts after consent. Losing the device or the parent process
  leaves hardware mute untouched.
- **Stop Voice Input** cancels recovery and restores the previous mute only
  for changes the live helper still owns. Quitting leaves mute untouched.
  Changes made in other apps are reflected in the menu and preserved on Stop.
- The app waits for macOS microphone permission before launching the helper.
  Allow Machiya under **System Settings → Privacy & Security → Microphone**
  if previously denied. Stop cancels a pending start.
- **Diagnostics** reports microphone mute from CoreAudio readback. An
  application mute notification alone cannot confirm a hardware change.
  Check the mute control assigned to the AirPods in macOS when testing.

Virtual Input remains dormant and unavailable in the menu, tray, and settings.

Run the synthetic mute/queue test and native compile check from the repository
root:

```sh
sh desktop/scripts/test-voice-gate.sh
cargo check --manifest-path desktop/src-tauri/Cargo.toml --locked
```

The synthetic test also covers deterministic physical-controller decisions:
waiting for the chosen UID, accepting its return, interruption and capped
backoff timing, Stop/quit cancellation, permanent permission failure, and
abandoning a different or absent microphone. The macOS test also covers
preferences across launches and delayed readback without opening an audio
device. Physical gestures still require device validation. The full debug build is
`pnpm --dir desktop build:debug`.

## Build and open

Use Rust stable, Git, pnpm 11 and a native Node version matching the target
architecture. The automated builds use Node 22.24.0. On macOS use Xcode and
macOS 14 or newer. On Windows use the x64 MSVC Rust toolchain, Visual Studio
C++ build tools, a Windows SDK and WebView2. See the [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/).
Run these commands from the repository root.

```sh
pnpm --dir mcp/agent-control install --frozen-lockfile
pnpm --dir web install --frozen-lockfile
pnpm --dir desktop install --frozen-lockfile
pnpm --dir desktop build
```

The output is under `desktop/src-tauri/target/release/bundle/`. On macOS,
open `macos/Machiya.app`. On Windows, run the installer
under `nsis/`. For a debug build use `pnpm --dir desktop build:debug` and
look under `target/debug/bundle/` instead. Neither build publishes or
installs the app. Each compiles the service and web export, stages the
pinned production dependencies, checks Node and exercises SQLite. It leaves
the plugin's `web-runtime` export alone. A Next.js server is unnecessary.

### Keep macOS Keychain authorization across updates

For the first certificate-signed build, set `MACHIYA_MACOS_SIGNING_IDENTITY`
to an authorized signing identity from `security find-identity -v -p codesigning`.
Use an Apple Developer ID Application certificate for local installations that
will be updated. Quit the old app and replace it with the signed build. If the
old build was signed ad hoc, choose **Always Allow** on the first Telegram
Keychain authorization from the certificate-signed build.

Subsequent desktop builds look for the certificate identity of the installed
Machiya or Agent Control app under `~/Applications` and `/Applications`.
Builds with the same bundle identifier verify both designated requirements.
The upgrade to `com.wandeber.machiya` verifies the existing signing team and
may require OS permission grants. Starting with 0.1.13, the desktop prepares
the old profile and data and advances the installed plugin and service
migration on first launch. Version 0.1.14 relocates the physical state when
all related clients and launch agents are stopped. See [identity migration](../docs/machiya-migration.md).
Set `MACHIYA_MACOS_INSTALLED_APP` if you installed it somewhere else.
The build fails if it cannot recover a compatible signing identity.
Without an installed certificate-signed app or a configured signer, the
build uses an ad hoc signature. The public ad hoc DMG is a different signing
identity. To update a certificate-signed installation, build locally or run
`node desktop/scripts/sign-macos.mjs /path/to/staged/Machiya.app`
against a trusted, staged build before replacing the app.

The [Desktop workflow](../.github/workflows/desktop.yml) builds each target
natively. It checks the installed app on Windows and the app mounted from
the DMG on macOS using `node desktop/scripts/check-app.mjs <path>`. Supply
the installed directory or the `.app`. Quit any other Windows instance first.
The check uses a temporary profile, separate ports and a test database. It
requires the webview to acknowledge Building, Conversations and reload via MCP.

## Publish a desktop release

Pull requests affecting the app and manual workflow runs produce test
artifacts only. To publish, update the desktop version in `package.json`,
`src-tauri/tauri.conf.json` and `src-tauri/Cargo.toml`, refresh the package
entry in `src-tauri/Cargo.lock`, and commit the changes. From the tested
commit, run `git push origin HEAD:release`.

Only a push to `release` can publish. Both native builds and their smoke
tests must pass. One job uploads the two installers to a draft for the
exact commit, checks the uploaded SHA-256 digests, then publishes
`version-X.Y.Z`. Rerun a failed job on the same commit to finish its draft.
Published tags are never reused. The workflow uses the built-in GitHub
Actions token. It does not publish to TestFlight.

## Find a view

The sidebar, **Go** menu and status icon share these destinations.
On Windows substitute Ctrl for ⌘, Alt for ⌥ and Shift for ⇧ in the navigation shortcuts.

| Shortcut | View | What is available |
| --- | --- | --- |
| ⌘1 / ⇧⌘1 | Building / Offices | Companies, departments, project selection, assignments, sessions and history, usage, new chat |
| ⌘2 | Conversations | Channel and thread navigation, individual chats, replies and dictation where available |
| ⌘3 | Activity | Managed and external sessions, status and history |
| ⌘4 | Subagents | Subagent activity and relationships |
| ⌘5 | Full Console | Runs, graphs, messages, events, artifacts and approvals |
| ⌘6 | Flows | Flow catalog, routes, steps, instructions, relations and definitions |
| ⌘7 | Agents | Saved definitions, harnesses, models, capabilities and configuration |
| ⌘8 | Usage | Account limits, token counts, API estimates and filters across clients |
| ⌘9 | [Teams](../docs/teams-room.md) | Recent chats and mentions |
| ⌥⌘2 | [Calendar](../docs/calendar-room.md) | Selected calendars, day, week and month views |
| ⌥⌘3 | [Telegram](../docs/telegram-room.md) | Read-only chats in a registered build |
| ⌥⌘4 | [Mail](../docs/mail-room.md) | Recent Inboxes and message details |
| ⌥⌘5 | [Live updates](../docs/personal-relay.md) | Optional personal Cloudflare relay and notification sources |

Choose **Edit dashboard** in Building or Offices. Use **+** in the grid to add
a widget and **−** to hide it. Drag a side edge to resize in half-bay steps up
to two bays. Press **Escape** to cancel a drag. You can also focus an edge
and move it with **←** or **→**. Calendar needs at least one full bay.
Each column stacks cards at their natural height, so a tall calendar only
pushes down the cards below it.
In Building, use the column selector next to the company name to choose
three to six columns. Narrow windows temporarily show fewer columns.
Drag the grip, click it and then a destination, or focus it and use the arrow
keys. Each view remembers its own layout on this computer. Project windows
fill the remaining space. Resizing the window preserves saved positions.

In Offices, drag the background to pan, pinch or use the zoom buttons to
change scale, and click the percentage to fit the rooms, roof and sign. When the canvas has
focus, use **+**, **−** and **0**. In either view, edge arrows take you to
off-screen offices and widgets.

Open the task board in an office to see a thread's latest published task list.
If several threads have lists, choose one in the board. The board is hidden
when the office has no list. These lists are read-only.

Use the sidebar button to switch between labels and an icon-only rail.
Narrow windows collapse the sidebar automatically. The button then sits in
the main toolbar, beside the native window controls on macOS. Drag empty
space in the macOS office toolbar or sidebar to move the window. Windows
keeps its native title bar above the toolbar. Detached chats retain their
system title bar.

Click a character to open its conversation. Open an individual thread in a
separate window to keep it visible while navigating the main window. ⌘R reloads
the current window and can discard unsent drafts. ⌘W hides the main window or
closes a detached chat on macOS. ⌘0 shows the main window. Quitting from the
status menu or using ⌘Q on macOS stops the bundled service and can interrupt
assignments it owns.

For [dictation](../README.md#chat-and-dictation), allow microphone access when
prompted. Built-in dictation uses Qwen3-ASR on Apple silicon or multilingual
Whisper Base on the Windows x64 CPU. Both require `uv`, FFmpeg 6.1+ on PATH
and a one-time download. Windows also needs the Visual C++ x64 Redistributable.
A local transcription endpoint is optional.

## Windows connections

- The default state directory is `%USERPROFILE%\.machiya`. Point
  clients at the same profile to share state. Windows and WSL have distinct
  profiles, paths and local transports.
- Use native `codex.exe` and `opencode.exe` executables on PATH or set
  `MACHIYA_CODEX_CLI_BIN` and `MACHIYA_OPENCODE_BIN` to their
  absolute paths. Batch launchers are not executed. Access to an existing
  Codex control socket requires a Codex build with the app-server proxy.
  External CLI threads remain read-only when the writer cannot be verified.
- OpenChamber uses its existing loopback server and the configured
  `MACHIYA_OPENCHAMBER_PORT`. Machiya does not install these clients.
- Pi session discovery is read-only. Running Pi needs the macOS sandbox.
  Features requiring POSIX-only credential storage, including native bridges
  and action claims, remain unavailable on Windows.
- To connect a local MCP client over stdio, set its command to the installed
  `node.exe` and its single argument to the absolute path of
  `control\mcp\agent-control\dist\index.js` under that installation.
  Keep the existing caller identity and permissions. The Windows installer
  leaves other applications' settings and PATH unchanged.

## Coexistence with the browser and MCP

The app starts its own loopback UI and API on `localhost:3776` and
`localhost:3777`. To override them, launch the executable with distinct
`MACHIYA_DESKTOP_PORT` and `MACHIYA_DESKTOP_API_PORT` values.
If a port is busy the app waits. It restarts its own service on failure and
keeps open pages mounted during reconnection.

Use the same Machiya home and database for all clients that should share
state. The desktop controller handles explicit actions and streams snapshots.
It leaves startup recovery, background wakeups and periodic agent polling to
the primary runtime. Keep that runtime running for unattended work.

The main window registers with the same user- and database-scoped console
broker as the browser. Detached chats do not receive remote navigation.
Windows uses named pipes with per-registration keys protected by Windows
DPAPI for the current user. This requires Windows PowerShell. If registration
fails, remote navigation is unavailable. The broker has no TCP fallback.
The [Office commands](../skills/agent-office/SKILL.md#control-the-open-console)
accept an optional `console` value of `desktop` or `browser`. Without it the
broker uses a single focused or visible console. Hidden windows are ineligible.
Only `applied` confirms that the target acknowledged the change.

If the plugin predates the commands or the selector, update its runtime and
reconnect MCP to refresh tool discovery. A local Codex operator thread can
also use the built checkout directly.

```sh
node skills/agent-office/scripts/office.mjs navigate building --console desktop
node skills/agent-office/scripts/office.mjs reload --console desktop
```

## Teams room

Use the [Teams room setup](../docs/teams-room.md) to connect existing read-only Teams MCP sources or add a Microsoft account.

## Codex account limits

The office billboard and Usage show account limits from Codex Desktop, Codex CLI,
and the supported connections listed by OpenChamber. Desktop uses its current local
App Server. Machiya queries each CLI profile with a short-lived App Server.
Only account metadata and usage windows are requested. Authentication stays with Codex.

For ChatGPT accounts, the same read-only App Server response can report banked reset
counts and expirations. Machiya displays these separately from usage windows, keeps
only counts and normalized expiration times, and never requests redemption or exposes
reset IDs, titles, or descriptions. When clients disagree on a count for the same
verified account and workspace, Machiya marks it unavailable. If only dates
conflict, it keeps the count and omits the disputed dates.
Expiration times use the browser's local time zone. Accounts that do not report this
data are distinguished from an explicit zero.

The desktop app reads the Codex Desktop index and control socket in `~/.codex`.
Set `MACHIYA_DESKTOP_CODEX_HOME` when Codex Desktop itself uses a different
directory. An inherited `CODEX_HOME` is discovered as a CLI profile. To include
another already signed-in profile, add its absolute
directory to `codex-cli-profiles.json` in the Machiya home directory (normally
`~/.machiya`). A custom label is optional for Desktop and each profile. The
billboard otherwise uses the reported workspace name, a masked email, or the plan
when available. Profile aliases pointing to the same directory are queried once.

```json
{
  "version": 1,
  "desktopLabel": "My desktop account",
  "profiles": [
    { "id": "other-profile", "label": "My other account", "home": "/absolute/path/to/codex-profile" }
  ]
}
```

Up to sixteen additional profiles with existing directories are read. Profiles in
the file take precedence over automatically discovered aliases. Desktop reads the
workspace that Codex currently has selected.

Activity and Conversations also show indexed CLI and exec threads from each
configured home, including sessions started directly in Codex CLI. The profile
label identifies where the thread ran. In **New chat**, select **Codex CLI**
and choose the **Codex account** before choosing the model. Account choices
come from the local directory registry. The selected account applies to that
chat only. Replies use the original session and require verified control through
its App Server or the CLI bridge.

### Continuing after a Codex usage limit

The desktop service and the shared MCP service coordinate a check about once
a minute. From first activation onward, a standalone local Codex task can
continue after the latest turn records a usage-limit failure in both the
native history and the session log. Machiya checks the original user,
workspace and available quota before sending a continuation to the same UUID
with its model and context. A reset time alone never triggers a turn.

An interruption, manual stop, paused goal, other error, later turn, pending
message or change of identity blocks recovery. Remote sessions, subagents
and managed flows are excluded. If ownership, permissions or control cannot
be verified, the task stays stopped. Each failed turn can trigger at most one
automatic continuation, including across service restarts.

Native Codex connections share a card only when the authenticated workspace,
backend, plan, and owner agree. The owner is matched by canonical user ID when
available from both clients. For a personal workspace, the matching workspace ID
and authenticated email also verify its sole owner. Separate identities and
unverified connections retain their own cards. OpenChamber's stored credential IDs
are local to OpenCode, so those cards keep their own origin.

A shared card uses available windows from each connection. When bucket, duration
and reset agree, it displays the smallest reported percentage remaining. Missing or
non-equivalent windows remain separate. The billboard's token and API estimate
aggregates describe observed sessions in scope, independently of account limits.
