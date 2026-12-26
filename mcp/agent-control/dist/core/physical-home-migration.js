import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, constants, fchmodSync, fsyncSync, lstatSync, openSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { createRequire } from "node:module";
import { join } from "node:path";
import { CREDENTIAL_IDENTITY_FILE, PHYSICAL_MIGRATION_JOURNAL, installationHomes, physicalHomeIdentity, matchesPhysicalHome, readCredentialIdentity, readPrivateIdentityRecord, sameInstallationAlias, validateCredentialIdentity } from "./machiya-identity.js";
function entry(path) { return lstatSync(path, { throwIfNoEntry: false }); }
function sameAuthority(left, right) {
    return left.volumeUUID === right.volumeUUID && matchesPhysicalHome(left, right);
}
function sameMarker(left, right) {
    return left.previousHome === right.previousHome && left.originalCanonicalAlias === right.originalCanonicalAlias && left.physicalBackup === right.physicalBackup && left.physicalBackupVersion === right.physicalBackupVersion && sameAuthority(left.authority, right.authority);
}
function requirePrivateHome(path) {
    const stat = lstatSync(path);
    if (!stat.isDirectory() || (stat.mode & 0o777) !== 0o700 || (process.getuid && stat.uid !== process.getuid())) {
        throw new Error("Physical Machiya state migration requires the existing private, user-owned directory.");
    }
}
function readJournal(userHome) {
    const value = readPrivateIdentityRecord(join(userHome, PHYSICAL_MIGRATION_JOURNAL));
    if (value === undefined)
        return undefined;
    const journal = value;
    if (!journal || journal.version !== 1 || (journal.direction !== "migrate" && journal.direction !== "rollback")) {
        throw new Error("Invalid Machiya physical migration journal.");
    }
    return { version: 1, direction: journal.direction, identity: validateCredentialIdentity(journal.identity, userHome) };
}
function inspect(userHome) {
    const { canonical, legacy } = installationHomes(userHome);
    const journal = readJournal(userHome);
    const paths = [canonical, legacy];
    const directories = paths.filter(path => entry(path)?.isDirectory());
    if (!directories.length && !journal && paths.every(path => !entry(path)))
        return { status: "fresh", canonical, legacy };
    if (directories.length !== 1)
        throw new Error("Machiya physical migration requires one unambiguous authority directory.");
    const authority = directories[0];
    const alias = authority === canonical ? legacy : canonical;
    if (entry(alias) && !sameInstallationAlias(alias, authority))
        throw new Error("Machiya and legacy state directories differ; no files were moved.");
    const marker = readCredentialIdentity(authority, userHome);
    if (journal) {
        requirePrivateHome(authority);
        if (!matchesPhysicalHome(journal.identity.authority, physicalHomeIdentity(authority)) || (marker && !sameMarker(marker, journal.identity)) || (authority === canonical && !marker)) {
            throw new Error("Interrupted Machiya migration no longer matches its recorded authority.");
        }
        return { status: "interrupted", canonical, legacy, authority, alias: entry(alias) ? alias : undefined, marker, journal };
    }
    if (authority === legacy) {
        requirePrivateHome(authority);
        if (marker)
            throw new Error("Legacy state has an unexpected migration marker; recover it before moving any files.");
        return { status: "legacy", canonical, legacy, authority, alias: entry(alias) ? alias : undefined };
    }
    if (marker)
        return { status: entry(alias) ? "migrated" : "interrupted", canonical, legacy, authority, alias: entry(alias) ? alias : undefined, marker };
    if (entry(alias))
        throw new Error("The legacy reverse alias has no verified Machiya credential identity.");
    return { status: "fresh", canonical, legacy, authority };
}
/** Read-only description for an operator or installer before a move. */
export function planPhysicalHomeMigration(userHome = homedir()) {
    const layout = inspect(userHome);
    return {
        status: layout.status, canonical: layout.canonical, legacy: layout.legacy, authority: layout.authority,
        alias: layout.alias, pending: layout.journal?.direction,
        backupAuthority: layout.journal?.identity.authority,
        previousCredentialHome: layout.marker?.previousHome ?? layout.journal?.identity.previousHome,
        backupFile: layout.marker?.physicalBackup ?? layout.journal?.identity.physicalBackup,
        backupVersion: layout.marker?.physicalBackupVersion ?? layout.journal?.identity.physicalBackupVersion
    };
}
/** A successful check must establish that *nothing* has the authority open.
 * lsof reports open inodes even if they were accessed through an alias. Exit 1
 * with no diagnostics is the only supported way it reports an empty result. */
