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
The previous physical authority and credentials stay in place.

After the workspace opens, the installation helper migrates the existing Codex
plugin and its approval policy, establishes the stable CLI and skill links,
and switches the launch agent once its current MCP sessions have closed.
OpenCode's configuration and skill links are updated when OpenCode and
OpenChamber are closed. The helper retries deferred work every minute while
the desktop is running, and retries on subsequent launches. Its private
status file is `~/.machiya/identity-upgrade.json`. A failed or postponed
integration can continue to use its previously installed identity. The
legacy service does not expose an atomic drain operation, so a client that
connects during the final service switch may have to reconnect.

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

Windows retains the existing installer identity and DPAPI bindings until a
platform-specific upgrade has been verified.

## Compatibility and rollback

The legacy physical authority, credential namespace, Telegram Keychain service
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
Keep the canonical state alias and both profiles until rollback has been
verified. The controller's authoritative state continues to use its original
physical directory throughout.
