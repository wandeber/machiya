# Machiya identity migration

New installations use `machiya@machiya`, `machiya`, `MACHIYA_*`,
`~/.machiya`, and the `dev.machiya.mcp` launch agent on macOS. The macOS
desktop uses `com.wandeber.machiya` starting with version 0.1.13. Existing
default installations advance the migration automatically on first launch.

## Automatic upgrade

Quit the old desktop app, install the signed Machiya update, and launch it.
The native startup check prepares and verifies the old WebKit profile before
creating a window. It then creates the canonical state alias and a private,
consistent SQLite backup at `~/.machiya/identity-migration/state.sqlite`.
The backup includes committed WAL writes and is retained for recovery.
The previous physical authority and credentials stay in place until the
physical relocation can run with all state writers stopped. The backup
directory must be private. An invalid or truncated recovery file stops the
upgrade and remains available for inspection.

The old WebKit profile is retained. A previous package test may have created a
second profile with only temporary localhost ports. For a default workspace on
port 3776, the helper can archive that profile as
`~/Library/WebKit/com.wandeber.machiya.before-migration-<id>` before publishing
the verified copy. This exception requires recognized WebKit metadata, local
storage and paired localhost origins on ports 49152–65535. A different profile
using the workspace port, a custom port setting or an unknown format requires
review. The migration never merges independent profiles.

After the workspace opens, the installation helper migrates the existing Codex
plugin and its approval policy, updates an older canonical plugin when idle,
relocates saved capability selections, establishes the stable CLI and skill links,
and switches the launch agent once its current MCP sessions have closed.
OpenCode's configuration and skill links are updated when OpenCode and
OpenChamber are closed. The helper retries deferred work every minute while
the desktop is running, and retries on subsequent launches. Its private
status file is `~/.machiya/identity-upgrade.json`. A failed or postponed
integration can continue to use its previously installed identity. The
legacy service does not expose an atomic drain operation, so a client that
connects during the final service switch may have to reconnect.

Codex can hide the old listing when an existing checkout already publishes
Machiya. Recovery requires the configured plugin and a single matching cached
version. A private source record beside the frozen marketplace preserves the
original location and Git ref for retries after a network failure. Custom
OpenCode launchers stay untouched.

Stop AirPods Mute before migration so the helper can restore the previous
hardware mute setting. After migration, select the intended input, start
AirPods Mute and allow microphone access for the new app identity. Verify
the gesture and reconnection on that same device. The installed app remembers
the selection. Automatic resumption requires a separate opt-in.

The macOS bundle identifier changes its designated signing requirement.
Use a build signed by the previous Developer ID team, keep the prior signed
bundle, and respond to any legitimate OS permission prompts for the new
identity. Check Telegram Keychain access and enabled Calendar, Mail,
microphone and notification integrations after the upgrade. The public
ad hoc DMG cannot preserve the signature of a certificate-signed app;
use a same-team signed build in that case.

## Before publishing or performing a manual upgrade

- Publish and verify the complete plugin package and desktop build, including
  their generated JavaScript and web runtime. Keep the previously installed
  plugin cache and signed app bundle available for rollback.
- Inventory active Codex, OpenCode, and desktop connections and their local
  controller processes. Finish or safely pause affected work before restarting
  the MCP listener or quitting an app. Coordinate access to the controller's
  SQLite database with every process that uses it.
- For a manual upgrade outside the desktop, make a private, restorable SQLite backup using SQLite's backup API. Preserve
  the state directory, credential directories, controller configuration and
  launch plists with their permissions. A copy of the main SQLite file alone
  is insufficient while WAL writes are active.
- Check external automation and installed skills for old plugin IDs and
  absolute launcher paths. Update consumers to the stable entrypoints where
  possible, and verify any pinned workers still resolve their exact old
  resources.

## Manual recovery and plugin-only installations

Run the following from the released Machiya package or its matching source
checkout with the compiled MCP distribution available.

1. Run `node scripts/migrate-codex-identity.mjs plan`. For an existing Codex
   installation, run `node scripts/migrate-codex-identity.mjs prepare` before
   upgrading the old marketplace. This freezes the old marketplace from its
   installed cache, registers the new published marketplace, transfers the
   existing per-tool approval policy and enables the canonical plugin. It
   retains the old registration and package for pinned workers. The script
   records private configuration backups. Do this between conversations so
   there is no race with a concurrent update to Codex configuration.
2. Run `node mcp/agent-control/service.mjs alias-home`. On an existing default
   installation, this creates `~/.machiya` as an alias of the original physical
   `~/.agent-control`. Custom state directories should keep their explicit
   configuration. Two independent default installations require an explicit
   choice of authority. Never merge them automatically.
3. Run `node mcp/agent-control/service.mjs install`. It automatically migrates
   a legacy launch agent only when no existing MCP sessions are reported.
   It retains the
   original plist, stops the legacy listener, starts `dev.machiya.mcp` on the
   same loopback endpoint with the existing credential, and verifies its
   health and process ownership. If a coordinated maintenance window explicitly
   permits disconnecting MCP clients, `service.mjs migrate` also allows the
   switch with open sessions. The switch attempts to restore the previous
   service if the replacement fails. Existing HTTP MCP clients may need to
   reconnect.
4. Run `scripts/install-machiya-link.sh` from the installed canonical plugin
   package and verify `machiya --help`, `agentctl --help`, and
   `node mcp/agent-control/service.mjs status`. The script establishes the CLI,
   MCP launcher and skill links. It starts or refreshes the service when safe.
5. Run `node scripts/migrate-opencode-identity.mjs plan`. With the stable
   launcher installed, run `node scripts/migrate-opencode-identity.mjs activate`
   while OpenCode is idle. This changes its known control MCP command and skill
   links, retaining the server key `agent_control` and all unrelated settings.
   Save the returned rollback record. Reload the affected OpenCode processes
   when their work permits it.
