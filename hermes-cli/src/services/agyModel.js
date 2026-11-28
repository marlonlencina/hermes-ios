import fs from "node:fs";
import path from "node:path";
import {
  getDefaultDataDir,
  parseRfc3339Ms,
  readJsonSafe,
  resolveSessionCliDir,
  resolveSiblingAgyBrainDir,
  resolveSiblingAgySettingsPath,
} from "./paths.js";

export const KNOWN_MODEL_DISPLAY = {
  "gemini-4-neon-low": "Gemini 4 Neon (Low)",
  "gemini-4-neon-medium": "Gemini 4 Neon (Medium)",
  "gemini-4-neon-high": "Gemini 4 Neon (High)",
  "gemini-4-neon-xhigh": "Gemini 4 Neon (XHigh)",
  "gemini-4-carbon-low": "Gemini 4 Carbon (Low)",
  "gemini-4-carbon-medium": "Gemini 4 Carbon (Medium)",
  "gemini-4-carbon-high": "Gemini 4 Carbon (High)",
  "gemini-4-carbon-xhigh": "Gemini 4 Carbon (XHigh)",
  "gemini-4-argon-low": "Gemini 4 Argon (Low)",
  "gemini-4-argon-medium": "Gemini 4 Argon (Medium)",
  "gemini-4-argon-high": "Gemini 4 Argon (High)",
  "gemini-4-hydrogen-low": "Gemini 4 Hydrogen (Low)",
  "gemini-4-hydrogen-medium": "Gemini 4 Hydrogen (Medium)",
  "gemini-4-hydrogen-high": "Gemini 4 Hydrogen (High)",
  "gemini-4-hydrogen-xhigh": "Gemini 4 Hydrogen (XHigh)",
  "gemini-pro-orchestrator-neon": "Orchestrator (Neon)",
  "gemini-pro-orchestrator-carbon": "Orchestrator (Carbon)",
  "gemini-pro-orchestrator-g1-pro": "Orchestrator (Argon)",
  "gemini-3.8-flash-low": "Gemini 3.8 Flash (Low)",
  "gemini-3.8-flash-medium": "Gemini 3.8 Flash (Medium)",
  "gemini-3.8-flash-high": "Gemini 3.8 Flash (High)",
  "claude-opus-5-5-low": "Claude Opus 5.5 (Low)",
  "claude-opus-5-5-medium": "Claude Opus 5.5 (Medium)",
  "claude-opus-5-5-high": "Claude Opus 5.5 (High)",
  "claude-sonnet-5-5-low": "Claude Sonnet 5.5 (Low)",
  "claude-sonnet-5-5-medium": "Claude Sonnet 5.5 (Medium)",
  "claude-sonnet-5-5-high": "Claude Sonnet 5.5 (High)",
  "gpt-oss-120b-medium": "GPT-OSS 120B (Medium)",
};

export const LEVEL_DISPLAY = {
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "XHigh",
  max: "Max",
};

let transcriptTailCache = {
  filePath: null,
  mtimeMs: 0,
  size: 0,
  result: null,
};

export function inferModelProvider(idOrName) {
  const text = String(idOrName || "").toLowerCase();
  if (!text) return null;
  if (text.includes("argon") || text.includes("g1-pro")) return "gemini";
  if (
    text.includes("claude") ||
    text.includes("opus") ||
    text.includes("sonnet") ||
    text.includes("haiku") ||
    text.includes("gpt")
  ) {
    return "claude";
  }
  if (
    text.includes("gemini") ||
    text.includes("neon") ||
    text.includes("hydrogen") ||
    text.includes("flash")
  ) {
    return "gemini";
  }
  return "other";
}

export function splitModelDisplay(displayName) {
  const clean = String(displayName || "").trim();
  const m = clean.match(/^(.+?)\s*\((Low|Medium|High|XHigh|Max)\)$/i);
  if (m) {
    return { baseName: m[1].trim(), level: m[2] };
  }
  return { baseName: clean, level: null };
}