export function assertPhysicalHomeQuiescent(authority) {
    if (process.platform !== "darwin" && process.platform !== "linux") {
        throw new Error("Physical Machiya migration is unsupported on this platform: no verified file activity check.");
    }
    const command = process.platform === "darwin" ? "/usr/sbin/lsof" : "lsof";
    const result = spawnSync(command, ["-nP", "+D", authority], { encoding: "utf8", timeout: 45_000, maxBuffer: 8 * 1024 * 1024 });
    if (result.error || result.signal || result.stderr?.trim() || (result.status !== 0 && result.status !== 1)) {
        throw new Error("Could not verify that all files in the Machiya authority are closed; no migration was attempted.");
    }
    if (result.status !== 1 || result.stdout?.trim()) {
        throw new Error("Machiya state is still in use. Stop all desktop, MCP and worker processes using it before physical migration.");
    }
}
function writeRecord(path, value, replace = false) {
    const temporary = `${path}.tmp-${randomUUID()}`;
    try {
        const fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
        try {
            fchmodSync(fd, 0o600);
            writeFileSync(fd, JSON.stringify(value) + "\n");
            fsyncSync(fd);
        }
        finally {
            closeSync(fd);
        }
        if (Boolean(entry(path)) !== replace)
            throw new Error("A Machiya identity record changed during migration.");
        // Publish only the fully written record under the serialized migration lock.
        renameSync(temporary, path);
    }
    finally {
        if (entry(temporary))
            unlinkSync(temporary);
    }
}
function syncDirectory(path) {
    const fd = openSync(path, constants.O_RDONLY);
    try {
        fsyncSync(fd);
    }
    catch (error) {
        if (!["EINVAL", "ENOTSUP"].includes(error.code ?? ""))
            throw error;
    }
    finally {
        closeSync(fd);
    }
}
/** Explicit maintenance only, under the same lock as relocation. A v1 marker
 * cannot prove a volume change by itself. Require the operator's independently
 * verified volume and the original SQLite inode and private backup as well. */
export function bindPhysicalHomeVolume(userHome, trustedUUID, nativeBinding) {
    const { canonical, legacy } = installationHomes(userHome);
    const path = join(canonical, CREDENTIAL_IDENTITY_FILE);
    const verify = () => {
        if (process.platform !== "darwin" || readJournal(userHome) || !sameInstallationAlias(legacy, canonical)) {
            throw new Error("Binding requires a completed macOS migration and its original legacy alias.");
        }
        requirePrivateHome(canonical);
        const marker = validateCredentialIdentity(readPrivateIdentityRecord(path), userHome);
        const current = physicalHomeIdentity(canonical);
        if (!current.volumeUUID || current.volumeUUID !== trustedUUID || marker.authority.inode !== current.inode ||
            (marker.authority.volumeUUID && marker.authority.volumeUUID !== current.volumeUUID)) {
            throw new Error("The confirmed volume or directory does not match the Machiya installation.");
        }
        if (!marker.authority.volumeUUID && marker.authority.device !== current.device) {
            const backupDir = join(canonical, "identity-migration");
            requirePrivateHome(backupDir);
            const backup = marker.physicalBackup && lstatSync(join(backupDir, marker.physicalBackup), { bigint: true });
            const db = lstatSync(join(canonical, "state.sqlite"), { bigint: true });
            if (!backup || !backup.isFile() || backup.nlink !== 1n || backup.size === 0n || (backup.mode & 511n) !== 384n ||
                backup.uid !== BigInt(process.getuid()) || backup.dev !== db.dev || !db.isFile() || db.nlink !== 1n ||
                db.uid !== backup.uid || String(db.dev) !== current.device ||
                !marker.physicalBackupVersion?.startsWith(`${marker.authority.device}:${db.ino}:`)) {
                throw new Error("Cannot verify the original Machiya database and migration backup. Restore the original installation.");
            }
        }
        return { marker, current };
    };
    const before = verify();
    if (!before.marker.authority.volumeUUID && before.marker.authority.device !== before.current.device) {
        // Load the addon only for explicit repair. Ordinary migration planning
        // must also work before the runtime dependencies have been installed.
        const Database = createRequire(import.meta.url)("better-sqlite3");
        const saved = join(canonical, "identity-migration", before.marker.physicalBackup);
        for (const file of [saved, join(canonical, "state.sqlite")]) {
            const db = new Database(file, { readonly: true, fileMustExist: true, ...(nativeBinding ? { nativeBinding } : {}) });
            try {
                db.prepare("SELECT agent_id FROM agents LIMIT 1").get();
                if (db.pragma("quick_check", { simple: true }) !== "ok")
                    throw new Error("Machiya SQLite integrity check failed.");
            }
            finally {
                db.close();
            }
        }
    }
    assertPhysicalHomeQuiescent(canonical);
    const { marker, current } = verify();
    if (!sameMarker(before.marker, marker) || !sameAuthority(before.current, current))
        throw new Error("Machiya state changed during verification.");
    if (!marker.authority.volumeUUID || marker.authority.device !== current.device) {
        writeRecord(path, { ...marker, authority: current }, true);
        syncDirectory(canonical);
    }
    return planPhysicalHomeMigration(userHome);
}
function removeTrustedAlias(alias, authority) {
    if (!entry(alias))
        return;
    if (!sameInstallationAlias(alias, authority))
        throw new Error("Machiya state alias changed during physical migration.");
    unlinkSync(alias);
}
function createTrustedAlias(alias, authority) {
    if (!entry(alias))
        symlinkSync(authority, alias, process.platform === "win32" ? "junction" : "dir");
    if (!sameInstallationAlias(alias, authority))
        throw new Error("Could not verify the physical Machiya migration alias.");
}
/** The runtime wrapper serializes calls and prepares SQLite backup first.
 * A private journal outside the moved directory blocks all updated runtimes
 * across the transition, and identifies the same directory inode on retry. */
