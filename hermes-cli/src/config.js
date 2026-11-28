import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getDefaultDataDir } from "./services/paths.js";

export const DEFAULT_GSB_CONFIG = {
  baseUrl: "http://127.0.0.1:20133",
  token: "public",
  scriptPath: "~/gemini-stealth-bridge/start.sh",
};

export const DEFAULT_OPENBOT_CONFIG = {
  resourceGroup: "rg-openbot",
  vmName: "vm-openbot",
  sshUser: "marlon",
  sshHost: "23.100.81.61",
  sshKey: "~/.ssh/id_ed25519",
  configDir: "/var/lib/openbot/.config/OpenBot",
  panelUrl: "https://openbot.run/app",
};

export function sanitizeOpenBotConfig(raw = {}) {
  const src = raw && typeof raw === "object" ? raw : {};
  const cleanStr = (val, fallback) =>
    typeof val === "string" && val.trim() ? val.trim() : fallback;
  return {
    resourceGroup: cleanStr(src.resourceGroup, DEFAULT_OPENBOT_CONFIG.resourceGroup),
    vmName: cleanStr(src.vmName, DEFAULT_OPENBOT_CONFIG.vmName),
    sshUser: cleanStr(src.sshUser, DEFAULT_OPENBOT_CONFIG.sshUser),
    sshHost: cleanStr(src.sshHost, DEFAULT_OPENBOT_CONFIG.sshHost),
    sshKey: cleanStr(src.sshKey, DEFAULT_OPENBOT_CONFIG.sshKey),
    configDir: cleanStr(src.configDir, DEFAULT_OPENBOT_CONFIG.configDir),
    panelUrl: cleanStr(src.panelUrl, DEFAULT_OPENBOT_CONFIG.panelUrl),
  };
}

export function sanitizeGsbConfig(raw = {}) {
  const src = raw && typeof raw === "object" ? raw : {};
  const cleanStr = (val, fallback) =>
    typeof val === "string" && val.trim() ? val.trim() : fallback;
  return {
    baseUrl: cleanStr(src.baseUrl, DEFAULT_GSB_CONFIG.baseUrl).replace(/\/+$/, ""),
    token: typeof src.token === "string" ? src.token.trim() : DEFAULT_GSB_CONFIG.token,
    scriptPath: cleanStr(src.scriptPath, DEFAULT_GSB_CONFIG.scriptPath),
  };
}

export function getConfigPath() {
  if (process.env.HERMES_CLI_CONFIG) {
    return path.resolve(process.env.HERMES_CLI_CONFIG);
  }
  const base =
    process.env.XDG_CONFIG_HOME ||
    (process.platform === "win32"
      ? process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming")
      : path.join(os.homedir(), ".config"));
  return path.join(base, "hermes-cli", "config.json");
}

export function getDefaultConfig() {
  return {
    dataDir: getDefaultDataDir(),
    autoReloadSeconds: 30,
    gsb: { ...DEFAULT_GSB_CONFIG },
    openbot: { ...DEFAULT_OPENBOT_CONFIG },
  };
}

export function loadConfig() {
  const defaults = getDefaultConfig();
  const cfgPath = getConfigPath();
  try {
    const raw = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    return {
      dataDir:
        typeof raw.dataDir === "string" && raw.dataDir.trim()
          ? raw.dataDir.trim()
          : defaults.dataDir,
      autoReloadSeconds:
        typeof raw.autoReloadSeconds === "number" &&
        Number.isFinite(raw.autoReloadSeconds) &&
        raw.autoReloadSeconds >= 0
          ? raw.autoReloadSeconds
          : defaults.autoReloadSeconds,
      gsb: sanitizeGsbConfig(raw.gsb),
      openbot: sanitizeOpenBotConfig(raw.openbot),
    };
  } catch {
    return defaults;
  }
}

export function saveConfig(partial = {}) {
  const current = loadConfig();
  const merged = {
    dataDir:
      typeof partial.dataDir === "string" && partial.dataDir.trim()
        ? partial.dataDir.trim()
        : current.dataDir,
    autoReloadSeconds:
      typeof partial.autoReloadSeconds === "number" &&
      Number.isFinite(partial.autoReloadSeconds) &&
      partial.autoReloadSeconds >= 0
        ? partial.autoReloadSeconds
        : current.autoReloadSeconds,
    gsb:
      partial.gsb && typeof partial.gsb === "object"
        ? sanitizeGsbConfig({ ...current.gsb, ...partial.gsb })
        : current.gsb,
    openbot:
      partial.openbot && typeof partial.openbot === "object"
        ? sanitizeOpenBotConfig({ ...current.openbot, ...partial.openbot })
        : current.openbot,
  };

  const cfgPath = getConfigPath();
  fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
  fs.writeFileSync(cfgPath, JSON.stringify(merged, null, 2) + "\n", "utf8");
  return merged;
}