export function formatModelSlug(rawSlug) {
  const clean = String(rawSlug || "").trim();
  if (!clean) return "";
  const lower = clean.toLowerCase();
  if (KNOWN_MODEL_DISPLAY[lower]) return KNOWN_MODEL_DISPLAY[lower];
  if (clean.includes(" ") || clean.includes("(")) return clean;

  const parts = clean.split("-").filter(Boolean);
  let level = null;
  if (parts.length > 1 && LEVEL_DISPLAY[parts[parts.length - 1].toLowerCase()]) {
    level = LEVEL_DISPLAY[parts.pop().toLowerCase()];
  }
  const merged = [];
  for (let i = 0; i < parts.length; i++) {
    const cur = parts[i];
    const next = parts[i + 1];
    if (/^\d+$/.test(cur) && next && /^\d+$/.test(next) && i >= parts.length - 2) {
      merged.push(`${cur}.${next}`);
      i++;
    } else if (cur.toLowerCase() === "gpt" || cur.toLowerCase() === "oss") {
      merged.push(cur.toUpperCase());
    } else if (/^\d+b$/i.test(cur)) {
      merged.push(cur.toUpperCase());
    } else {
      merged.push(cur.charAt(0).toUpperCase() + cur.slice(1));
    }
  }
  const base = merged.join(" ");
  return level ? `${base} (${level})` : base;
}

function collectCandidateBrainDirs(dataDir, preferredSlot = null) {
  const dirs = [];
  const seen = new Set();
  const addDir = (brainPath, slot) => {
    if (!brainPath || seen.has(brainPath)) return;
    seen.add(brainPath);
    dirs.push({ brainPath, slot });
  };

  const cleaned = (dataDir || "").replace(/[\\/]+$/, "");
  const sep = cleaned.includes("\\") ? "\\" : "/";

  if (preferredSlot !== null && preferredSlot !== undefined) {
    const cli = resolveSessionCliDir(cleaned, preferredSlot);
    if (cli) addDir([cli, "brain"].join(sep), Number(preferredSlot));
  }

  if (cleaned) {
    const sessionsRoot = [cleaned, "sessions"].join(sep);
    try {
      const ents = fs.readdirSync(sessionsRoot, { withFileTypes: true });
      for (const ent of ents) {
        if (!ent.isDirectory() || !/^\d+$/.test(ent.name)) continue;
        const slotNum = Number(ent.name);
        addDir([sessionsRoot, ent.name, "antigravity-cli", "brain"].join(sep), slotNum);
      }
    } catch {
      // sessions dir may not exist yet
    }
  }

  const defaultBrain = resolveSiblingAgyBrainDir(cleaned);
  if (defaultBrain) addDir(defaultBrain, null);

  return dirs;
}

function readTailModelFromTranscript(filePath, size) {
  const windowSizes = [256 * 1024, 1024 * 1024];
  let fd = null;
  try {
    fd = fs.openSync(filePath, "r");
    for (const maxBytes of windowSizes) {
      const readLen = Math.min(size, maxBytes);
      if (readLen <= 0) return null;
      const start = Math.max(0, size - readLen);
      const buf = Buffer.allocUnsafe(readLen);
      const bytesRead = fs.readSync(fd, buf, 0, readLen, start);
      const text = buf.subarray(0, bytesRead).toString("utf8");
      const lines = text.split("\n");
      const firstIdx = start > 0 ? 1 : 0;
      for (let i = lines.length - 1; i >= firstIdx; i--) {
        const line = lines[i].trim();
        if (!line || !line.includes('"model"')) continue;
        try {
          const obj = JSON.parse(line);
          if (obj && typeof obj.model === "string" && obj.model.trim()) {
            return {
              modelId: obj.model.trim(),
              createdAtMs: parseRfc3339Ms(obj.created_at) || null,
              stepIndex: typeof obj.step_index === "number" ? obj.step_index : null,
            };
          }
        } catch {
          // ignore malformed line
        }
      }
      if (start === 0) break;
    }
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
  return null;
}

export function readLiveAgySession(dataDir, preferredSlot = null) {
  const candidates = collectCandidateBrainDirs(dataDir, preferredSlot);
  if (candidates.length === 0) return null;

  let newest = null;
  let newestPreferred = null;
  for (const { brainPath, slot } of candidates) {
    let entries;
    try {
      entries = fs.readdirSync(brainPath, { withFileTypes: true });
    } catch {
      continue;
    }
    const sep = brainPath.includes("\\") ? "\\" : "/";
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const convId = ent.name;
      const tPath = [brainPath, convId, ".system_generated", "logs", "transcript.jsonl"].join(sep);
      let st;
      try {
        st = fs.statSync(tPath);
      } catch {
        continue;
      }
      if (!st.isFile() || st.size <= 0) continue;
      const item = {
        convId,
        filePath: tPath,
        mtimeMs: Math.round(st.mtimeMs),
        size: st.size,
        sessionSlot: slot,
      };
      if (preferredSlot !== null && slot === Number(preferredSlot)) {
        if (!newestPreferred || item.mtimeMs > newestPreferred.mtimeMs) {
          newestPreferred = item;
        }
      }
      if (!newest || item.mtimeMs > newest.mtimeMs) {
        newest = item;
      }
    }
  }

  const chosen = newestPreferred || newest;
  if (!chosen) return null;

  let parsed;
  if (
    transcriptTailCache.filePath === chosen.filePath &&
    transcriptTailCache.mtimeMs === chosen.mtimeMs &&
    transcriptTailCache.size === chosen.size
  ) {
    parsed = transcriptTailCache.result;
  } else {
    parsed = readTailModelFromTranscript(chosen.filePath, chosen.size);
    transcriptTailCache = {
      filePath: chosen.filePath,
      mtimeMs: chosen.mtimeMs,
      size: chosen.size,
      result: parsed,
    };
  }

  if (!parsed || !parsed.modelId) return null;
  const displayName = formatModelSlug(parsed.modelId);
  const { baseName, level } = splitModelDisplay(displayName);
  return {
    modelId: parsed.modelId,
    model: displayName,
    baseName,
    level,
    provider: inferModelProvider(`${parsed.modelId} ${displayName}`),
    conversationId: chosen.convId,
    sessionSlot: chosen.sessionSlot,
    lastTurnAtMs: parsed.createdAtMs || chosen.mtimeMs,
    mtimeMs: chosen.mtimeMs,
  };
}

