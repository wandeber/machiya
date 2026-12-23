import { expect, test, vi } from "vitest";
import { advanceIdentityUpgrade } from "../../../desktop/scripts/identity-upgrade.mjs";

function installedLegacy() {
  let plugin = { legacyInstalled: true, legacyEnabled: true, canonicalInstalled: false, canonicalEnabled: false, canonicalVersion: undefined as string | undefined };
  let service = { label: "dev.agent-control.mcp", sessions: 2 };
  let openCode = { needsConfigMigration: true, needsSkillsMigration: true };
  let openCodeActive = true;
  const dependencies = {
    codexPlan: async () => plugin,
    prepareCodex: vi.fn(async () => { plugin = { ...plugin, legacyEnabled: false, canonicalInstalled: true, canonicalEnabled: true, canonicalVersion: "0.3.1" }; }),
    activateCodex: vi.fn(),
    serviceStatus: async () => service,
    installLinks: vi.fn(async () => {}),
    installService: vi.fn(async () => { service = { label: "dev.machiya.mcp", sessions: 0 }; return service; }),
    openCodePlan: async () => openCode,
    openCodeRunning: async () => openCodeActive,
    activateOpenCode: vi.fn(async () => { openCode = { needsConfigMigration: false, needsSkillsMigration: false }; })
  };
  return { dependencies, closeMcp: () => { service.sessions = 0; }, closeOpenCode: () => { openCodeActive = false; }, currentPlugin: () => plugin, currentService: () => service, currentOpenCode: () => openCode };
}

test("an automatic upgrade preserves active clients, resumes once idle and remains idempotent", async () => {
  const fixture = installedLegacy();
  const { dependencies } = fixture;
  expect(await advanceIdentityUpgrade(dependencies)).toEqual({ status: "deferred", reason: "active-mcp-sessions" });
  expect(fixture.currentPlugin().legacyEnabled).toBe(true);
  expect(fixture.currentService().label).toBe("dev.agent-control.mcp");
  expect(dependencies.installLinks).not.toHaveBeenCalled();
  fixture.closeMcp();
  expect(await advanceIdentityUpgrade(dependencies)).toEqual({ status: "deferred", reason: "active-opencode" });
  expect(fixture.currentPlugin()).toMatchObject({ canonicalEnabled: true, legacyEnabled: false });
  expect(fixture.currentService().label).toBe("dev.machiya.mcp");
  expect(fixture.currentOpenCode().needsConfigMigration).toBe(true);
  fixture.closeOpenCode();
  expect(await advanceIdentityUpgrade(dependencies)).toEqual({ status: "complete" });
  expect(fixture.currentOpenCode()).toEqual({ needsConfigMigration: false, needsSkillsMigration: false });
  expect(await advanceIdentityUpgrade(dependencies)).toEqual({ status: "complete" });
  expect(dependencies.prepareCodex).toHaveBeenCalledTimes(1);
  expect(dependencies.activateOpenCode).toHaveBeenCalledTimes(1);
});

test("reports a service without its plugin instead of claiming that all identities migrated", async () => {
  const { dependencies } = installedLegacy();
  expect(await advanceIdentityUpgrade({ ...dependencies, codexPlan: async () => ({ legacyInstalled: false, canonicalInstalled: false }) }))
    .toEqual({ status: "deferred", reason: "legacy-service-without-plugin" });
  expect(dependencies.installService).not.toHaveBeenCalled();
});

test("migrates a disabled legacy plugin without activating it or starting a new service", async () => {
  const { dependencies } = installedLegacy();
  let installed = false;
  expect(await advanceIdentityUpgrade({ ...dependencies,
    codexPlan: async () => ({ legacyInstalled: true, legacyEnabled: false, canonicalInstalled: installed, canonicalEnabled: false }),
    prepareCodex: async () => { installed = true; },
    serviceStatus: async () => undefined
  })).toEqual({ status: "complete" });
  expect(installed).toBe(true);
  expect(dependencies.installService).not.toHaveBeenCalled();
});

test("defers a legacy listener with an unknown session count", async () => {
  const { dependencies } = installedLegacy();
  expect(await advanceIdentityUpgrade({ ...dependencies, serviceStatus: async () => ({ label: "dev.agent-control.mcp" }) }))
    .toEqual({ status: "deferred", reason: "active-mcp-sessions" });
  expect(dependencies.prepareCodex).not.toHaveBeenCalled();
  expect(dependencies.installService).not.toHaveBeenCalled();
});

test("verifies activation before moving links or restarting a service", async () => {
  const fixture = installedLegacy();
  fixture.closeMcp();
  const { dependencies } = fixture;
  await expect(advanceIdentityUpgrade({ ...dependencies, prepareCodex: async () => {
    await dependencies.prepareCodex();
    fixture.currentPlugin().canonicalEnabled = false;
  } })).rejects.toThrow("did not verify");
  expect(dependencies.installLinks).not.toHaveBeenCalled();
});


test("updates an older canonical plugin only when its shared listener is idle", async () => {
  const { dependencies } = installedLegacy();
  let version = "0.3.1", sessions = 2;
  const upgradeCodex = vi.fn(async () => { version = "0.3.2"; });
  const config = { ...dependencies, expectedVersion: "0.3.2", upgradeCodex,
    codexPlan: async () => ({ legacyInstalled: true, legacyEnabled: false, canonicalInstalled: true, canonicalEnabled: true, canonicalVersion: version }),
    serviceStatus: async () => ({ label: "dev.machiya.mcp", sessions }),
    openCodePlan: async () => undefined
  };
  expect(await advanceIdentityUpgrade(config)).toEqual({ status: "deferred", reason: "active-mcp-sessions" });
  expect(upgradeCodex).not.toHaveBeenCalled();
  sessions = 0;
  expect(await advanceIdentityUpgrade(config)).toEqual({ status: "complete" });
  expect(upgradeCodex).toHaveBeenCalledTimes(1);
  expect(await advanceIdentityUpgrade(config)).toEqual({ status: "complete" });
  expect(upgradeCodex).toHaveBeenCalledTimes(1);
});
