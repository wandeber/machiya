import { execFileSync } from "node:child_process";
import { selectDesktopIdentity, LEGACY_BUNDLE_ID } from "./desktop-identity.mjs";

const profile = process.argv[2];
if (!["release", "debug", "dev"].includes(profile)) throw new Error("Choose a desktop build profile.");
const identifier = selectDesktopIdentity({ requested: process.env.MACHIYA_BUNDLE_ID,
  platform: process.platform });
const args = profile === "dev" ? ["dev"] : ["build", "--no-sign", ...(profile === "debug" ? ["--debug"] : [])];
if (identifier === LEGACY_BUNDLE_ID) args.push("--config", "src-tauri/tauri.legacy.conf.json");
const pnpm = process.env.npm_execpath;
execFileSync(pnpm && /\.[cm]?js$/i.test(pnpm) ? process.execPath : "pnpm",
  [...(pnpm && /\.[cm]?js$/i.test(pnpm) ? [pnpm] : []), "exec", "tauri", ...args], { stdio: "inherit" });