export function readModelFromSettingsFile(settingsPath) {
  if (!settingsPath) return null;
  let stat = null;
  try {
    stat = fs.statSync(settingsPath);
  } catch {
    stat = null;
  }
  const raw = stat ? readJsonSafe(settingsPath, null) : null;
  const defStr =
    raw && typeof raw.model === "string" && raw.model.trim() ? raw.model.trim() : null;
  if (!defStr) return null;
  const display = formatModelSlug(defStr);
  const { baseName, level } = splitModelDisplay(display);
  return {
    model: display,
    rawValue: defStr,
    baseName,
    level,
    provider: inferModelProvider(`${defStr} ${display}`),
    updatedAtMs: stat && Number.isFinite(stat.mtimeMs) ? Math.round(stat.mtimeMs) : null,
    path: settingsPath,
  };
}

export function readAgyModelState(dataDir, preferredSlot = null) {
  const dir = (dataDir || getDefaultDataDir()).trim();
  const sep = dir.includes("\\") ? "\\" : "/";
  const sessionCli =
    preferredSlot !== null && preferredSlot !== undefined
      ? resolveSessionCliDir(dir, preferredSlot)
      : null;
  const sessionSettingsPath = sessionCli ? [sessionCli, "settings.json"].join(sep) : null;
  const siblingSettingsPath = resolveSiblingAgySettingsPath(dir);
  const settingsPath =
    sessionSettingsPath && fs.existsSync(sessionSettingsPath)
      ? sessionSettingsPath
      : siblingSettingsPath;
  const liveSession = readLiveAgySession(dir, preferredSlot);

  const sessionDefaultModel =
    sessionSettingsPath && fs.existsSync(sessionSettingsPath)
      ? readModelFromSettingsFile(sessionSettingsPath)
      : null;
  const aswapDefaultModel = siblingSettingsPath
    ? readModelFromSettingsFile(siblingSettingsPath)
    : null;
  const defaultModel = sessionDefaultModel || aswapDefaultModel;

  if (liveSession) {
    return {
      ok: true,
      source: "live_session",
      model: liveSession.model,
      modelId: liveSession.modelId,
      baseName: liveSession.baseName,
      level: liveSession.level,
      provider: liveSession.provider,
      updatedAtMs: liveSession.lastTurnAtMs,
      liveSession,
      defaultModel,
      sessionDefaultModel,
      aswapDefaultModel,
      settingsPath,
      sessionSettingsPath,
      aswapSettingsPath: siblingSettingsPath,
    };
  }

  if (defaultModel) {
    return {
      ok: true,
      source: "settings_default",
      model: defaultModel.model,
      modelId: null,
      baseName: defaultModel.baseName,
      level: defaultModel.level,
      provider: defaultModel.provider,
      updatedAtMs: defaultModel.updatedAtMs,
      liveSession: null,
      defaultModel,
      sessionDefaultModel,
      aswapDefaultModel,
      settingsPath,
      sessionSettingsPath,
      aswapSettingsPath: siblingSettingsPath,
    };
  }

  return {
    ok: Boolean(settingsPath),
    source: null,
    model: null,
    modelId: null,
    baseName: null,
    level: null,
    provider: null,
    updatedAtMs: null,
    liveSession: null,
    defaultModel: null,
    sessionDefaultModel: null,
    aswapDefaultModel: null,
    settingsPath,
    sessionSettingsPath,
    aswapSettingsPath: siblingSettingsPath,
  };
}

