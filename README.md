# Machiya

Machiya is the successor to Agent Control. The desktop app, web console and
Codex panel share the same local workspace. New installations use the
`machiya@machiya` plugin, the `machiya` CLI, `MACHIYA_*` environment variables
and the `~/.machiya` state directory. Existing macOS installations relocate
their physical state once the related services are stopped, while retaining
credential scopes and pinned execution identities. The `agent_control`
MCP server name and `agentctl` command remain supported for compatibility.
See [identity migration and rollback](docs/machiya-migration.md) before updating
an installation that used Agent Control.

For a folder rename, the optional local file `~/.machiya/project-moves.json`
can link previous and current absolute paths. For example, use
`[{"from":"/work/old-name","to":"/work/new-name"}]`. On startup Machiya groups
the histories under the new folder and retains the original project ID for
links and usage. The old path can be absent or a symlink to the new folder.
Session history and the native reply path stay intact.

In **Conversations**, choose **Show in office** to find a worker or
**View run in Subagents** for an associated run. The separate window action
opens an independent reader. Returning to a conversation in the same window
restores its draft and reading position.

The UI shows reported tokens and estimated USD costs per agent and per model,
with a run total in Run Info. Prices are bundled for offline use and can be
overridden globally or per project. See [token costs and pricing configuration](docs/pricing.md).

Open a conversation or select **Usage → Token usage → Threads** to see the first
metered request of its last observed user turn. Input includes context, tools
and instructions. Unreused input subtracts cache reads once. Expand **Whole turn**
to include internal requests. Thread totals cover the selected period.
Missing counters are shown as a dash. Native logs with incomplete turn markers
may only support totals. OpenCode and OpenChamber share storage and can
normalize missing cache counters to zero, so those zeros remain unknown.

**Settings → Usage & privacy → Cache statistics** controls the last-turn display
and optional local history independently. Display starts on and collection
starts off. Choose accounts and clients before enabling collection. The
console checks local usage every minute while enabled. It keeps numeric metrics,
client, provider and model names and pseudonymous account, project, thread
and turn references for 30 days by default. It sends no test prompts.
Disabling collection stops new samples immediately. **Delete history** removes
those samples without changing native logs. Paused periods stay excluded.

**Usage → Cache performance** groups first requests by account, client, provider
and model. A selected project or thread limits the report. Pauses approximate
the time between a recorded response and the next user turn. A hit means
some input was reused. The longest observed pause with a hit is independent
of the estimated range. Comparisons require similar input sizes and matching
account, model, client and observed configuration in the same thread.
Compactions, retries, automatic continuations and uncertain identities can
leave too few comparable turns. A sustained decline across three populated
intervals can support an estimate. A hit after 24 hours leaves the upper bound
unknown. These observations cannot establish a provider expiry guarantee.

New standalone workers and saved definitions default to Pi. A saved agent's
`harness` selects its executor independently of its model/provider. Explicit
Codex selections and existing execution snapshots retain their original route;
historical snapshots without a harness remain Codex. Models, providers, effort
and resource selections are never changed to make a launch succeed. The editor
shows runtime/model/capability compatibility for the selected harness.
The development flow references shared agents and keeps its analyst inline.
OpenCode remains an optional explicitly selected backend.

Standalone workers do not require a flow or a predefined flow agent. Use
`worker_launch` with `backend: "codex-cli"` and an explicit model, or a configured
Codex `profile` such as `softec-yoda`. A profile selects `codex-cli` when backend
is omitted, and its model is preserved unless the caller explicitly overrides it.
The CLI equivalent is `machiya worker launch --profile softec-yoda --sandbox
read_only --title "Review" --phase review --prompt "Review the requested change"`.