6. Open a fresh Codex and OpenCode session, verify tool discovery and an
   authenticated read-only MCP request, and verify that an existing pinned
   worker can be resumed against its original controller and resources.

Windows retains its installer identifier, WebView2 profile and DPAPI bindings.
For default installations the bundled service prepares a directory junction
and SQLite backup before opening the old database. Custom homes and database
overrides keep their existing paths. Codex marketplace, launchd and OpenCode
automation in the desktop installer is specific to macOS.

## Physical state relocation on macOS

Starting with Desktop 0.1.14 and MCP 0.3.2, the state directory can become a
physical `~/.machiya` directory. The old pathname remains a verified symlink
for immutable execution snapshots and stored worker paths. A private marker
inside the controller home preserves the original credential namespace and
custom database scope hashes. Fresh installations need no marker. Custom
homes and database overrides retain their explicit location.

The desktop startup helper attempts relocation when the installed canonical
launchers support the new layout, no related launch agent is registered, and
no state writer or OpenCode process is active. Otherwise the verified forward
alias remains usable until a coordinated maintenance window. The move never
runs with a live SQLite writer and preserves a new, independently verified
SQLite backup alongside the previous migration backup.

For an existing installation, close Machiya and OpenChamber/OpenCode, finish
or pause managed workers safely, and stop the Machiya launch agent. Use the
newly installed canonical plugin package's private maintenance script:

```bash
node "$plugin_root/mcp/agent-control/runtime/physical-home-migration.mjs" plan
node "$plugin_root/mcp/agent-control/runtime/physical-home-migration.mjs" migrate
```

The migration verifies the source inode, alias, backup and quiescence. It
recovers an interrupted filesystem transition using its private journal.
Afterward, run the new package's `service.mjs install`, reopen the canonical
app and OpenCode, verify the state and a read-only MCP request, and authorize
Telegram's new Keychain service if requested. The native authorization copies
and verifies the legacy registration without removing it; the current storage
scope and Telegram session data remain intact. AirPods Mute stays off at launch
unless you chose **Start AirPods Mute and Resume on Launch** for this identity
and microphone permission is still granted.

To restore the previous physical layout, stop all state clients again and use
`physical-home-migration.mjs rollback` from the new runtime before starting
older binaries. Preserve the old directory alias and immutable plugin cache
for historical execution identities.

### macOS volume identity and recovery

Machiya checks the original directory inode and the macOS volume UUID.
The device number can change after a restart. Older records without a UUID
still require their original device number on ordinary reads. A mismatch
never creates a new database or silently changes the credential namespace.

Check `MACHIYA_HOME`, `MACHIYA_DB`, their legacy equivalents and the
`~/.agent-control` link first. If the original volume is unavailable or
the directory was replaced, restore the original installation as a unit.
Never delete or copy a marker to make an unrelated directory open.

To upgrade an old device-only record, stop state clients as for physical
relocation. Make a private SQLite backup and save the original marker.
Verify the volume UUID against a trusted inventory or backup and check
the original database and migration backup. Do not rely on the current
mount alone to identify the original volume. Then run the installed helper
with that verified UUID.

```bash
node "$plugin_root/mcp/agent-control/runtime/physical-home-migration.mjs" bind-volume "$verified_volume_uuid"
```

The helper checks the directory, alias and owner. If the device number
changed, it also requires the recorded SQLite inode and checks the schema
and integrity of both the original database and its private backup.
It updates only the private marker, atomically. It refuses to replace a
different recorded UUID or to intervene during a pending migration.
Restart the service and verify an existing agent with `machiya agent get`.

An interrupted legacy migration that recorded only a device number cannot
establish volume continuity after renumbering. Keep the journal and backups
intact and restore the complete verified pre-migration installation before
retrying the move. Do not edit the journal to match the current mount.

## Desktop release checks

The desktop service queries GitHub Releases for `wandeber/machiya` on launch
when due and checks the weekly deadline hourly while running. Only published
stable tags matching `version-X.Y.Z` qualify. The request has a ten-second
timeout and uses no account token. The local `desktop-updates.json` cache
stores the last attempt and the last confirmed version. An offline check
leaves any previous update visible. Choose **Go → Check for Updates…** or
the tray menu to retry immediately. Set `MACHIYA_DISABLE_UPDATE_CHECK=1`
to disable automatic checks. The adjacent menu item opens the fixed
[GitHub release page](https://github.com/wandeber/machiya/releases/latest).
The app never installs a download or restarts during a check.

## Compatibility and rollback

The legacy home alias, credential namespace, prior Telegram Keychain entries
and Windows DPAPI name, persisted MCP protocol and tool identifiers, office IPC
identities and pinned plugin caches remain valid. They are part of existing
data and interoperability contracts. Retain the old project-path symlink when
saved work still refers to it. Keep deployed relay names, bindings and URLs
until a separate remote migration can preserve storage and client pairing.

For rollback, quiesce the affected clients again. Use
`node scripts/migrate-opencode-identity.mjs rollback <record>` to restore its
previous command and skills and `node scripts/migrate-codex-identity.mjs rollback`
to re-enable the old plugin with its original policy. Use
`node mcp/agent-control/service.mjs rollback` to restore the previous launch
agent and verify the listener. Restore the earlier CLI links if required by the
old package, and replace the canonical desktop app with the preserved signed
legacy bundle. The old WebKit profile is retained for that bundle. Changes made
in the new profile after activation may need to be carried back before rollback.
Keep both profiles and the historical state alias until rollback has been
verified. The physical relocation preserves the database inode, credential
namespace and original paths through the reverse alias.
