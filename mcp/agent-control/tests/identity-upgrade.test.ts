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