To choose a signed-in Codex account, list the local IDs with `codex_accounts`
or `machiya worker accounts`. Pass the ID as `codex_account` to `worker_launch`
or as `--codex-account` to `machiya worker launch`. This selects the Codex home
for one CLI worker. An optional `profile` selects a TOML configuration inside
that home. Account-bound workers verify the signed-in user and workspace
before launch and continuation. See [Codex account setup](desktop/README.md#codex-account-limits).

On macOS, open **Settings → Quota recovery** or select **Manage** in
**Usage → Account limits**. Enable recovery for each account individually.
The CLI equivalent is `machiya usage quota-recovery enable <account>` on macOS and Linux.
Launch a managed worker with that account selected. A confirmed account limit
keeps the run pending, and `run_wait`
delivers a quota notice with the estimated reset when Codex supplies one.
Keep Machiya running to check for restored capacity, or use **Check now**
(`machiya usage quota-recovery check`).
The same thread resumes when a fresh reading confirms capacity. The account
can separately opt in to spending existing credits. Machiya never buys
or redeems them. Disabling recovery pauses existing waits. Hitting a
context-window or session budget limit does not start a quota wait.
Enable **Include verified local threads** (CLI `--external`) separately for
local Desktop, external and attached CLI threads. Only subsequent failures with
verified ownership, original model, permissions and exclusive control qualify.
Missing or uncertain ordinary-use decisions keep recovery on hold. Flows, Pi
and OpenChamber remain outside automatic recovery.

Pass the absolute task project or worktree as `repo_dir` when launching a
worker, flow or configured agent. An existing run keeps its directory. Explicit
room selections accept linked Git worktrees and preserve their working folder.

The managed CLI backend requires a local Codex installation. Named profiles
use persistent `$CODEX_HOME/<profile>.config.toml` files. It uses detached supervision,
private durable JSONL/state files, exact-session continuation and the same
requester subscriptions and wait contract as other workers. Changing a profile
requires reviewing its identity before continuation; it cannot silently switch
models mid-session. Attachments and server overrides are not supported by this
backend. Configure provider endpoints and credentials through the Codex profile
setup in Agent Settings. A sleeping/unreachable supervisor reports unavailable
rather than falsely completing the task; reads never replay a task.

For external-model diagnostics, distinguish the recorded selection from the
actual request and the model's generated self-description. See
[provider routing verification](docs/provider-routing.md) for evidence boundaries
and the opt-in local HTTP regression test.

The plugin also ships Machiya skills:

- `development-flow` for clarifying and running the bundled development workflow
- `flow-author` for designing declarative flow packages
- `flow-configurator` for setting backend/model environment overrides
- `flow-runner` for launching, resuming, and inspecting flows
- `configured-agents` for discovering, configuring, and invoking reusable agents with saved models and capabilities
- [agent-office](skills/agent-office/SKILL.md) for assigning work, reading results and communicating with project teams from a Codex thread
- [agent-sprite](skills/agent-sprite/SKILL.md) for generating and applying animated characters to saved definitions
- `converse-with-task` for finding an existing project task, exchanging a requested message, and following its response through Machiya or native Codex

The controller does not plan, review, or decide semantic quality. It registers
agents, starts work, sends messages, reads compact status, stops agents,
records goals and heartbeats, and delivers subscription events.

## Configured Agents

**Settings** opens a dedicated screen. Its sidebar groups **Camera & tour**,
**Quota recovery** and **Usage & privacy** under **Preferences**, with **Agents**
and **Flows** under **Automation**. In narrow windows, open the section menu at
the top. **Back to app** returns to the previous view. Reopening Settings
restores the last section.

Select an agent or flow to see its configuration or diagram. The desktop
shortcuts ⌘7 for Agents and ⌘6 for Flows still work (Ctrl on Windows).
The embedded MCP panel keeps the two automation catalogs and its console
controls. A direct flow link or MCP request with `flow_id` opens that flow's
details without starting a run.

The **Settings → Agents** section (`#/agents`) combines bundled development agents with a personal catalog of reusable agents.
Each definition has its own name, description, developer instructions, Codex
model/provider/reasoning selection, and ordered plugins, standalone skills, and
standalone MCP servers. Open Settings from any console screen, or use
`open_agent_control_console({ screen: "agents", repo_dir: "/absolute/project" })`.
The integrated panel defaults to Subagents. The standalone browser with no
selected run defaults to Activity.

Catalog rows show a name and one truncated description line; agents also show
their model and reasoning beside the name. Agent rows have no reorder controls.
The editor supports create, copy, delete, search, task launch, and ordering each
agent's plugins, skills, and MCP servers.
Toggles update immediately and save through a serialized queue; changing a switch
does not reload Codex's inventory. Required Machiya infrastructure stays
enabled. New personal definitions start with optional capabilities disabled;
bundled agents inherit the effective Codex CLI configuration until customized. Plugin-owned
skills and MCPs are grouped under their plugin rather than shown as independent
switches. The optional advanced skill catalog budget maps to
`skills.max_context_tokens` (1–10,000).

Bundled definitions and their stable keys live in [agents/catalog.json](agents/catalog.json).
Their instructions are shared by direct tasks and flows. Public OpenAI model
defaults are aligned with HDT; HDT remains a separate workflow. The bundle
contains no personal plugin, skill, MCP, or provider-profile settings.

Personal definitions and per-field bundled overrides live in
`~/.machiya/agents/catalog.json`, under the configured Machiya home.
Editing a bundled agent never changes the installed package. Unchanged bundled
fields continue receiving source updates. Bundled agents can be customized or
copied; only personal definitions can be deleted. Each capability array's order is preserved
in the file and compiled settings. This is deterministic saved order, not a
guarantee that Codex prioritizes those skills in its initial context.

The same service is exposed to ordinary Codex conversations, CLI clients, the
local HTTP API, and the embedded console:

| MCP tool | Purpose |
| --- | --- |
| `agent_definition_list` | List definitions in saved order and read the catalog revision. |
| `agent_definition_get` | Read a definition by stable ID or normalized exact name. |
| `agent_definition_inventory` | Discover actual models and installed capabilities for a project. |
| `agent_definition_configure` | Create, edit, copy, or reorder using the current revision. |
| `agent_definition_delete` | Delete a definition using the current revision. |
| `agent_definition_launch` | Launch a worker using the saved configuration. |

The CLI mirrors these operations under `machiya agent-definition`; local HTTP
uses `/api/control/agent-definitions`. Mutations use compare-and-swap revisions
and atomic persistence. A supplied capability array replaces the complete saved
array; omitted patch fields remain unchanged. Catalog writes require local
operator authority. Worker/run credentials cannot edit the shared catalog.

`capabilities_mode: "inherit"` uses the effective enabled plugins, skills,
MCPs, and apps from Codex at worker launch. To customize that selection, send
`capabilities_mode: "custom"` with all three capability arrays from the inventory;
the editor does this automatically on the first capability change. Model and
instruction edits retain inheritance. Plugin metadata alone does not establish an
active skill: inheritance follows Codex's effective `skills/list`. Plugin
discovery and readback use the effective marketplace catalog, including
remote installations, rather than forcing legacy local marketplace entries. Explicit
selections and continued snapshots are checked after their own overrides are
applied, so a globally disabled plugin can still be enabled for one worker. Each worker freezes its effective
selection, so later global changes do not alter its continued turns.

Flows reference a stable bundled key or personal definition ID with
`roles.<role>.agent_ref`. They can mix shared agents and inline roles in the
same flow. [Development Flow v1](flows/development-flow-v1/README.md) references
six shared agents and keeps its analyst inline as a complete example. A new
flow pins referenced definitions; subsequent catalog edits affect future
instances, while phase prompts, artifacts, and routing remain flow-owned.

Use `$configured-agents` for requests such as "which agents are available?",
"create a video editor with these plugins", or "ask the analyst to investigate
this task". The skill resolves actual catalog entries and invokes their saved
configuration without substituting a default role or model.

Each execution gets an immutable private configuration snapshot and pins its
selected harness executable for launch and continuation. Pi's Codex tool-only
host is qualified and pinned separately. Startup checks the actual model,
instructions, and enabled capabilities before sending a model turn. Unsupported
runtime behavior, missing isolation support or an unavailable selected capability
blocks with a concrete error. An explicitly selected executable is never replaced
silently.

Launch reuses normal worker supervision and requester event subscriptions.
Follow-ups continue the returned execution `agent_id`, not the saved
`definition_id`. Editing or deleting a definition affects future launches;
existing workers keep their snapshot. The initiating conversation remains in
the returned renewable wait/ack lifecycle until its supervised work settles.
Global Codex configuration and credentials are not copied or rewritten.


## Office camera and automatic tour

The building's limits sign gives priority to the plan of a newly started
thread when its account can be identified. Each plan stays visible for at
least 10 seconds. If several threads start during that time, the most recent
matching plan takes the next turn. With no activity the sign rotates every
30 seconds. **Settings → Camera & tour → Account limits sign** lets you
adjust both times, priority and automatic rotation.

During the tour, lit windows and a brief greeting identify the current stop.
Reduced motion keeps the cues static.

Drag the scene to pan. Use the wheel or pinch to zoom at the pointer, or pan
with a trackpad. Focus the canvas for arrows, WASD, +/− and 0 to fit. Escape
cancels a transition or returns to the building. The pause button beside the
zoom controls pins the view until automatic visits are enabled again.

Open **Settings → Camera & tour** or use the sliders beside the zoom controls.
The camera can start after 15 or 30 seconds or after 1 or 2 minutes without input.
Choose quick (2–4 seconds), normal (4–6 seconds) or relaxed (7–9 seconds) stops.
For routine activity the camera shows the robot for 2, 2.5 or 3 seconds
respectively, then pulls back to include the whole office and its widgets.
New offices get the same treatment on the building view. A robot with a
pending question, an input request or paused quota recovery stays in focus
until the next visit or manual navigation.
You can also configure wheel and trackpad behavior, hide edge arrows and reduce
camera motion. These preferences stay local to the app or browser and retain
the existing pause setting.

By default, after 15 seconds without input the camera follows new activity in
the current company or across the general project's offices at normal speed.
It groups visits by room, revisits pending questions once and stops. Answering
a question gives the next pending office priority after another idle interval.
Interaction, dialogs, editing and hidden windows suspend visits. Automatic
visits leave saved manual navigation unchanged and respect reduced motion.

## Runtime Startup and Updates

The desktop app checks GitHub for a stable release once a week. Use **Go → Check
for Updates…** or the tray menu to check immediately. The release item opens
GitHub in the system browser. Downloads, installation and restarts stay under
your control. See [upgrade safety and recovery](docs/machiya-migration.md).

The CLI and MCP launchers prepare SQLite outside the active dependency tree and
load a validated addon from `~/.cache/machiya/native` or the existing
`~/.cache/agent-control/native` cache, keyed by dependency
version, platform, architecture, and Node ABI. Node 22 and Node 24 can run in
parallel without rebuilding each other's addon. Missing or damaged binaries are
repaired on startup; failed preparation reports its command diagnostics on stderr.
A source build requires Python and a C/C++ build toolchain when no prebuilt addon
exists. The MCP startup budget allows up to 180 seconds for cold preparation;
warm starts reuse the validated cache. `MACHIYA_NATIVE_CACHE` can select an isolated cache for validation.

After updating the marketplace and plugin, reopen Codex or start a fresh task to
load the new MCP process and schemas. An already loaded older server can reject
new catalog fields even while the updated `machiya` reads them successfully.
Do not remove saved agent overrides to work around an older server.

Desktop sessions use their owning app-server or native Codex messaging.
The [local chat](#chat-and-dictation) can use the Desktop queue even when a
generic CLI attachment has no control. A queue receipt only confirms that
Codex stored the message. Keep Desktop open to process it.

## Codex Marketplace

This repository is a Codex plugin marketplace. The marketplace manifest is
`.agents/plugins/marketplace.json`, and it exposes the root `machiya`
plugin with its MCP server, CLI, web console runtime, bundled flows, and flow
skills.

Register this local checkout as a marketplace while developing:

The local marketplace materializes the repository's Git `HEAD`. Commit the
Machiya files that should be installed before registering or refreshing
the checkout; uncommitted and untracked files are intentionally excluded from
the plugin snapshot.

```bash
machiya marketplace install
```

That command is equivalent to:

```bash
codex plugin marketplace add "$(pwd)"
```

Then install the plugin, which makes the MCP server, CLI integration, bundled
flows, and skills available to Codex:

```bash
codex plugin add machiya@machiya
```

Expose the packaged CLI through the user's local binary directory after the
plugin installation:

```bash
plugin_version="$(codex plugin list --json | jq -er '.installed[] | select(.pluginId == "machiya@machiya" and .installed == true and .enabled == true) | .version')"
plugin_root="${CODEX_HOME:-$HOME/.codex}/plugins/cache/machiya/machiya/$plugin_version"
"$plugin_root/scripts/install-machiya-link.sh"
```

The linker validates the packaged CLI before replacing a legacy Agent Control
wrapper or an older standalone symlink. It refuses to overwrite an unrelated
user-managed `agentctl` executable.

Register the Git marketplace once the repository is published:

```bash
machiya marketplace install wandeber/machiya
```

or directly:

```bash
codex plugin marketplace add wandeber/machiya --ref main
```

Then install the same plugin selector:

```bash
codex plugin add machiya@machiya
```

Run the CLI linker above after a fresh install or marketplace refresh so the
stable `machiya` command and compatibility alias point at the active plugin
cache version. On macOS the desktop upgrade also migrates existing plugin and
service identities automatically as clients close. See the
[migration procedure](docs/machiya-migration.md).

Refresh an existing Git marketplace installation after changes are pushed:

```bash
machiya marketplace update
```

or directly:

```bash
codex plugin marketplace upgrade machiya
```

After a Git marketplace refresh or a local plugin version/cachebuster change,
rerun `codex plugin add machiya@machiya` and start a new Codex task
so the updated MCP server and skills are loaded together.

Complete the [Codex worker permission setup](docs/codex-permissions.md) during
installation, update, or verification, including an already-installed plugin.
Explain the four persistent tool grants and obtain explicit user confirmation
before changing them. An existing authorization for that exact scope is enough.
The `install-agent-control` skill in Agent Settings' `development-workflow`
plugin includes this setup step; the standalone instructions below do not
require installing Agent Settings.

## Development Flow Evidence

The bundled `development-flow-v1` version 1.3.3 records the current accepted
contract before dispatch, gathers context with a dedicated researcher and hands
it to the analyst. A ready Analysis proceeds directly to Planning without
coordinator approval; the exact plan still requires user approval after the
analyst's review. Integration is conditional; mechanical
validation, the planner's first result approval, optional user testing, expert
review, and verified closure have separate transition requirements. Initial work
and corrections use the same Validation phase, which reuses eligible checks
and requires complete current coverage before success.

The flow defaults to clean pre-production development, with compatibility or
old-format data conversion only for explicit preservation requirements or confirmed
obligations. It may plan to recreate old development data when simpler, while
keeping normal ORM/schema migrations.
Context, Analysis, and Planning surface material user choices before dependent work; the
original conversation uses the available native question interface, with text
fallback. That design default does not authorize executing destructive database
operations or discarding migration history or actual external contracts. See the
[product-stage and question contract](flows/development-flow-v1/README.md#product-stage-and-questions).

Use `flow_launch` with `acceptance_context` (CLI: `flow launch
--acceptance-context`) to initialize the complete accepted contract atomically.
`flow_context_update` replaces that contract while retaining prior revisions.
`flow_decision` records decisions against the current revision and, where
configured, the exact artifact digest. Workers cannot advance a guarded phase
with an unsupported approval claim.

`flow_evidence` prepares immutable checkpoints, computes review scope, composes
eligible prior reviews, projects approved plan sections, executes affected
checks, and verifies closure. The packaged HDT provider is pinned by version and
hash; verify it with `node scripts/sync-hdt-evidence.mjs --check`. Agent Settings
owns its canonical review contracts. Machiya owns run storage, authenticated
roles, command execution, and transition enforcement. Do not wrap this flow in
a second HDT review cycle.

Independent checks can run concurrently when their declared dependencies and
resources allow it; the batch joins all required results. Reuse verifies actual
execution receipts and their origins. Selective reuse additionally needs an
enforced input boundary; unsupported or changed identities conservatively miss
the cache. Managed implementation package groups add batch dispatch, pinned
owners and attempts, accepted delivery snapshots, a required-package join, and
verified integration into the current result. Their manifest is approved with
the existing exact-plan decision; inline work uses an empty group. This does
not claim arbitrary parallel flow graphs or generic reuse across worktrees. See [the evidence contract](mcp/agent-control/src/core/evidence/README.md).

Requester event delivery and processing are distinct. After handling a complete
`run_wait` batch, call its returned `run_ack` contract. A subsequent wait without
an explicit cursor resumes from acknowledged progress. Fetching events never
acknowledges them. Keep the conversational turn open and reattach the long wait
after answering the user while required flow work remains active.

Older runs remain inspectable without acquiring strict approval retrospectively.
Use the new configuration for new runs; recover existing owners explicitly when
continuity is unavailable. Phase details show retained and reopened review scope,
executed and reused checks, and pending decisions without adding counters to
agent cards.

## Identity

Root orchestrators authenticate with the local Machiya admin key and
receive an agent identity token. Worker agents receive their own generated
tokens when they are registered or started. Tokens are local, persistent, and
stored only as hashes in SQLite; plaintext is returned only at creation/login
time.

The admin key is resolved from `AGENT_CONTROL_ADMIN_KEY`. If that variable is
unset, Machiya generates a local random key under
`~/.machiya` with `0600` permissions so local controller processes
can share it. Startup wrappers should set `AGENT_CONTROL_ADMIN_KEY` explicitly
when they need unattended root login.

CLI calls read `--token` first, then `AGENT_CONTROL_TOKEN`. MCP tools accept
`agent_token` because the MCP process may be shared across agents. OpenCode
workers launched by Machiya receive their token through
`AGENT_CONTROL_TOKEN`; the token is not placed in the worker prompt.

Normal `worker_launch` / `flow_launch` MCP calls and CLI launches resolve local
authorization and coordinator identity automatically. For advanced manual
identity management, create or attach a visible Codex-thread coordinator with:

```bash
machiya --admin-key "$AGENT_CONTROL_ADMIN_KEY" auth login \
  --run-title "Development Flow" \
  --title "Workflow Orchestrator" \
  --repo-dir "$REPO_DIR" \
  --backend codex-thread \
  --backend-handle-json "{\"thread_id\":\"$CODEX_THREAD_ID\",\"agent_control_role\":\"orchestrator\"}"
```

The response includes `run`, `agent`, and `agent_token`. Export that token as
`AGENT_CONTROL_TOKEN` for later CLI calls from the same coordinator. When a
caller registers a same-run worker with its token, Machiya automatically
creates the `parent_child` relationship. When a caller creates a run with its
token, the new run records `parent_run_id` and `created_by_agent_id` so the web
console can show the run tree.

## Codex Console, Local API, And WebSocket

The [desktop app for macOS and Windows x64](desktop/README.md) provides a
Tauri 2 workspace with native menus, a status icon, keyboard navigation and
separate chat windows. Download the [latest DMG or Windows installer](https://github.com/wandeber/machiya/releases/latest).
Windows support is in preview.
It can run alongside the browser console against the same local state.

Machiya includes a native Codex MCP App console, a local web console, and
an API/WebSocket server for tools that need live controller state without going
through MCP. The console source is a Next.js app, but normal plugin installs run
the prebuilt static runtime from `web-runtime`; they do not start Next.js dev or
require a `.next` directory. The console shows runs, agent relationship graphs,
draggable nodes, pan/zoom/follow graph controls, goals, heartbeats,
usage/context metrics, artifacts, events, logs, and agent chat/message views.
The shared chat presents compact tool activity with expandable commands,
inputs, results, and errors.

Inside Codex, open the native side-panel console with the MCP tool:

```text
open_agent_control_console
```

The integrated panel lists only runs associated with the Codex conversation that
opened it: its registered participation, requester/observer bindings, and nested
work. This scope comes from Codex's per-call thread metadata, not the current
project or the MCP process environment. App reads keep an opaque panel identity,
so multiple conversations can share one MCP process without mixing selections,
messages, or close commands. Runs without a recorded association remain visible
in the global browser console.

The **Full screen** icon to the right of the screen switch opens that global
console in the system browser. It keeps the selected run and screen while making
all runs available across conversations and projects. In the browser, the run
selector groups runs by directory with collapsible groups; the integrated
panel keeps a simple conversation-scoped list. In the external browser, Ctrl-click
(Cmd-click on macOS) adds or removes runs from the selection; a plain click selects
one run. Multiple runs appear side by side in the Agents canvas, with a titled
frame for each run, and Subagents groups their workers by run. Run Info keeps each
run's usage and project pricing separate. Selection survives screen navigation,
reloads, and browser history. The integrated panel remains single-selection.
The browser service
starts on demand on available `localhost` ports, is reused by subsequent clicks,
and survives closing the MCP panel. macOS and Windows use the system browser;
WSL opens the Windows browser. Opening the external view does not broaden the
integrated panel's scope.

The panel opens the simple **Subagents** screen by default: a worker list and
its selected conversation. **Full console** opens a separate graph/flow screen;
**Back to subagents** returns to the simple screen. The screens share run and
worker selection, and only one is mounted at a time. The full console's Chat
tab uses the same rich conversation view as Subagents while retaining its
Events, Artifacts, and Logs tabs.

The browser opens `#/office` by default when no run or screen is specified.
Browser URLs can also select `#/activity`, `#/subagents` or `#/console`. Fragment navigation also
works inside the single embedded Codex resource without reloading the app or
requesting another panel. Client library imports are eagerly bundled so chat
diagrams and graph layout do not require an external asset server.

Pass `run_id` to pin a specific run. With no `run_id`, the panel follows the
latest run. Treat this as a singleton opening operation: call it once per
supervised task and use the app-only snapshot/messages/log tools to refresh the
existing panel. Repeated calls ask the host for another output surface and can
create duplicate tabs. The tool result includes the initial snapshot and that
selection mode so the panel can paint immediately; later app-only reads run
through one serial refresh coordinator instead of overlapping polling loops.
Explicit URL, tool, and sidebar selections remain pinned until the user returns
to an unpinned URL.

Once the native panel exists, model-visible `reuse_agent_control_console` can
select another run and refresh that same surface. `close_agent_control_console`
requests teardown of the currently mounted app; the MCP host remains
authoritative and may decline the request. These are plain MCP lifecycle
commands: they carry no UI resource metadata, so calling either one cannot
open a replacement panel. The existing app-only snapshot stream delivers and
acknowledges the command in the already-mounted surface. These commands are
the supported lifecycle path after the initial `open_agent_control_console`
call.

The bundled `development-flow` and `flow-runner` skills open the native MCP App
with `open_agent_control_console` before first dispatch and reuse its integrated
Codex side panel. Browser tabs with an address bar do not satisfy this contract.
Verify host placement instead of inferring it from a fullscreen request.
Wakeups and resumed turns reuse the existing panel and its run selection.

Backend recovery is demand-driven. Reads reconnect to the recorded endpoint;
only the managed default Codex Unix-socket daemon may be started automatically.
External WebSocket endpoints and custom sockets are never launched from guessed
commands. Failed connections and selected-agent reads have a 30-second cooldown;
managed startup checks socket readiness at most three times. Reconnection never
starts a new task or resends a turn. A backend outage preserves task ownership
and the last known status, while the panel keeps its healthy team snapshot and
already loaded conversation visible with a compact Offline indicator. Technical
connection errors never replace the graph or conversation. This UI cache is
not a durable transcript archive and does not survive a fresh app session.

The native panel reads compact snapshots, agent messages, and log tails through
app-only MCP tools. Snapshot reads ask the controller to refresh only adapters
that declare cheap status inspection; native Codex collaboration is synchronized
explicitly and is never polled by the console. The same UI falls back to the
local API/WebSocket server when opened as a normal browser page.

Automated bridge and refresh tests cover notification parsing, source
validation, initial-state replay, selection metadata, and serial request
coalescing. A full visual proof of live native Codex side-panel refresh must
still be performed from a new Codex task after installing the rebuilt plugin;
the current task cannot hot-reload its already-loaded MCP App bundle.

That follow-up visual check should run the complete bundled
`demo-age-duration` flow with the literal input `10/10/1991`, keeping its
current backends. Without pressing Refresh, verify that the panel follows the
new run, paints all seven steps/workers/reports as they advance, and reaches
the final transition. Also verify the visible Codex wakeup separately; the
headless/web tests in this repository cannot prove host-side task repainting.

### Local activity monitor

Open **Activity** in the browser or use the **Activity** shortcut in the
integrated panel to launch the global view. It shows local Codex, Codex CLI,
Pi and OpenChamber sessions across projects, including work started outside
Machiya. Native session IDs and registered worker IDs tie a session to
one row. Expand a row to follow its children. The tree uses recorded parent
links, so work without a known parent appears on its own.

The typing animation indicates a working session. Waiting, queued, completed,
stopped, failed and unknown sessions have distinct labels. **Focus mode** keeps
active groups in view and folds earlier work. Filter by source, status, project,
model or name. The default window covers seven days plus relevant ancestors.
**All history** includes older indexed sessions. Select a row to read available
user and assistant messages and load earlier pages. Commentary stays in
sequence. Consecutive tools fold into one expandable row, with the arguments,
status and result available when the source provides them. The Activity API
returns text by default and includes bounded tool records with `tools=1`.
Private reasoning is excluded. Registered workers also link to their run
conversations, where pending approvals remain visible.

The browser polls the local read-only activity endpoint every 2.5 seconds
(six seconds with all history). It does not start, resume or attach workers.
It reads the service's Codex thread and turn indexes, CLI histories from
[additional configured Codex homes](desktop/README.md#codex-account-limits),
Pi session files under `PI_CODING_AGENT_SESSION_DIR` or the Pi session
directory, and Machiya's own records. An unfinished turn inferred from local events
loses its working indicator after five minutes without a fresh signal.
**No signal** means that the monitor cannot establish the current state.

OpenChamber reports active sessions, forms and permission requests through
its local API on port `57123`. Set `AGENT_CONTROL_OPENCHAMBER_PORT` to change
the port or use `0` for local history only. OpenChamber shares the OpenCode
database, so this source can also show sessions from other OpenCode clients.
`AGENT_CONTROL_OPENCODE_DB` overrides the default
`$XDG_DATA_HOME/opencode/opencode.db` (normally
`~/.local/share/opencode/opencode.db`). Local indexes can remain available
when the app is closed. The metadata and on-demand messages are available
only to the configured localhost browser origin.

### Chat and dictation

Choose **New chat** in Activity or Offices, or click a room's door. Select
**Codex CLI**, **Pi** or **OpenChamber**, then choose the project and a model
from that harness. **Other folder…** accepts an absolute local path. An agent
name is optional. When left blank, Machiya picks a name from its roster.
Codex CLI and Pi start with read-only project access unless
you choose **Workspace write**. OpenChamber uses its own permissions.

A department door uses the company's project. The new session joins that
room as a guest. It leaves the reusable team, assignment schedule and saved
agent definitions unchanged. Use **Open chat** after sending, or select the
character. The main **New chat** button starts an independent conversation
in General. No company setup is required.

The browser checks reply support on opening a conversation and checks again
before sending. Enter sends and Shift+Enter inserts a newline. Drafts stay
in memory per conversation. A rejected send leaves the text editable.

- Chats created here in Codex CLI can choose a model within the same
  provider on a later turn. Managed workers use their existing queues.
  Configured agents and managed Pi sessions keep their saved model.
- An independent CLI thread can resume when its identity, completed turn,
  writer availability and permissions can be verified.
- In **Conversations** or **Activity**, open an existing local Codex Desktop
  thread and send your message. Machiya keeps the thread's account, model,
  effort and permissions. If the owner accepts input on the current turn,
  Machiya targets that exact turn. Otherwise a compatible Desktop queue can
  hold the message until Desktop is open and the thread is free. Older idle
  owners that lack the queue can still accept direct input. Check the original
  thread if delivery is uncertain. Machiya never starts another writer to
  drain the queue.
- On a verified asynchronous Desktop question, **Use** puts a suggestion into
  your editable draft. You can also type or dictate. **Send as message** quotes
  the question above your answer in the same conversation. Acknowledgement
  retires only that local alert. This leaves the native form separate. Complete
  blocking questions and approvals in their original client.
- For a standalone Pi session on macOS, close interactive Pi first. Replies
  reopen its exact session in a text-only sandbox. Start a managed Pi chat
  for tool use.
- OpenChamber v2 exposes models and variants through its local server.
  Wait for the current turn to finish before changing the session's model.

The read-only `openchamber_models` MCP tool lists selectable chat models from
the configured OpenChamber catalog for one existing absolute `repo_dir`. It
returns each provider, provider/model identifier, display name and supported
reasoning variants when reported for that project. The query is scoped to the
requested directory. Machiya rejects a response tagged for another project. The
result identifies the catalog as configured while leaving account availability
unverified. Provider settings and credentials are never returned, and the tool
does not start a session or send a prompt.

Four MCP tools manage project registrations in OpenChamber. Use
`openchamber_projects_list`, `openchamber_projects_create`,
`openchamber_projects_update` and `openchamber_projects_delete`. They use the
OpenChamber settings endpoint only at localhost, using port
`AGENT_CONTROL_OPENCHAMBER_PORT` when configured and otherwise 57123. A harness project
registration is separate from a Machiya project and from the directory or
repository it names. Creation requires an existing real directory and never
creates a repository. Updates change only the visible label and preserve the
other fields of that registration. Deletion removes only the harness
registration. The directory, files and repository remain in place. The tools
verify mutations with a follow-up read and report concurrent membership
changes. They exclude unrelated settings, do not send `activeProjectId`, and
reject writes unless the installed OpenChamber exposes compatible project
membership revisions. OpenChamber capabilities beyond these operations remain
unsupported.

Select the microphone and then **Finish dictation** to insert editable text
at the cursor. Cancel discards the recording. Only sending the message
submits the text to the agent. Recordings are limited to five minutes and
16 MiB. Both modes use FFmpeg 6.1 or later for decoding.

**Built in** requires `uv` and FFmpeg. Apple silicon runs Qwen3-ASR-0.6B
with MLX (1.88 GB of weights). Windows x64 runs multilingual Whisper Base
on the CPU (about 145 MB of weights) and requires the Visual C++ x64
Redistributable. The packaged worker downloads pinned dependencies and
model weights on first use. The server shares a worker across chats and unloads it after
two idle minutes. Cached inference needs no separate transcription server.

To reuse an existing model, choose **Dictation settings** next to the
microphone, select **Shared server**, and enter a model ID and a local
OpenAI-compatible HTTP endpoint ending in `/v1/audio/transcriptions`.
This optional mode sends a mono WAV to that loopback service and skips
loading the built-in model. The browser remembers the setting for this
console origin. Redirects and URLs with credentials or query strings are
rejected.

### Coordinate from any connected conversation

The local Machiya service lets any connected client find conversations and
coordinate work across the user's companies, departments, projects and accounts.
A new chat, a former worker and another coordinator can all participate at once.
They keep their own roles and history. No designated coordinator, Codex thread
metadata or change of working directory is required. Configuration changes,
permission decisions and personal inbox access keep their own authorization rules.

Use the MCP tools or the installed `machiya` CLI. Both use the same local service
and request keys. Activity also lets you search by profile or ID and copy the
exact conversation ID from its detail view.

```sh
machiya office list
machiya conversation list --company "Studio" --department "Design"
machiya conversation list --project "website" --query "review" --history
machiya conversation read --id "$CONVERSATION_ID" --check-delivery
machiya conversation send --id "$CONVERSATION_ID" --request-key "$REQUEST_KEY" --file - < question.txt
machiya conversation wait --request-key "$REQUEST_KEY" --timeout-ms 25000
```

1. Use `conversation_list` to find the original account and harness. An
   unfiltered search shows recent conversations. Filters include older and
   withdrawn sessions by default. Page with `limit` and `offset`.
2. Read the selected `conversation_id` with `conversation_read` and
   `check_delivery: true`. Readability and delivery are independent. Verify
   the destination before sharing context. Busy sessions, missing owners and
   pending questions may require attention in the original client.
3. Use `conversation_send` with a unique, stable `request_key` for one authorized
   message. It continues the same conversation with its existing settings.
   The visible request reference lets Machiya identify the matching reply.
   Reusing the key with a different destination or text is rejected.
4. Use `conversation_wait` from any connected client, even after a restart.
   `timeout_ms: 0` checks once. Only `completed` confirms the matching reply.
   If a receipt is uncertain, a wait times out or history becomes unavailable,
   keep the original key and check the owner before any further action. The
   local receipt stores identifiers and digests, without duplicating chat text.

When `delivery.desktop_handoff` is available, a local Codex Desktop host with
explicit user permission can use `conversation_prepare` (`machiya conversation
prepare`) in place of `conversation_send`. Only the first reservation returns
`handoff`. Pass that object unchanged to the host's `send_message_to_thread`
once, then observe the same key. Preparation alone sends nothing. A separate
app server reporting `notLoaded` cannot prove that Desktop has released a thread.

For a department assignment, use `office_company_list` to get its IDs and
company revision, then `office_assign` and `office_result`.

```sh
machiya office assign --company "$COMPANY_ID" --department "$DEPARTMENT_ID" \
  --revision "$REVISION" --request-key "$JOB_KEY" --file brief.txt
machiya office result --company "$COMPANY_ID" --job "$JOB_ID"
```

Assignments default to read-only work, automatic team selection and continued
context. Use `--sandbox workspace` for authorized edits. Choose `--context fresh`
only when the user wants new sessions. Repeating the original assignment with
the same key returns its job ID. A different coordinator can retrieve its results.

### Project offices

Open **Offices** (`#/office`) to see **Company → All projects** immediately.
Its shared room, **General**, shows standalone Codex, Codex CLI, Pi,
OpenChamber and Machiya sessions, including their subagents. A worker
assigned to a project company and its descendants stay in that company.
Separate invocations of the same agent definition can still appear in General.

The room shows ongoing work, including queued sessions, requests for
input and the parents of active subagents. A finished session stays at its
desk for six seconds and can rest at the coffee machine for ten minutes.
An interrupted Codex turn appears as **Paused**. To remove an inactive
agent immediately, open its conversation and choose **Dismiss from office**.
Finish or interrupt active work and resolve pending requests first.
Dismissal affects only Machiya’s office. It preserves the native thread,
results and history. New work brings the agent back. A native interruption
alone does not reliably indicate that the user dismissed the agent.
Select **Company → Sessions and history** or the room sign to search the
last seven days, expand a team or load the full history. Opening the room
does not launch workers, create a company or resume a conversation.

In Company, **Building** shows one window per project on the floor. Select
a window or a project in the company menu to focus on it. **All projects**
returns to the shared room. Sessions share a window when they use the same
working directory. If two folders share a name, their labels include the
parent folder. The selected folder stays the same when you load older history.
Project companies use the full folder path for assignments.

To keep a reusable team, choose **New company** in the company menu, select an existing project
folder, and name its departments. Give each team
a goal and choose its lead, marked with a crown. Use saved agents or create
a reusable definition directly in the editor. **Duplicate** copies the
organization to another project with independent assignments, sessions and
channels. Both projects refer to the same saved definitions and artwork.
Select the company icon to switch projects, manage the team, add a department
or see the assignment history. Hover over the icon for the company name.
Use the magnifying glass to switch between the building and offices, or the
pencil to start a chat. The menu at the top left opens the other Machiya screens.

Select **Building** or press **−** to see a window for each department.
Warm light means that at least one member or subagent is working. A gold **?**
marks a pending question on the project or department window and above the
character asking it. Work can continue while a question is open. Other waits
and permission prompts use a pause symbol on the window.
Select a window to enter that room. **Offices**, **+** and pinch gestures
also switch views. Companies with seven or more departments first open
on the building. The browser remembers the last view per company.

When a session publishes a task list, select the board in its office to read
the tasks and their current status. Use the conversation picker if several
sessions share the room. Codex Desktop and CLI use the latest acknowledged
checklist in the recent local session log. OpenCode 1 uses its saved task
list. OpenChamber and OpenCode 2 use the latest completed native `todowrite`
in recent session history when the installed harness enables that tool.

The office follows structured Machiya questions across harnesses,
including Pi workers. It also recognizes pending OpenChamber forms, questions
from active workers on their registered local OpenCode 1 server and Codex
input requests. Async Codex questions require the local thread history
to expose question IDs and matching replies in the active turn. Blocking
requests use the recent session log. Standalone Pi sessions lack a reliable
pending-question signal. The indicator never guesses from chat text.

The **Building** and **Offices** inbox, **Full Console** and the corresponding conversation show
pending Codex questions as read-only cards. Async requests use the current
turn's question IDs, titles and available choices. Blocking requests use
structured tool arguments in the current session log. If only a pending
signal is available, the card shows a notice. Answer in the original Codex
client. The card clears on resolution, turn end or an explicit local answer
recorded by the operator. Native cards are separate
from Machiya questions and file reviews, which remain answerable here.

Use **Assign work** for one or more departments. Select a department sign
for **Assign goal**, its team channel, members, history and editing.
Each department accepts one active assignment. Its lead can handle the task
alone or delegate to selected team members and then review the results.
Manual selection uses the saved stages. Members at the same stage work in
parallel and later stages receive the earlier public results. Assign separate
responsibilities when granting write access to the same project directory.
**Stop assignment** in the department menu requests interruption and
prevents later stages from starting.

Assignments use configured Pi or Codex workers. Each seat can continue its
completed conversation in that project. **Start fresh sessions** creates new
worker conversations while preserving the department and its channels.
Changes to the execution configuration or access level can require a fresh
session. The provider controls context compaction, caching and cost.

The floor follows reported worker status. A character types at its desk,
waits there for input and takes a break after a short completion pause.
On a break, characters can take a walk, sit on the sofa, or pick up a mug
at the machine and return it there. These activities are randomized visual
cues. They do not start a worker or indicate that its context is cached.
Hover over a resting character or tab to it to see its name and model.
New arrivals and departing members walk through the door. Each desk stays in
place during breaks and visits, then folds away when its owner leaves the
office. Subagents use an amber robot with a single lens and work at laptops
on trestle desks. All characters keep the same
scale at work, on the move and at the coffee machine. Nameplates show the
model when known. Select a character to open its conversation.
The department sign also opens the full hierarchy of subagents. The office
respects reduced motion. In **Settings → Agents**,
choose the robot, the [built-in corgi](web/public/characters/corgi.png) or a
transparent PNG with four columns of square frames. A six-row sheet includes
a walk cycle and a sip cycle. Four-row sheets still work with the built-in
motion and cup. The [sprite guide](skills/agent-sprite/SKILL.md) describes
the poses and includes a prompt for an image generator.

**Channels** collects the company feed, department channels, shared
conversations and member-to-member messages. Shared channels appear after
the first post. Select a router to open its department channel. In General,
the router opens the actual conversations of unassigned agents in the current
project view. Select an agent in either office to open that conversation in
the same panel. Use the sidebar to switch conversations or browse the current
company's channels and direct messages. You can reply when the harness supports it.
For a direct message in
the same room the sender walks over to the recipient. A paper plane carries
messages between departments. A speech bubble marks a group post. Select the
bubble to open the conversation.

An envelope on a monitor means that the agent still has mail pending.
It clears when the worker receives the context for a turn. Opening a channel
or replaying an exchange has no effect on delivery. The indicator tracks
delivery only. It cannot confirm comprehension or completion of the work.

New native inputs observed after opening Office briefly light up the
recipient's computer. A resting recipient gets an alert before returning to
their desk. When the delivery also identifies a sender in the same room, that
character visits the recipient at their current location and the recipient
returns after the exchange. Office remembers the delivery ID across refreshes
in the same tab. The visual effects use identities and timestamps only and
leave each agent's execution state intact.

Machiya can confirm Codex Desktop native thread sends from a successful
tool receipt paired with the recipient's projected delivery item. OpenCode 2
subagent results are attributed to the child and its verified parent. For
Machiya sends from a verified Codex thread to managed Pi, the observed
start acknowledgement supplies delivery. Codex, OpenCode and standalone Pi
can also provide a recipient-only notice from a persisted user input. An
OpenCode dispatch acceptance alone does not establish who delivered a
message. Manual input, including Computer Use, has no sender character.

Cables stay hidden by default. Choose **Show connections** from the company
menu to display established shared channels and recent direct messages.
Select a cable to read its history or use the replay button in **Channels**
to see an exchange on the floor again.

Workers publish a short line in a public assistant message using `@team`,
`@company`, `@call[Sound]` for the shared channel with Sound, or
`@dm[Sound/1]` for the first person in the Sound directory. Office routes a
direct message to those two members and shows it to the operator. It remains
in the originating worker's transcript. Treat the local console, database and
transcripts as trusted operator surfaces. Posts supply context on the next
turn and can be read during work. They never start a task on their own.

With the local skill installed, use `$agent-office` from any connected thread
for coordination. The local console helper also supports these commands.

```bash
node skills/agent-office/scripts/office.mjs list
node skills/agent-office/scripts/office.mjs status "$COMPANY_ID"
node skills/agent-office/scripts/office.mjs channels "$COMPANY_ID"
node skills/agent-office/scripts/office.mjs --help
```

Model-facing MCP tools can prepare this same Office layout. Use
`office_company_list` to resolve IDs and revisions. Use `office_company_create`
with a local project directory and at least one staffed department. Use
`office_department_configure` to add a department or patch the named fields of
an existing department. Both writes use the browser editor's company and
roster validation and leave existing running assignments under their current
configuration.

Use the existing `agent_definition_list`, `agent_definition_get`,
`agent_definition_inventory` and `agent_definition_configure` tools to create
or edit a saved team member. A minimal create supplies `patch.name`. Omitting
the harness uses Pi, and a compatible model and effort are selected from the
inventory when omitted. Explicit capabilities stay scoped to the definition.
The supported execution harnesses for saved definitions are Pi and Codex.
Configuration does not launch a worker, and activity discovery continues to
show external sessions independently. See the [Agent Office helper](skills/agent-office/SKILL.md)
for use from a local operator thread whose native tool list is older.

### Start the browser console

```bash
machiya web start --port 3766 --api-port 3767
```

From a built checkout, run `./mcp/agent-control/bin/machiya web start --mode static`
and open `http://localhost:3766/`.

Rebuild the packaged static runtime before starting when developing or
refreshing a marketplace install:

```bash
machiya web start --rebuild --port 3766 --api-port 3767
```

The web UI opens at `http://localhost:3766`. The private API/WebSocket surface
is served on `http://localhost:3767` by default. HTML is served with
`Cache-Control: no-store` so local console refreshes pick up new plugin
versions immediately, while hashed static assets are cacheable.

From a local operator thread, use `navigate_agent_control_office` to navigate an
already-open console. These are the supported arguments:

| View | Example |
|---|---|
| Building | `{"view":"building"}` |
| Department | `{"view":"department","company":"Studio","department":"Audio"}` |
| Agent conversation | `{"view":"agent_chat","agent":"Ada"}` |
| Company conversations | `{"view":"company_chat","company":"Studio"}` |

Company, department and agent references accept exact names or IDs. If a
destination is ambiguous, choose an ID from the returned candidates. Use the
company ID `company` for General. Building and company conversations use the
selected workspace when company is omitted.

`reload_agent_control_console` fetches the currently
served page and restores the current screen and Office selection when available.
Both tools accept an optional `console` selector of `desktop` or `browser`.
If several eligible consoles are open, focus the desired one before issuing
the command. `applied` means the visible console confirmed the change. A
`queued` command can still be applied before it expires. Both tools use
private local IPC on macOS, Linux and Windows and require a connected console. The
[Agent Office helper](skills/agent-office/SKILL.md) can invoke these tools from a
fresh local MCP client while a host still has an older tool list.

You can also start only the API/WebSocket server for custom tools. It exposes
compact run snapshots, agent messages, log tails, registered artifact image
files, relationship links, usage snapshots, and a `/ws/control` stream for
snapshots, events, and selected agent log updates.

Start it with:

```bash
machiya server start --port 3766
```

The default host is `localhost`. Both the console and the API server are
local-only in v0.

Machiya uses one local Streamable HTTP service for all chats at
`http://localhost:17662/mcp`. Opening another chat creates only a protocol
session in that process: it does not launch another Node server or stdio bridge.
The controller, SQLite connection, session watchers and inlined console HTML
are shared. Tool identity, panel ownership, request IDs and cancellation remain
separate for each client.

On macOS, the packaged `scripts/install-machiya-link.sh` installs/updates the
user LaunchAgent `dev.machiya.mcp` (or its existing legacy job during migration), which starts the service at login and
restarts it after a crash. It uses the packaged runtime and a fixed Node binary,
without installing a system-wide service. The endpoint binds only to localhost,
rejects browser origins and requires a random bearer stored in private files
under `~/.machiya/`. The HTTP header helper reads that credential locally;
it is never included in the plugin archive or command line.

Run the linker after every marketplace update so the service points at the new
package. Service installation is idempotent and retains the same credential.
Inspect it with:

```bash
node "$plugin_root/mcp/agent-control/service.mjs" status
```

Local rollout notifications trigger at most one status refresh per second.
Unchanged/unavailable sessions back off to 30 seconds, with polling retained as
recovery for missed filesystem notifications. Missing-session discovery is cached
for at most five seconds. A cheap SQLite data-version check discovers CLI changes
without repeatedly scanning all agents. There is no distributed supervisor
election, per-chat backend, cluster coordinator or general-purpose queue.

Disconnecting a tool POST cancels only that request. Closing a session preserves
the other chats and the shared controller; durable events remain replayable.
Disconnected idle protocol sessions expire after 30 minutes. Connected chats
retain their session even when idle. Service shutdown drains local work with a five-second
process deadline and does not stop durable workers. Explicit stdio debugging
remains available through the runner without `--http`; it is not the plugin's
normal transport.

Blocking waits are available but must be explicitly acknowledged. They are
useful for command-line debugging and short opt-in foreground waits:

```bash
machiya agent wait --agent <agent-id> --allow-blocking-wait --interval-ms 5000
machiya sub wait --subscription <subscription-id> --allow-blocking-wait --interval-ms 5000
```

`sub wait` waits for the matching event even when the subscriber backend cannot
receive an inbound message. The returned JSON includes whether the event was
actually delivered to the subscriber.

For an in-turn Codex coordinator, use the MCP `subscription_wait` tool with
`allow_blocking_wait: true` (or keep `machiya sub wait` in a foreground
process). Machiya returns the durable matching event directly to the
waiting coordinator; `delivered: false` means the physical subscriber message
could not be injected, but the coordinator has still been woken with the event.

While a blocking wait is open, the model is not polling or reading worker
transcripts; Machiya refreshes status in normal code and returns compact
terminal state. For non-Codex or external orchestrators, prefer detached
watchers so the orchestrator process can end. For normal Codex Desktop
orchestration, keep detached supervision and consume the automatic conversation
subscription with `run_wait`, indefinitely or with a one-hour timeout. Legacy
`agent_wait` / `subscription_wait` remain explicit diagnostic operations. The
flow watcher refreshes the whole run through later phases and coordinator gates,
until completion, cancellation, run shutdown, or its configured timeout.

Delivered subscription messages are compact human-readable notifications. They
include the event type, event id, run id, source agent, subscriber, status,
short backend message, and the subscriber's registered `objective`. Register
subscribers with an actionable objective, for example "When this event arrives,
run final review using these artifact paths...". This avoids sending a separate
setup turn just to explain what the subscriber should do when it wakes, while
keeping Codex threads readable instead of filling them with raw JSON payloads.
When the subscriber backend is `codex-thread`, Machiya adds a short
Codex Desktop visibility note with the target thread id. It explains that
app-server delivery is durable controller plumbing, but may not live-refresh an
already-open Codex Desktop view. The receiving thread must continue normally
from the delivered event; it must not try to force-refresh itself through
native thread tools.

## Interactive Permissions And Agent Access

Managed `codex-cli` and `codex-thread` workers can expose real runtime permission
requests in both the shared chat and their graph card. Both controls act on the
same request: review its command, file changes, or permission scope, then approve
or reject it. Chat places the request beside its exact tool invocation; the graph
card opens its details from **Review permission**. Access settings are in a
compact menu. Available choices come from the owning runtime. When Codex offers
only cancellation as rejection, the control says **Reject & interrupt**;
the agent remains available for a later continuation. A decision is not resolved
until the runtime confirms it. Expired or disconnected requests cannot be
replayed through another connection.

Opt in at worker creation with MCP `worker_launch`'s
`approval_policy: "on-request"`. Managed CLI workers also support
`machiya worker launch --backend codex-cli --approval-policy on-request`.
The short-lived `machiya` launch command cannot own a Codex-thread approval
channel; use MCP launch for that backend. Existing launch defaults stay intact.
A denial under `never` is not an approval request that can be granted afterward.

Interactive CLI workers use the selected Codex executable's app-server protocol
under their detached supervisor, retaining the same session UUID, profile,
provider, and credentials. `codex exec` has no interactive response channel.
The profile bridge supports model/provider/reasoning and other scalar model
settings, boolean feature switches, MCP server enablement, and workspace network
access. Unsupported profile settings, including profile-relative paths, fail
before dispatch rather than being dropped. Trusted project configuration keeps
its precedence; changing transport alone does not widen the sandbox.

The **Access** control is available in the same two views for managed Codex
workers. It records the user's requested sandbox and approval policy separately
from the policy the runtime actually reports. Changes apply at the next turn,
after confirmation by that runtime; they do not interrupt current work or alter
an existing permission request. An existing managed CLI session can enter the
interactive transport on that next turn without changing its identity. Attached
sessions and other backends do not acquire this capability merely by appearing
in the console. Keep requester observation and its event cursor while awaiting
a decision, and continue the same execution after resolution.

## Goals

Machiya goals are controller-owned. Register a goal against the
orchestrator agent for a run, then use controller operations to decide when the
owner should be asked whether the goal is complete, should continue, or is
blocked.

Creating a goal does not create a heartbeat by default. Heartbeats are optional
supervision signals and should be created only when a caller explicitly wants
periodic idle-timeout checks. Heartbeat events are deterministic controller
events: they are emitted by `poll`, a detached watcher, the MCP server polling
loop, or the local API server loop, not by an always-running background model
turn.

Goal completion confirmation is deferred while any `parent_child` descendant of
the goal owner is active. Use deterministic waiting instead of model-side
polling:

```bash
machiya goal register --agent <orchestrator-agent-id> --objective "..."
machiya goal wait-confirm --goal <goal-id> --allow-blocking-wait --timeout 8h --interval-ms 30000
```

External model orchestrators should run goal confirmation from a detached
watcher or persistent controller process when child agents may still be running.
A visible native Codex coordinator may instead keep its current turn open with a
blocking MCP wait so Desktop continuity stays native.

Goal elapsed time is measured from the goal record's `created_at` until a
terminal goal status update (`complete`, `blocked`, or `cancelled`). Worker and
phase elapsed times come from Machiya agent timestamps and lifecycle
events.

Office avatars show a targeting reticle when an Machiya goal is active or
set to continue, or when their own session reports an active native Goal.
Session observation supports Codex Desktop and CLI, OpenChamber session Goals,
and OpenCode 2's native `/goal` where their local stores expose the state.
Standalone Pi and older OpenCode sessions without native Goal metadata use the
standard face unless an Machiya goal is registered for the agent.

Office shows a headset and microphone while an existing Codex app-server
connection observes a live audio conversation. Realtime v1 and v3 starts
identify audio conversations. The v2 start event does not reliably distinguish
a call from other realtime modes. A close, error, unload or lost connection
clears the indicator. Machiya shares only the thread ID and a
short-lived presence record between its local processes. The observer opts out
of realtime audio, transcript and content notifications.

The headset needs an observed start from the server that owns the thread.
An already-running call without that signal, such as a private Codex Desktop
connection that Machiya cannot observe, leaves the headset off. Dictation
does not activate it. A headset and the Goal reticle can appear together.

Codex Desktop `0.178.0-alpha.5` exposes no supported read-only call snapshot
by thread. `thread/read` reports thread activity and waiting flags.
`thread/realtime/list` is persisted history that can contain voice transcript
fields. `thread/timeline/list` reports the realtime session at a historical
page boundary. These do not verify a call on an initial or reconnected Office
view, even for a known thread ID. Late attachment needs the Desktop process
that owns the call to publish a metadata-only per-thread status together with
an ordered update stream or a revision that can be reconciled after reconnect.
See the [installed-version protocol](https://github.com/openai/codex/blob/9776d3c2ab8e0f822058177ea4db70103e76fcd6/codex-rs/app-server-protocol/src/protocol/common.rs#L1222-L1269),
[realtime history contract](https://github.com/openai/codex/blob/9776d3c2ab8e0f822058177ea4db70103e76fcd6/codex-rs/app-server-protocol/src/protocol/v2/realtime_history.rs#L9-L84)
and [timeline projection](https://github.com/openai/codex/blob/9776d3c2ab8e0f822058177ea4db70103e76fcd6/codex-rs/thread-store/src/local/thread_history/realtime.rs#L214-L262).

## Declarative Flows

Machiya can validate and track declarative flow instances. A flow config
defines steps, named artifacts, required inputs and outputs, structured step
reports, and generic transitions over reported result fields. Config files may
be YAML or JSON. The controller does not interpret domain values such as task
sizes or review outcomes; it only validates the configured schema, checks
required artifact paths, records the selected transition, and activates the next
step, dispatches ready workers through `flow_continue`, or notifies the
orchestrator when the config explicitly asks for feedback/decision.

Flow config files support shell-style environment placeholders in string values:

- `${VAR}` requires `VAR` to be present.
- `${VAR-default}` uses `default` only when `VAR` is unset.
- `${VAR:-default}` uses `default` when `VAR` is unset or empty.

Use `${VAR:-default}` for backend and connection settings. Model and reasoning
fields are literal defaults; project overrides belong in `.agents/models.toml`.
Machiya does not source `.env` files.
When validation receives `--config-file`, prompt file references are checked
relative to the flow config file.

Roles use a persistent Machiya identity by default. An independent
reviewer that may request corrections should keep `agent_lifecycle: reuse`: its
backend worker starts with clean context on the first review and the same worker
handles every later review iteration. Reserve `fresh_per_step` for workflows
that intentionally require a different worker for every step instance.

Machiya also exposes flow catalogs for discovery. The bundled catalog,
`repo-flows`, points at this repository's top-level `flows/` directory or the
installed marketplace root. User-added flows belong outside the repository in
`user-flows`, which defaults to `$HOME/.machiya/flows`.
Use `flow_catalog_list` / `machiya flow catalog list` to discover available
flow ids, and `flow_catalog_get` / `machiya flow catalog get --flow <flow-id>`
to resolve a flow id or directory name to its config path and loaded config.
Set `AGENT_CONTROL_FLOW_CATALOG_DIR` only when a local runtime needs to override
the bundled catalog root. Set `AGENT_CONTROL_USER_FLOW_CATALOG_DIR` to override
the user flow catalog directly, or set `AGENT_CONTROL_HOME` /
`AGENT_CONTROL_USER_DIR` to move the whole user Machiya home.

Flow artifacts are named resources. Steps consume artifact paths through
`inputs` and produce artifact paths through `outputs`; agents do not wait on
arbitrary files. If a required input or output artifact is missing, the step is
blocked and a compact flow event is emitted.

Flow prompts are named resources too. A config may define top-level `prompts`
and then reference them from `roles` or `steps` with `prompt_ref`, or it may use
`prompt_path` directly on a role/step. Prompt paths must point to Markdown
files (`.md`). Machiya validates and records the references, but it does
not read prompt files into controller state; the runner resolves prompt paths
and composes the worker message. When a step is activated, its `input_json` and
`flow.step_started` event include ordered `prompt_sources`: role prompt first,
then step prompt. They also include structured `input_artifacts`,
`output_artifacts`, a generated `runtime_contract`, and a generated
`reporting_contract`.

The runtime contract carries the effective objective, repository directory,
input artifact paths, output artifact paths, artifact descriptions, and
artifact handling rules. A manual transition can add coordinator context; that
latest context is authoritative wherever it adds to, clarifies, or conflicts
with the original run title. The reporting contract carries the exact MCP tool
name, CLI fallback command, `step_instance_id`, result schema, allowed routing
values, report artifact payload, and examples for that active step.

Runners should pass `runtime_contract.markdown` and
`reporting_contract.markdown` to workers instead of relying on workers to know
Machiya skills, hardcoded paths, or hardcoded report labels. The flow
config remains the source of truth; generated contracts are only step-specific
renderings of that config and the resolved runtime values.

The runner/coordinator must stay out of step execution. It should not write
step artifacts, infer semantic conclusions from artifacts, or submit
`flow report` on behalf of a worker unless the worker explicitly returned the
report payload or compact report text. If a worker reaches a terminal status
without reporting, Machiya marks the step blocked for orchestration. This
keeps flow runs honest in the console and avoids spending coordinator tokens
doing worker work.

The runtime is backend-neutral but can dispatch configured role backends through
`flow_continue`. A normal worker report validates the result, records artifact
bindings, selects the configured transition, activates the next step, and
auto-continues by default. The orchestrator is subscribed only to configured
flow notifications and blockers; ordinary step-to-step transitions do not need a
coordinator wakeup.

Native-only roles can request the Codex subagent v2 bridge explicitly:

```yaml
roles:
  native_worker:
    backend: codex-subagent
    model: ""
    backend_options:
      codex_subagent:
        fork_turns: none
```

`fork_turns` accepts `none`, `all`, or a positive integer string. Native roles
inherit the root model and reasoning effort, so nonempty overrides are rejected.
Set a bundled role's backend to `codex-subagent` and clear both its model and
reasoning-effort variables to opt in with the safe default `fork_turns: none`. Because
`backend_options` are rejected on non-native backends, configurable bundled
roles do not carry dormant native options.

For `codex-subagent`, the root coordinator claims each persisted logical action,
executes exactly one native collaboration tool (`spawn_agent`, `send_message`,
`followup_task`, or `interrupt_agent`), and acknowledges the result. Recovery
first uses `list_agents` and then `agent_external_sync`; an exact existing task
is reused instead of duplicated. Workers only implement and report their own
step—they never orchestrate siblings.

The CLI writes bridge and action-claim credentials to Machiya's private
local credential store with restrictive directory/file permissions.
`machiya flow launch` returns only `bridge_grant.bridge_grant_id`;
`machiya action claim` accepts that public reference, stores its one-time
action token, and returns only claim metadata plus the native request.
`machiya action ack` resolves the token locally. Later continue, dispatch,
claim, and external-sync commands accept `--bridge-grant <id>`. Raw token flags
are advanced-only and no normal CLI output prints them. Neither tokens nor
their public control references belong in chat, events, logs, UI, artifacts,
prompts, worker messages, or summaries.
The private request returned by claim is used only to call its exact native
tool; workers receive the intended task message, never bridge/action control
data.

Missing, revoked, expired, unsafe, or ambiguous local credentials block the
operation instead of falling back to a new login or broader credential.

For authoring semantics, transition patterns, subscriptions, and visual
relationship guidance, see [`docs/flow-patterns.md`](docs/flow-patterns.md).

```bash
machiya flow schema
machiya flow validate --config-file ./flow.yaml
machiya --admin-key "$AGENT_CONTROL_ADMIN_KEY" flow launch \
  --config-file ./flow.yaml \
  --title "Classify and route task" \
  --repo-dir "$PWD"
machiya --admin-key "$AGENT_CONTROL_ADMIN_KEY" flow start \
  --config-file ./flow.yaml \
  --run-title "Classify and route task"
machiya flow continue --flow <flow-instance-id>
machiya flow report \
  --step <step-instance-id> \
  --status completed \
  --result-json '{"size":"s"}' \
  --artifact analysis=/tmp/machiya/analysis.md
machiya flow get --flow <flow-instance-id>
```

`machiya flow launch` returns a compact control result for visible
coordinators. The stable fields are `next`, `run_id`, `flow_instance_id`,
`active_step`, `worker_agent_id`, `expected_artifacts`, `blocked_reason`, and
`ui_url`. A `next` value of
`worker_dispatched_wait_for_run_events`,
`worker_already_running_wait_for_run_events`, or
`worker_start_in_progress_wait_for_run_events` means the coordinator keeps
its turn open and calls `run_wait` with the returned `observer.wait_contract`.
`native_subagent_action_required` means the root must claim the returned safe
action reference, execute its exact native collaboration tool, acknowledge it,
and then enter `run_wait` after a successful spawn without ending the turn. The CLI returns a public
`bridge_grant` reference while persisting the scoped bridge credential
privately; neither the reference nor any token is copied into the user-facing
launch summary.
`orchestrator_action_required`, `flow_blocked`, `flow_completed`, and
`flow_cancelled` are terminal or human-decision control states. A blocker
stops dependent dispatch but does not automatically end event observation.

The same surface is available through MCP as `flow_catalog_list`,
`flow_catalog_get`, `flow_validate_config`, `flow_start`, `flow_get`,
`flow_continue`, `flow_step_start`, and `flow_step_report`. Use
`flow_step_start` when a `notify` transition asks the orchestrator to choose the
next configured step. Put the complete correction, newly clarified user answer,
or approval context in its `reason` so the target worker receives the effective
objective. When a worker reports invalid structured data, omits a
required artifact, or terminates without reporting, the flow instance moves to
`blocked` so an orchestrator can correct, retry, or cancel.

## Interfaces

- MCP server: `agent_control`
- CLI: `machiya`
- Web console: `machiya web start --port 3766 --api-port 3767`
- Static web build: `machiya web build`
- API/WebSocket server: `machiya server start --port 3766`
- State: `$HOME/.machiya/state.sqlite`
- Runtime files: `$HOME/.machiya/runs/<run-id>/`

CLI commands print JSON on success. Runtime, controller, and validation errors
also print structured JSON to stderr before exiting non-zero:

```json
{
  "ok": false,
  "error": {
    "message": "Agent not found: agent_missing",
    "reason": "tool_error",
    "details": {
      "agentId": "agent_missing"
    },
    "name": "ControllerError"
  }
}
```

Callers should read `error.reason` and `error.details` instead of parsing human
error text.

## Lifecycle

- `stop` asks a backend to stop execution.
- `unregister` hides an agent from active tracking while preserving its history.
- `purge` physically deletes controller database rows and controller-owned
  runtime files.

Purge commands are intentionally separate because they are destructive. They
never delete arbitrary artifact paths in target repositories; runtime deletion
is limited to `$HOME/.machiya/runs/...`.

When a run should be cancelled completely, prefer `run purge --stop-first
--force`. The controller attempts to stop active workers before deleting rows,
including recovering OpenCode PID/log metadata from the controller runtime
directory if a launch was interrupted before the backend handle reached SQLite.

Examples:

```bash
machiya agent purge --agent <agent-id> --dry-run
machiya run purge --run <run-id> --stop-first --force
machiya maintenance purge-old --older-than 7d --dry-run
```

## Backends

The first backend adapters are:

- `opencode-server`: starts detached OpenCode CLI workers attached to an
  OpenCode server. For local `localhost` servers, Machiya verifies the
  server before each worker start and starts it as a detached local process if
  it is down. Machiya does not install a persistent LaunchAgent for this
  server; if the server is stopped later, the next local worker start can bring
  it back up. To launch a worker in the running OpenChamber application, use
  `worker_launch` with `backend: "opencode-server"`,
  `server: "http://localhost:57123/api"`, and an exact model ID such as
  `model: "softec-ai-lab/yoda"`. Set `reasoning_effort` to a supported model
  variant if desired. The OpenChamber session stays available to
  `agent_status`, `agent_read_latest`, `agent_send_message` and `agent_stop`.
- `codex-thread`: creates, attaches, messages, reads, and interrupts Codex
  threads through Codex app-server. The default transport is the documented
  Unix socket transport so Machiya can use a persistent local app-server
  without opening a TCP port:

  ```bash
  codex app-server --listen unix://
  export CODEX_APP_SERVER_URL=unix://
  ```

  The documented stdio JSONL transport is also supported for short-lived direct
  operations:

  ```bash
  export CODEX_APP_SERVER_URL=stdio://
  ```

  If the persistent Unix app-server is older than the Codex Desktop build that
  created a target thread, Machiya retries rollout reads and wakeups
  through a compatible stdio app-server. On macOS it automatically detects the
  Codex binary bundled inside `ChatGPT.app`; another compatible command can be
  supplied with `CODEX_APP_SERVER_COMPAT_COMMAND`.

  Handles marked with `agent_control_role: "orchestrator"` use the app-server's
  `thread/inject_items` operation for notifications first. That appends a
  model-visible user item to an already active Codex turn without opening a
  competing writer; if the target server cannot inject into the loaded thread,
  Machiya falls back to the normal turn/resume path.

  The current Codex thread id is usually available to runner shells as
  `CODEX_THREAD_ID`.

  App-server delivery is the supported durable transport for creating,
  resuming, reading, and interrupting Codex threads. Current Codex Desktop
  builds may not live-refresh an already-open thread when an external
  app-server client starts a turn, even though the turn is durable and will be
  visible after the Desktop app reloads the thread. Do not ask an
	  app-server-delivered turn to force-refresh itself through native thread
	  tools; that native tool surface is only available to an already-active Codex
	  Desktop session. If a workflow needs guaranteed live Desktop continuity from
	  a Codex coordinator, report that current app-server delivery cannot guarantee
	  it. External Machiya app-server delivery should be treated as durable
	  wakeup plumbing, not as a UI-refresh guarantee.
- `codex-subagent`: persists native Codex subagent v2 actions for execution by
  the visible root coordinator. Machiya never calls collaboration tools
  from the MCP process. The root claims an action, maps it to exactly one native
  call, acknowledges success/failure, and synchronizes observed native state.
  This keeps Desktop-visible orchestration native while retaining durable flow,
  artifact, and transition state in Machiya.

For `codex-thread`, the default `unix://` connection starts the local Codex
app-server daemon automatically if its socket is missing or refused. Explicit
custom sockets, WebSocket URLs, and stdio transports keep their selected
configuration. Unix control sockets disable WebSocket compression because
Codex rejects the compression extension during the handshake.

## Standalone Workers

### Pi RPC workers

`pi-rpc` runs an installed Pi coding agent as a detached managed worker. Install
Pi separately (tested with 1.5.0) and expose `pi` on the service's `PATH`, or select an
executable with `AGENT_CONTROL_PI_BIN`. This backend supports macOS standalone
workers, saved agents and compatible declarative flow phases. Attachments,
Codex profiles and interactive process-permission policies are not portable.

Configure the provider in Pi's `models.json` with an exact model ID. Managed Pi
currently reads strict JSON configuration. A command-backed `apiKey`, such as
`"!/absolute/path/to/existing-token-helper"`, reuses a credential helper without
putting its output in a prompt, process argument or controller record. The
worker snapshots only the selected provider/model and selected stored auth
entry in a private directory; later source configuration edits do not silently
change that worker's provider. Providers requiring writes to their credential
file for OAuth refresh are not supported by this initial read-only snapshot.

```json
{"backend":"pi-rpc","model":"softec-ai-lab/yoda","sandbox":"read_only","title":"Review with Yoda","prompt":"Review the current source without editing files.","repo_dir":"/path/to/repo"}
```

The equivalent CLI launch uses `machiya worker launch --backend pi-rpc
--model softec-ai-lab/yoda --sandbox read_only --title "Review with Yoda"
--phase analysis --repo /path/to/repo --prompt "Review the current source."`.
An explicit Pi model must be an exact `provider/model`; no fuzzy model choice
or provider fallback is accepted. With no model, a valid configured Pi default
or the sole available model is used; ambiguous/missing defaults fail clearly. `reasoning_effort` selects a Pi thinking level, and the
worker rejects a level Pi cannot retain instead of silently clamping it.

Pi does not supply a native sandbox. Machiya wraps the whole Pi process
and its descendants in the macOS process sandbox. `read_only` allows writes only
to that worker's Pi sessions, temporary files and credential/settings read locks;
`workspace` additionally permits writes inside the canonical repository folder.
The supervisor's queue, state, credentials and provider snapshot remain outside
those writable paths. The process cannot read operator Machiya credentials
or other executions. Only its own Pi resources and exact assigned flow artifacts
are readable exceptions. Unsupported platforms fail before prompt dispatch.
The child receives OS runtime variables and only the selected provider's explicit
credential environment bindings. Desktop conversation IDs and unrelated API keys
are not inherited. Executable project resources remain disabled.

Saved agents compile inherited developer instructions, user/project AGENTS files
and definition instructions into an immutable prompt. Explicit selected SKILL.md
paths retain their relative references; the complete skill trees are fingerprinted
and checked on continuation. Plugin selections decompose into their selected
skills, MCP servers and apps, including disabled children and original order.
Pi's effective instructions, skills and tool catalog are checked through a
controlled extension before any model prompt; flags alone do not prove loading.

A dedicated Codex tool-only host supplies authenticated selected MCP/app tools
without a Codex inference turn. A localhost MCP broker gives Pi only a random
worker-scoped credential, never the global service bearer or app tokens. Agent
Control calls are restricted to the worker's own questions and assigned flow.
The broker checks effective tool/account approval policy before raw forwarding;
`prompt`, unknown policy, unsupported UI/desktop interactions and unavailable
selected resources return explicit errors. Larger catalogs use deferred tool
search while retaining every selected tool. Continuations restore the current
branch's recorded deferred activations within the same frozen selection;
historical removals remain effective. Standard MCP resources/templates and
resource links are attributed to their selected server. App data resources and
links require connector, account and originating-call attribution that this
bridge cannot yet preserve, so they return an explicit incompatibility error;
MCP App UI resources are also unsupported. Codex's global plugin/skill discovery
resources stay private to the host; selected skills use the pinned local files.

Codex's skill-catalog token budget and mutable OAuth credential refresh are not
implemented by this Pi route. Pi flow phases can report from their assigned
worker; evidence operations other than `read_receipt` and work-package workers
require a compatible execution harness because their host executors do not yet
inherit Pi's process sandbox. A phase declaring those operations fails before
its prompt. Explicit Codex roles retain the existing evidence/package workflows.

Each turn confirms the effective provider, model, API, endpoint and persistent
session identity before sending its prompt. The supervisor waits for Pi's
`agent_settled` event and verifies process exit before publishing completion.
Busy follow-ups use a durable FIFO queue. `agent_stop` with `interrupt` aborts
only the current turn, retaining the exact session and queued work; `graceful`
or `kill` durably cancels the worker and prevents subsequent delivery. A stale
or abandoned writer is blocked instead of replayed. Existing `run_wait`, ACK,
detached watcher and console observation work unchanged. Public chat and tool
activity omit Pi's private thinking blocks.

### Launch and observe

Use the MCP `worker_launch` tool for a worker outside a declared flow:

```json
{"title":"Review changes","prompt":"Review the current diff without editing files.","repo_dir":"/path/to/repo"}
```

One call registers the coordinator and initiating conversation, subscribes it
to all run events before dispatch, starts the selected/default Pi worker, and arms
detached supervision. Keep the returned `observer` and use `run_wait` with its
cursor. A report file is optional for ad hoc work. Declared flows have the
corresponding `flow_launch` tool, accepting `title`, `repo_dir`, and either
`flow_id` or `config`.

If a worker fails during startup, `worker_launch` retains the registered worker.
Use `details.agent_id` with `agent_get` to check its state and failure reason.
For OpenChamber and OpenCode, `details.diagnostic` and the `agent.failed` event
in `event_list` identify the failed operation (`prepare_launch`, `check_server`,
`create_session` or `send_prompt`). The diagnostic includes recovery advice and
can include an HTTP status or recognized network code. Response bodies, server
addresses and credentials stay out of these diagnostics. Check the current
state before retrying a timed-out launch. The backend may still finish starting
and a concurrent stop retains priority.

Use `worker_attach` with an actual `thread_id` to incorporate an existing Codex
session, including external-provider CLI sessions. Optional `run_id` groups
sessions and `server` selects the owning local or remote app-server endpoint;
`auth_token_file` references credentials without putting secrets in prompts.
Attachment registers/subscribes the requesting conversation and discovers current
control capabilities without starting a turn. Reattaching can reconnect the same
card to its endpoint without resetting its usage baseline or observer cursor.

For local CLI sessions, `worker_attach` looks up the UUID across registered
homes. Pass `codex_account` to select a specific home if the UUID exists in
more than one. An explicit local account cannot be combined with a server or
authentication override. Attaching a failed session leaves the original turn
and conversation intact.

`agent_send_message` steers a loaded active turn or starts another turn on the
same idle identity. `agent_stop` with `mode: "interrupt"` interrupts only the current
turn through its owning app-server or verified CLI writer, retaining queued follow-ups.
Persisted terminal local sessions can resume on that endpoint with their model,
provider and directory retained. Independently started local `codex exec` writers
also support a CLI bridge: messages are persisted and queued behind the current
turn, then resume the same UUID with the original profile, model, effort and
sandbox settings. A queued receipt is not delivery or a worker reply. Profile
and base configuration fingerprints prevent unnoticed configuration changes.
Pass `profile` only when the original matching profile cannot be discovered.

CLI interruption requires an exclusive writable rollout descriptor, standalone
`codex exec` executable, PID and matching process birth time, all rechecked
before SIGINT. Shared app-server/UI processes are never signalled.
`agent_stop` with `graceful` (the default) or `kill` requests definitive cancellation
and cancels pending messages; a later message cannot revoke that cancellation.
Recoverable interruption leaves the agent waiting for input and preserves its
UUID, configuration, artifacts and existing run observer. Continue that same
agent and resume `run_wait` with the last acknowledged cursor. A detached supervisor keeps queued work alive
across MCP reloads; a persisted dispatch fence prevents replay after uncertain
supervisor failure and exposes it for reconciliation. No second writer or
replacement session is created. Windows and remote control use the owning
app-server connection. Run shutdown does not stop attached user work; explicit
`agent_stop` does when cancellation is explicitly requested.

Managed `codex-cli` workers also accept busy follow-ups into a durable FIFO queue.
One detached supervisor dispatches them serially using the persisted session UUID,
profile, sandbox and worker credential. It rechecks the profile before every turn;
an interrupted idle worker remains resumable, while a durable cancellation fences
both queued and late-arriving messages. An interrupted turn is not successful
completion. The same run observation remains active across continuation and MCP
restart. A legacy supervisor already running during an update must finish before
using recoverable interruption; do not replace its session or edit runtime records.

Public rollout events (including completions between reads) and remote
app-server status support `run_wait`/`run_ack`; observation is restored after
restart. Native work retains native waits unless Machiya was selected.
Do not use desktop `wait_threads` as proof that an independent CLI writer has
finished.

Subagents includes the user conversation and orchestrators. Where local Codex
usage records exist, attached participants contribute reported token increments
since attachment; earlier history is excluded. Repeated identities for one
thread are counted once per run. Unavailable counters stay unknown, and an
interval spanning several models is labeled `Mixed models` rather than charged
to the last model. These are reported increments, not exact time-based billing
attribution for requests already in flight when attached.

The equivalent CLI supports `--prompt` for inline task text or `--prompt-file`
for an existing canonical prompt. Workflow callers can still require a report:

```bash
machiya worker launch \
  --backend codex-thread \
  --repo /path/to/repo \
  --model gpt-6-luna \
  --reasoning-effort max \
  --title "Implementation" \
  --phase implementation \
  --prompt-file /path/to/canonical-prompt.md \
  --output-artifact /tmp/implementation-report.md \
  --watch
```

`worker launch` defaults to `pi-rpc`. An explicit Codex backend without a model
selection retains its Codex Luna Max default; `--model` and `--reasoning-effort` can override those
settings. Flow roles declare `reasoning_effort`, and direct agent starts can pass
`metadata.reasoning_effort`. The Codex adapter sends it as `turn/start.effort`
and retains it for subsequent turns. Omitting the effort for other explicit
Codex models preserves their configured default.

For a clean worker execution that needs compact workflow state from earlier
phases, pass one JSON array with `--input-handoffs-json`:

```text
--input-handoffs-json '[{"label":"accepted_analysis","kind":"phase_report","payload":{"verdict":"passed","summary":"Use the accepted design."}}]'
```

The option may appear only once. It accepts at most 16 uniquely labelled
handoffs; labels and kinds use lowercase stable tokens, each payload is a JSON
object limited to 16 KiB, and the full collection is limited to 64 KiB. Payload
content is opaque caller-owned data: Machiya validates only the envelope,
cardinality, size, and lossless JSON rendering. Accepted handoffs are rendered
once in the worker's in-memory dispatch prompt; Machiya does not create a
prompt file or expose them as artifacts. Use `--input-artifact` for larger
persisted input.

`machiya worker launch` starts the worker and arms a detached
deterministic watcher by default. `--watch` remains accepted for compatibility;
use `--no-watch` only when an existing supervisor already owns status refresh. Use `machiya watch start` only for
already-existing agents, subscriptions, or goals:

```bash
machiya watch start --agent <agent-id> --timeout 30m --interval-ms 5000
```

For a controlled local smoke check of the worker-launch path, use:

```bash
machiya smoke worker-launch --repo /path/to/repo
```

The smoke uses the `manual` backend, starts no external agent process, verifies
detached watcher completion and `agent.completed` event recording, then purges
the smoke run by default.

## Development

```bash
pnpm --dir mcp/agent-control install
pnpm --dir mcp/agent-control typecheck
pnpm --dir mcp/agent-control test
pnpm --dir mcp/agent-control lint
pnpm --dir web install
pnpm --dir web typecheck
pnpm --dir web build:runtime
```

`machiya web build` is the packaged equivalent of `pnpm --dir
web build:runtime`. Both run a static Next.js export and
copy only the minimal runtime files into `web-runtime`,
which is the directory that should be tracked and packaged. Do not commit
`web/.next` or `web/out`; both are
intermediate build directories.

For local UI development, run the console source explicitly in dev mode:

```bash
machiya web start --mode dev --port 3766 --api-port 3767
```

Run the MCP server locally:

```bash
mcp/agent-control/run-machiya-mcp.sh
```

Use the CLI after building:

```bash
pnpm --dir mcp/agent-control build
mcp/agent-control/bin/machiya --admin-key "$AGENT_CONTROL_ADMIN_KEY" run create --title "pull refresh"
```

## License

Machiya is available under the [MIT License](LICENSE).

## Conversational run observation

When execution and the original conversation are in different Codex threads,
launch also registers and returns `coordinator_observer` for the executing
thread. `observer` remains the original user's observation. The executor uses
`coordinator_observer.wait_contract` when present; the original conversation
uses `observer.wait_contract`. Each keeps its own processed cursor. Do not use
a passive requester's event stream for the coordinator's native actions, or
replace one thread's cursor with the other's. Same-thread launches reuse one
observation and return `coordinator_observer: null`. Lower-level/manual starts
can attach the additional coordinator explicitly with `run_observe` under its
existing authorization; one-shot launches do not need that extra call.


MCP and CLI flow/worker launches attach the initiating Codex conversation to
the run before dispatch and subscribe it to all supported events by default.
Lower-level `flow_start` and `agent_start` share this behavior. The original
requester persists across nested runs; pass `requester_thread_id` (MCP) or
`--requester-thread-id` (CLI) when a separate executor cannot inherit it.
Explicit filters and delivery choices survive repeated launches.

While any supervised work remains, keep the Codex turn open. Respond to new
user messages in commentary, even on another topic, then resume `run_wait` with
the last processed cursor. Preserve all active runs and their separate cursors.
Use `timeout_ms: 3600000` (one hour) as the normal conversational timeout on
initial entry and every reentry. Do not use a shorter timeout unless the user
explicitly requests it or grants discretion to choose; do not lengthen it without
a user instruction or a concrete reason within that discretion. Preserve the
accepted timeout policy after messages, handled events, errors and timeouts.
The one-hour minimum is a configured timeout, not a minimum elapsed wait:
matching actionable events, failures, blockers and completion return early.
Inspect the outcome, take the authorized next action, and ask the user when needed.

Outer async tool yields and UI responsiveness do not lower the inner timeout.
If `functions.exec` yields a running cell, resume it with `functions.wait`;
do not start another `run_wait` while that call is pending. After an actual
interruption, reattach to the same run/observer and durable processed cursor.
An event or error is not an implicit ACK: acknowledge only a fully handled
delivery. Report a host deadline below one hour rather than silently adopting
short waits without user authorization. An optional localized status sentence can say: "The <flow> flow is still
running; I am continuing to wait." Notifications cannot reliably reactivate an
ended turn, even if delivery succeeds. Finish only when all supervised work is
resolved or the user explicitly pauses or cancels supervision.

Launch returns `observer.wait_contract`; each open `run_wait` response refreshes
that contract with the next cursor and executable wait arguments. Launch itself
returns immediately so the conversation can speak before waiting. `machiya run observe` attaches to an existing run; `machiya run
wait` consumes its subscribed events with a durable cursor, indefinitely or
with `--timeout 1h`. The conversational observer stays available when the run
stops and does not acquire worker or native bridge ownership. See
[flow patterns](docs/flow-patterns.md#initiating-thread-observation) for filters,
notification delivery, and same-thread coordinator behavior.

Agent cards show state, current or last phase, and the latest public text or
tool use. The agents view highlights the selected agent's relationships (or the
active phase worker), keeps other main connections visible, and routes arrows
around cards. Use **Relations > Show all relationships** for the full graph.

## Project Flows and Model Preferences

Pass the task project explicitly as `repo_dir` (CLI `--repo-dir`). The runtime
resolves the Git root from a subdirectory, adds `.agents/flows/<name>/flow.yaml`
to the existing catalogs, and lets a local flow ID replace its installed version.
It then applies `.agents/models.toml` and pins the effective flow for the run.
Relative prompt files resolve from their selected package. No MCP restart is needed.

```toml
[flows.development-flow-v1.planner]
model = "gpt-6.1-sol"
reasoning_effort = "xhigh"
```

Only model and reasoning effort are overridable here. Model fields do not expand
environment variables; backend/authentication settings remain separate. Use
`flow-configurator` for deterministic inspection and editing of project model
preferences in `.agents/models.toml`.

### Permission decisions and shared canvas positions

Managed Codex workers launched with `approval_policy: "on-request"` expose actual native requests through `permission_list` (by `run_id`) and `permission_decide` (`agent_id`, `request_id`, `decision`). Review the complete scope and supported choices first. Decide only within the user's explicit authorization, including a delegation to approve safe, necessary requests. These tools do not change blanket access. `submitting` records the response, `sent` hands it to Codex, and `resolved` confirms native acknowledgement. The same decision can be read again safely; a conflicting or stale decision cannot replace it. Pending requests wake the original conversation through `run_wait`, including when a flow owns the worker. Acknowledge handled events and resume the long wait while work remains.

`canvas_positions_get` returns a run's persisted overrides and revision. `canvas_positions_set` atomically patches `positions: [{agent_id, x, y}]` with `expected_revision`. Coordinates are relative to that run, independent of camera zoom or other displayed runs. Omitted agents keep their positions; derived team/frame nodes cannot be moved through this API. A stale revision requires reading and assessing the new layout before retrying. Dragging and Organize use the same storage; single-run browser layouts are migrated on first use. Access policy stays in the conversation inspector, while pending requests fit directly inside the agent card.

Both APIs authorize the original requester pinned by an administrator-authorized launch or reattachment, using host-supplied MCP identity. Worker tokens and self-registered observers do not confer operator rights. Older runs can be reattached through an authorized `run_observe` to establish the binding. The CLI requires an explicit administrator credential (`AGENT_CONTROL_ADMIN_KEY`); it never silently loads the stored key for these operations. Keep that credential out of prompts and artifacts.

```sh
machiya permission list --run RUN_ID
machiya permission decide --agent AGENT_ID --request REQUEST_ID --decision approve
machiya canvas positions get --run RUN_ID
machiya canvas positions set --run RUN_ID --revision 0 --file positions.json
```

### Personal inbox in the office

**Inbox** opens on the game screen when something needs attention, across all projects, companies and departments. Collapse the panel to keep the count. Read, play or enlarge attachments, select an answer, type a comment or acknowledge a notice without leaving the scene. When a reply is saved, the item leaves the queue and the next request appears. The originating chat keeps its history. Confirmed OpenChamber and OpenCode forms with no verified text show a read-only notice. Their permission prompts stay separate.

- `inbox_send` accepts a stable `request_key`, `title`, `text`, optional `options` and optional `review_files`. Use `wait: true` to wait for an answer. An indexed local Codex thread can send without creating a run. File access is rooted in the indexed working directory. Authenticated workers retain their existing project and run boundaries.
- Set `notice: true` and omit options to deliver material without a reply field. Put the exact text or URL in `text`, or supply just `review_files`. Deliveries support up to three project files totaling 32 MiB. Supported media use the existing preview, other files are download-only. Copy and Download leave the card pending. Accept acknowledges only that delivery with `option_id: "seen"`. Existing notices use the same controls. Select text directly in a question, saved answer or delivery, or focus the content and use Select All and Copy.
- `inbox_list` shows pending requests and their short references to a personal local Codex operator thread. It returns file metadata only. Spawned threads and managed workers cannot read the global queue or answer on the user's behalf.
- `inbox_view` inspects the open card in the focused or only visible console. Pass `console: "desktop"` for the desktop app. Reuse its console, `view_id` and `question_id` with `inbox_play` to play a review's audio, with `inbox_select` and the exact `item_id` and `option_id` to mark a choice, or with `inbox_dictate` and the exact managed `item_id` to start local microphone dictation into that draft. Start dictation only on explicit request. The console records one draft at a time and returns neither audio nor draft text. The user can edit the transcript before sending it. Playback requires observable progress. A selection leaves the request pending. The view ID expires on changing the card, file or document, or closing the panel. These actions also cancel dictation.
- `inbox_reply` relays a user's explicit choice from another personal thread, including a voice conversation. Match the sender and subject or short reference first, then pass the exact full `question_id`. Supply `option_id`, `text` or both for a single question. Machiya preserves the exact text, including annotations on choices. Dictating or writing a draft does not authorize sending it. Use the `answers` map for multiple questions or multiple selections. Identical replies are safe to retry. A conflicting reply cannot change the first one.

- Public native Codex questions support local drafts. Eligible Desktop questions also offer [Send as message](#chat-and-dictation) in the console. An uncertain message receipt blocks automatic resubmission, including after a restart. The operator can inspect the original conversation before deciding how to proceed.
- For structured native delivery, `inbox_native_record` stores the user's explicit option or text in the local database and retires only that alert. `inbox_native_deliveries` recovers pending answers and exact targets, or retrieves a saved receipt by `native_id`. Delivery still requires the original Codex form. `inbox_native_confirm` checks the original turn's structured reply or blocking tool output. An ordinary message never counts as native confirmation. A confirmed receipt does not prove that the model used the answer.

The [Office skill](skills/agent-office/SKILL.md) includes sample requests and a local MCP helper for existing threads with an older tool list. For Machiya requests, an answer is available to the original `question_wait` or `question_get`. It never starts another turn.

### Questions from agents

Every worker launch includes the user-question tool contract. An authenticated
worker can call `question_ask` with its `agent_id`, a stable `request_key`, a
`title`, and 1–3 `questions` (`id`, `prompt`, optional `options`). Requests are
persistent and appear together in Full Console, independently of the selected
room or chat. Pending questions also mark agent avatars, the Subagents list,
and rooms. Users can choose an option, multiple options when requested, or
write a free-text answer, including a different answer from every listed option.
You can dictate a draft locally and edit it before sending.
Clearing a choice preserves your written answer. The inbox can be
collapsed without dismissing requests, and changing the card cancels dictation.

For media feedback, the authenticated worker adds optional `review_files` to
the same `question_ask` request. For example, a worker can send

```json
{
  "agent_id": "<registered agent id>",
  "request_key": "trailer-cut-02",
  "title": "Trailer · Cut 02",
  "review_files": ["exports/poster.png", "exports/cut.mp4", "exports/theme.wav"],
  "questions": [{
    "id": "decision",
    "prompt": "Can I use this cut?",
    "options": [{"id": "accept", "label": "Use this cut"}, {"id": "revise", "label": "Request changes"}]
  }]
}
```

Use the office inbox, the robot's conversation or Full Console to inspect
the previews and submit a choice, a comment, or both. Past questions and
reviews remain available in the agent conversation. The local web and desktop
consoles load media from a console-origin-only endpoint. The embedded MCP
panel directs reviewers to the local console for playback.

Attach up to three regular files totaling at most 32 MiB, relative to the
registered agent's project or its run directory. Hidden paths, links, URLs
and directory traversal are rejected. Supported containers include PNG, JPEG,
GIF, WebP, MP4, MOV, WebM, M4A, MP3, WAV, Ogg and Opus. Playback depends on
the webview's codecs. Copies stay in the local database with the question.
Retrying a request with the same key and paths keeps the original bytes.
Use a fresh key for a new revision. Imported transcripts do not grant file
access. Questions raised by a harness outside Machiya remain native to
that harness. An indicator alone does not grant permission to answer them.

Flow diagrams show declared user decisions as question diamonds with labeled
outgoing choices, separate from work phases. Pending questions raised during
execution attach to their recorded originating phase and attempt; reused agents
do not move earlier questions. Requests without an unambiguous origin remain in
the inbox. Answer options alone never invent flow transitions.

Automatic routing also uses diamonds when a phase has at least two distinct
destinations. Attention notifications to the orchestrator stay on the phase as
lateral exits and do not create a diamond by themselves. These routing nodes
only visualize existing transitions, preserving conditions and the route taken
by the latest attempt; they do not add execution phases or user questions.

A preference declaration can include `step_id` for an answer collected inside a
worker phase. Only its configured conversation owner can record it while that
phase is active. The runtime binds it to the exact step instance and acceptance
revision; it cannot authorize another attempt. Recording it does not finish or
restart the worker: the requester resumes that same worker to report after the
answer is recorded. UAT uses this contract to prepare and collect user feedback
in one phase, with transition conditions requiring the recorded answer.

`question_ask` defaults to a one-hour wait returning the user's saved answers.
Use `wait=false` for independent work and then `question_wait`; recover an
interrupted call with `question_get` or `question_list`. The original requester
or an explicit operator can relay an actual user answer with `question_answer`.
Answers never start a replacement worker turn, approve native permissions, or
replace flow approval gates. CLI equivalents are under `machiya question`.

Timeline places each agent on the same clock, with separate working intervals
and blank waiting/resumption gaps. Local Codex history uses native turn times
across rollouts; other backends show labeled controller observations. Missing
history is marked explicitly. Zoom reveals short pauses without widening bars
or inventing activity from elapsed lifetime.