export function writeModelToSettingsFile(targetPath, modelValue, templateObj = null) {
  if (!targetPath) return false;
  const parentDir = path.dirname(targetPath);
  fs.mkdirSync(parentDir, { recursive: true });
  const existing = fs.existsSync(targetPath) ? readJsonSafe(targetPath, null) : null;
  const base =
    existing && typeof existing === "object" && !Array.isArray(existing)
      ? { ...existing }
      : templateObj && typeof templateObj === "object" && !Array.isArray(templateObj)
        ? { ...templateObj }
        : {};
  const cleanModel = typeof modelValue === "string" ? modelValue.trim() : "";
  if (cleanModel) {
    base.model = cleanModel;
  } else {
    delete base.model;
  }
  const content = JSON.stringify(base, null, 2) + "\n";
  const tmpPath = `${targetPath}.hermes.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmpPath, content, "utf8");
    fs.renameSync(tmpPath, targetPath);
  } catch {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
    fs.writeFileSync(targetPath, content, "utf8");
  }
  return true;
}

export function writeAgyModelSettings(dataDir, { model = "", scope = "both", slot = null } = {}) {
  const dir = (dataDir || getDefaultDataDir()).trim();
  const sep = dir.includes("\\") ? "\\" : "/";
  const cleanScope =
    scope === "current" || scope === "aswap_default" || scope === "both" ? scope : "both";
  const cleanModel = typeof model === "string" ? model.trim() : "";
  const siblingSettingsPath = resolveSiblingAgySettingsPath(dir);
  const templateObj = siblingSettingsPath ? readJsonSafe(siblingSettingsPath, null) : null;

  const targets = new Set();
  const slotNum =
    slot !== null && slot !== undefined && String(slot).trim() !== "" ? Number(slot) : null;

  if (cleanScope === "aswap_default" || cleanScope === "both") {
    if (siblingSettingsPath) {
      targets.add(siblingSettingsPath);
    }
  }

  if (cleanScope === "current" || cleanScope === "both") {
    if (Number.isInteger(slotNum) && slotNum >= 1) {
      const cliDir = resolveSessionCliDir(dir, slotNum);
      if (cliDir) {
        targets.add([cliDir, "settings.json"].join(sep));
      }
    } else if (siblingSettingsPath) {
      targets.add(siblingSettingsPath);
    }
  }

  if (cleanScope === "both" && dir) {
    const sessionsRoot = [dir.replace(/[\\/]+$/, ""), "sessions"].join(sep);
    try {
      const ents = fs.readdirSync(sessionsRoot, { withFileTypes: true });
      for (const ent of ents) {
        if (!ent.isDirectory() || !/^\d+$/.test(ent.name)) continue;
        const sPath = [sessionsRoot, ent.name, "antigravity-cli", "settings.json"].join(sep);
        if (fs.existsSync(sPath)) {
          targets.add(sPath);
        }
      }
    } catch {
      // ignore if sessions dir does not exist yet
    }
  }

  if (targets.size === 0) {
    return {
      ok: false,
      error: "Não foi possível localizar settings.json do agy para atualizar o modelo.",
      updatedPaths: [],
      agyModel: readAgyModelState(dir, slotNum),
    };
  }

  const updatedPaths = [];
  const errors = [];
  for (const targetPath of targets) {
    try {
      writeModelToSettingsFile(targetPath, cleanModel, templateObj);
      updatedPaths.push(targetPath);
    } catch (err) {
      errors.push(
        `${path.basename(path.dirname(path.dirname(targetPath)))}/settings.json: ${err.message}`
      );
    }
  }

  const agyModel = readAgyModelState(dir, slotNum);
  if (updatedPaths.length === 0) {
    return {
      ok: false,
      error: errors.join("; ") || "Falha ao gravar settings.json do agy.",
      updatedPaths: [],
      agyModel,
    };
  }

  return {
    ok: true,
    model: cleanModel || null,
    scope: cleanScope,
    updatedPaths,
    warnings: errors,
    agyModel,
  };
}
