import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const FALLBACK_WINDOWS_WSL_DIR =
  "\\\\wsl.localhost\\Ubuntu\\home\\marlon\\.local\\share\\antigravity-swap";

export function parseWslUncPath(dirPath) {
  if (!dirPath || typeof dirPath !== "string") return null;
  const m = dirPath.trim().match(/^\\\\(?:wsl\.localhost|wsl\$)\\([^\\]+)\\(.*)$/i);
  if (!m) return null;
  const distro = m[1];
  const rest = m[2].replace(/\\+/g, "/").replace(/^\/+/, "");
  return { distro, linuxPath: "/" + rest };
}

export function getDefaultDataDir() {
  if (process.env.ASWAP_HOME && process.env.ASWAP_HOME.trim()) {
    return process.env.ASWAP_HOME.trim();
  }
  if (process.platform === "win32") {
    return FALLBACK_WINDOWS_WSL_DIR;
  }
  if (process.platform === "darwin") {
    return path.join(os.homedir(), "Library", "Application Support", "antigravity-swap");
  }
  const xdg = process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share");
  return path.join(xdg, "antigravity-swap");
}

export function readJsonSafe(filePath, fallback = null) {
  try {
    const text = fs.readFileSync(filePath, "utf8");
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

export function sanitizeVerificationUrl(rawUrl) {
  if (typeof rawUrl !== "string") return null;
  let cleaned = rawUrl
    .trim()
    .replace(/\\u([0-9a-fA-F]{4})/g, (_m, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/%5[Cc]u0026/g, "&")
    .replace(/\\\//g, "/")
    .replace(/[.,;:)]+$/, "");
  if (!cleaned) return null;
  if (/^https:\/\/accounts\.google\.com\//i.test(cleaned) && cleaned.includes("?")) {
    const qIdx = cleaned.indexOf("?");
    const base = cleaned.slice(0, qIdx);
    const rest = cleaned.slice(qIdx + 1);
    const hashIdx = rest.indexOf("#");
    const query = hashIdx >= 0 ? rest.slice(0, hashIdx) : rest;
    const frag = hashIdx >= 0 ? rest.slice(hashIdx) : "";
    const parts = query
      .split("&")
      .filter((part) => part && !/^authuser=?$/i.test(part));
    cleaned = parts.length > 0 ? `${base}?${parts.join("&")}${frag}` : `${base}${frag}`;
  }
  return cleaned;
}

export function parseRfc3339Ms(value) {
  if (!value || typeof value !== "string") return null;
  const normalized = value.replace(/(\.\d{3})\d+/, "$1");
  const ms = Date.parse(normalized);
  return Number.isFinite(ms) && ms > 0 ? ms : null;
}

export function decodeJwtPayload(token) {
  if (!token || typeof token !== "string") return {};
  const parts = token.split(".");
  if (parts.length < 2) return {};
  try {
    let b64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    while (b64.length % 4 !== 0) b64 += "=";
    return JSON.parse(Buffer.from(b64, "base64").toString("utf8"));
  } catch {
    return {};
  }
}

export function resolveSiblingGeminiDir(dataDir) {
  if (!dataDir) return null;
  const cleaned = dataDir.replace(/[\\/]+$/, "");
  const sep = cleaned.includes("\\") ? "\\" : "/";
  const suffixPatterns = [
    /[\\/]\.local[\\/]share[\\/]antigravity-swap$/i,
    /[\\/]Library[\\/]Application Support[\\/]antigravity-swap$/i,
  ];
  for (const suffixPattern of suffixPatterns) {
    if (suffixPattern.test(cleaned)) {
      const homeDir = cleaned.replace(suffixPattern, "");
      return [homeDir, ".gemini", "antigravity-cli"].join(sep);
    }
  }
  if (!parseWslUncPath(cleaned) && process.platform !== "win32") {
    return path.join(os.homedir(), ".gemini", "antigravity-cli");
  }
  return null;
}

export function resolveSiblingGeminiTokenPath(dataDir) {
  const geminiDir = resolveSiblingGeminiDir(dataDir);
  if (!geminiDir) return null;
  const sep = geminiDir.includes("\\") ? "\\" : "/";
  return [geminiDir, "antigravity-oauth-token"].join(sep);
}

export function resolveSiblingAgySettingsPath(dataDir) {
  const geminiDir = resolveSiblingGeminiDir(dataDir);
  if (!geminiDir) return null;
  const sep = geminiDir.includes("\\") ? "\\" : "/";
  return [geminiDir, "settings.json"].join(sep);
}

export function resolveSiblingAgyBrainDir(dataDir) {
  const geminiDir = resolveSiblingGeminiDir(dataDir);
  if (!geminiDir) return null;
  const sep = geminiDir.includes("\\") ? "\\" : "/";
  return [geminiDir, "brain"].join(sep);
}

export function resolveSessionCliDir(dataDir, slot) {
  if (!dataDir || slot === null || slot === undefined) return null;
  const cleaned = dataDir.replace(/[\\/]+$/, "");
  const sep = cleaned.includes("\\") ? "\\" : "/";
  return [cleaned, "sessions", String(slot), "antigravity-cli"].join(sep);
}

export function inferHomeFromLinuxPath(linuxPath) {
  if (!linuxPath || typeof linuxPath !== "string") return "";
  const m = linuxPath.match(/^(\/home\/[^/]+)(?:\/|$)/);
  if (m) return m[1];
  if (linuxPath === "/root" || linuxPath.startsWith("/root/")) return "/root";
  return "";
}

export function extractPortFromUrl(baseUrl) {
  if (!baseUrl || typeof baseUrl !== "string") return "";
  try {
    const parsed = new URL(baseUrl.trim());
    if (parsed.port && /^\d{1,5}$/.test(parsed.port)) {
      return parsed.port;
    }
  } catch {
    const m = baseUrl.match(/:(\d{2,5})(?:\/|$)/);
    if (m) return m[1];
  }
  return "";
}