export function relocatePhysicalHome(userHome, direction, assertQuiescent = assertPhysicalHomeQuiescent, backup) {
    if (process.platform !== "darwin" && process.platform !== "linux")
        throw new Error("Physical Machiya identity migration is unsupported on this platform.");
    const layout = inspect(userHome);
    if (layout.status === "fresh")
        return planPhysicalHomeMigration(userHome);
    if (direction === "migrate" && layout.status === "migrated")
        return planPhysicalHomeMigration(userHome);
    if (direction === "rollback" && layout.status === "legacy")
        return planPhysicalHomeMigration(userHome);
    const authority = layout.authority;
    requirePrivateHome(authority);
    assertQuiescent(authority);
    const identity = layout.journal?.identity ?? layout.marker ?? {
        version: 1, previousHome: layout.legacy, originalCanonicalAlias: Boolean(layout.alias),
        ...(backup ? { physicalBackup: backup.file, physicalBackupVersion: backup.version } : {}), authority: physicalHomeIdentity(authority)
    };
    validateCredentialIdentity(identity, userHome);
    const journalPath = join(userHome, PHYSICAL_MIGRATION_JOURNAL);
    const newJournal = !layout.journal;
    if (newJournal || layout.journal.direction !== direction) {
        writeRecord(journalPath, { version: 1, direction, identity }, !newJournal);
        syncDirectory(userHome);
    }
    try {
        assertQuiescent(authority);
    }
    catch (error) {
        if (newJournal) {
            unlinkSync(journalPath);
            syncDirectory(userHome);
        }
        throw error;
    }
    // Once a marker or alias is touched, keep the journal on any error. The
    // operator may safely retry either direction using the verified inode.
    if (direction === "migrate") {
        const markerPath = join(authority, CREDENTIAL_IDENTITY_FILE);
        if (!layout.marker) {
            writeRecord(markerPath, identity);
            syncDirectory(authority);
        }
        if (authority === layout.legacy) {
            removeTrustedAlias(layout.canonical, authority);
            renameSync(authority, layout.canonical);
            syncDirectory(userHome);
        }
        createTrustedAlias(layout.legacy, layout.canonical);
        const verified = readCredentialIdentity(layout.canonical, userHome);
        if (!verified || !sameMarker(verified, identity))
            throw new Error("Could not verify the migrated Machiya credential identity.");
    }
    else {
        if (authority === layout.canonical) {
            removeTrustedAlias(layout.legacy, authority);
            renameSync(authority, layout.legacy);
            syncDirectory(userHome);
        }
        if (identity.originalCanonicalAlias)
            createTrustedAlias(layout.canonical, layout.legacy);
        else
            removeTrustedAlias(layout.canonical, layout.legacy);
        const marker = readCredentialIdentity(layout.legacy, userHome);
        if (marker) {
            if (!sameMarker(marker, identity))
                throw new Error("Machiya migration marker changed during rollback.");
            unlinkSync(join(layout.legacy, CREDENTIAL_IDENTITY_FILE));
            syncDirectory(layout.legacy);
        }
    }
    syncDirectory(userHome);
    unlinkSync(journalPath);
    syncDirectory(userHome);
    return planPhysicalHomeMigration(userHome);
}
