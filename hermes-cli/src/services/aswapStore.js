import fs from "node:fs";
import path from "node:path";
import {
  decodeJwtPayload,
  getDefaultDataDir,
  parseRfc3339Ms,
  parseWslUncPath,
  readJsonSafe,
  resolveSiblingGeminiTokenPath,
  sanitizeVerificationUrl,
} from "./paths.js";
import { readAgyModelState } from "./agyModel.js";

export const BUCKET_LABELS = {
  "gemini-5h": "Gemini 5h",
  "gemini-weekly": "Gemini 7d",
  "3p-5h": "Claude/GPT 5h",
  "3p-weekly": "Claude/GPT 7d",
};

export const WINDOW_SHORT = {
  "5h": "5h",
  daily: "1d",
  weekly: "7d",
};

export const WINDOW_RANK = {
  "5h": 0,
  "1d": 1,
  "7d": 2,
};

export function readActiveIdentity(dataDir) {
  const tokPath = resolveSiblingGeminiTokenPath(dataDir);
  if (!tokPath) return null;
  const raw = readJsonSafe(tokPath, null);
  if (!raw || typeof raw !== "object") return null;
  const claims = decodeJwtPayload(raw.id_token);
  const email = claims.email || raw.id_token_email || null;
  const sub = claims.sub || null;
  if (!email && !sub) return null;
  return { email, sub };
}

export function identityMatches(ident, acct) {
  if (!ident || !acct) return false;
  if (ident.sub && acct.sub) return ident.sub === acct.sub;
  if (ident.email && acct.email) {
    return ident.email.toLowerCase() === acct.email.toLowerCase();
  }
  return false;
}

export function windowShort(win, bucketId = "") {
  if (WINDOW_SHORT[win]) return WINDOW_SHORT[win];
  if (bucketId.endsWith("weekly")) return "7d";
  if (bucketId.endsWith("5h")) return "5h";
  return win || "?";
}

export function bucketLabel(bucketId, groupName, win) {
  if (BUCKET_LABELS[bucketId]) return BUCKET_LABELS[bucketId];
  const shortWin = windowShort(win, bucketId);
  return `${groupName || bucketId} ${shortWin}`.trim();
}

export function inspectCredentialFile(filePath) {
  if (!filePath || !fs.existsSync(filePath)) {
    return {
      exists: false,
      valid: false,
      hasToken: false,
      hasRefreshToken: false,
      email: null,
      sub: null,
      expiryMs: null,
    };
  }
  const raw = readJsonSafe(filePath, null);
  if (!raw || typeof raw !== "object") {
    return {
      exists: true,
      valid: false,
      hasToken: false,
      hasRefreshToken: false,
      email: null,
      sub: null,
      expiryMs: null,
    };
  }
  const tok = raw.token && typeof raw.token === "object" ? raw.token : null;
  const claims = decodeJwtPayload(raw.id_token);
  const email = claims.email || raw.id_token_email || null;
  const sub = claims.sub || null;
  const hasToken = Boolean(tok && (tok.access_token || tok.refresh_token));
  const hasRefreshToken = Boolean(
    tok && typeof tok.refresh_token === "string" && tok.refresh_token.trim()
  );
  const expiryMs = tok && tok.expiry ? parseRfc3339Ms(tok.expiry) : null;
  return {
    exists: true,
    valid: true,
    hasToken,
    hasRefreshToken,
    email: email ? String(email).trim() : null,
    sub: sub ? String(sub).trim() : null,
    expiryMs,
  };
}

export function normalizeGroups(reading) {
  const rawGroups = reading && Array.isArray(reading.groups) ? reading.groups : [];
  return rawGroups
    .map((grp) => {
      const groupName = grp.display_name || grp.displayName || grp.name || "Modelos";
      const rawBuckets = Array.isArray(grp.buckets) ? grp.buckets : [];
      const buckets = rawBuckets
        .filter((b) => b && !b.disabled)
        .map((b) => {
          const id = b.bucket_id || b.bucketId || b.id || "";
          const win = b.window || "";
          const resetTime = b.reset_time || b.resetTime || "";
          const hasRem =
            b.remaining_fraction !== undefined &&
            b.remaining_fraction !== null &&
            b.remaining_fraction !== "";
          const hasRemCamel =
            b.remainingFraction !== undefined &&
            b.remainingFraction !== null &&
            b.remainingFraction !== "";
          const remRaw = hasRem
            ? b.remaining_fraction
            : hasRemCamel
              ? b.remainingFraction
              : undefined;

          let rem;
          if (remRaw !== undefined && Number.isFinite(Number(remRaw))) {
            rem = Number(remRaw);
          } else if (id && (win || resetTime)) {
            rem = 0;
          } else {
            rem = 1;
          }

          const clampedRem = Math.max(0, Math.min(1, rem));
          const rawUsedPct = (1 - clampedRem) * 100;
          const hasUsage = rawUsedPct > 1e-4;
          const usedPct = Math.max(0, Math.min(100, Math.round(rawUsedPct * 10) / 10));
          const remainingPct = Math.max(0, Math.min(100, Math.round(clampedRem * 1000) / 10));
          const shortWin = windowShort(win, id);
          return {
            id,
            window: shortWin,
            label: bucketLabel(id, groupName, win),
            usedPct,
            remainingPct,
            hasUsage,
            exhausted: clampedRem <= 1e-6 || usedPct >= 100,
            resetsAtMs: parseRfc3339Ms(resetTime),
          };
        })
        .sort((a, b) => (WINDOW_RANK[a.window] ?? 9) - (WINDOW_RANK[b.window] ?? 9));

      const exhaustedBuckets = buckets.filter((b) => b.exhausted || b.usedPct >= 100);
      const blockedUntilMs =
        exhaustedBuckets.length > 0
          ? Math.max(...exhaustedBuckets.map((b) => b.resetsAtMs || 0)) || null
          : null;

      return {
        name: groupName,
        models: Array.isArray(grp.models) ? grp.models : [],
        available: exhaustedBuckets.length === 0,
        blockedUntilMs,
        buckets,
      };
    })
    .filter((g) => g.buckets.length > 0);
}

export function readAswapData(dataDir, statusInfo = null) {
  const dir = (dataDir || getDefaultDataDir()).trim();
  const loadedAtMs = Date.now();

  if (!fs.existsSync(dir)) {
    return {
      ok: false,
      dataDir: dir,
      loadedAtMs,
      error: `Pasta não encontrada: ${dir}`,
      accounts: [],
    };
  }

  const accountsFile = path.join(dir, "accounts.json");
  const rawAccounts = readJsonSafe(accountsFile, null);
  if (!rawAccounts || !Array.isArray(rawAccounts.accounts)) {
    return {
      ok: false,
      dataDir: dir,
      loadedAtMs,
      error: `Não foi possível ler accounts.json em ${dir}`,
      accounts: [],
    };
  }

  const settings = readJsonSafe(path.join(dir, "settings.json"), {}) || {};
  const maxAgeSeconds = Number(settings["usage.max_age_seconds"]) || 300;
  const activeIdent =
    readActiveIdentity(dir) ||
    (statusInfo && statusInfo.signedIn && statusInfo.email
      ? { email: statusInfo.email, sub: null }
      : null);
  const nowSec = loadedAtMs / 1000;

  const emailToSlot = new Map();
  const validSlots = new Set();
  for (const a of rawAccounts.accounts) {
    validSlots.add(a.slot);
    if (a && typeof a.email === "string" && a.email.trim()) {
      emailToSlot.set(a.email.trim().toLowerCase(), a.slot);
    }
  }

  const runningInstances =
    statusInfo && Array.isArray(statusInfo.runningInstances)
      ? [...statusInfo.runningInstances].sort((a, b) => {
          const ma = a.mode === "TUI" ? 0 : 1;
          const mb = b.mode === "TUI" ? 0 : 1;
          if (ma !== mb) return ma - mb;
          return (b.startedAtMs || 0) - (a.startedAtMs || 0);
        })
      : [];

  const instancesBySlot = new Map();
  for (const inst of runningInstances) {
    if (inst.slot !== null && validSlots.has(inst.slot)) {
      if (!instancesBySlot.has(inst.slot)) instancesBySlot.set(inst.slot, []);
      instancesBySlot.get(inst.slot).push(inst);
    }
  }

  const hasManagedRunning = instancesBySlot.size > 0;
  const firstManagedRunning = runningInstances.find(
    (inst) => inst.slot !== null && validSlots.has(inst.slot)
  );
  const defaultMatchedAcct =
    rawAccounts.accounts.find((a) => identityMatches(activeIdent, a)) || null;
  const primaryActiveSlot = firstManagedRunning
    ? firstManagedRunning.slot
    : defaultMatchedAcct
      ? defaultMatchedAcct.slot
      : null;
  const activeSource = firstManagedRunning
    ? "running_session"
    : defaultMatchedAcct
      ? "default_login"
      : null;

  const accounts = [...rawAccounts.accounts]
    .sort((a, b) => (a.slot || 0) - (b.slot || 0))
    .map((acct) => {
      const usageFile = path.join(dir, "usage", `${acct.slot}.json`);
      const usageRec = readJsonSafe(usageFile, null);
      const credFile = path.join(dir, "credentials", `${acct.slot}.json`);
      const credInfo = inspectCredentialFile(credFile);
      const sessFile = path.join(
        dir,
        "sessions",
        String(acct.slot),
        "antigravity-cli",
        "antigravity-oauth-token"
      );
      const sessInfo = inspectCredentialFile(sessFile);

      const expectedEmail = acct.email || `account-${acct.slot}`;
      const credHasIdent = Boolean(credInfo.email || credInfo.sub);
      const storedCredMismatch = Boolean(
        credInfo.exists &&
          credInfo.valid &&
          credInfo.hasToken &&
          credHasIdent &&
          !identityMatches(credInfo, acct)
      );
      const readingCredEmail =
        usageRec && typeof usageRec.credential_email === "string" && usageRec.credential_email.trim()
          ? usageRec.credential_email.trim()
          : null;
      const readingMismatch = Boolean(
        readingCredEmail && !identityMatches({ email: readingCredEmail, sub: null }, acct)
      );
      const credentialMismatch = storedCredMismatch || readingMismatch;
      const actualCredEmail =
        (storedCredMismatch ? credInfo.email : null) ||
        (readingMismatch ? readingCredEmail : null) ||
        credInfo.email ||
        readingCredEmail ||
        null;
      const dupSlotRaw = actualCredEmail ? emailToSlot.get(actualCredEmail.toLowerCase()) : null;
      const duplicateOfSlot =
        credentialMismatch && dupSlotRaw && dupSlotRaw !== acct.slot ? dupSlotRaw : null;

      const sessHasIdent = Boolean(sessInfo.email || sessInfo.sub);
      const sessionMismatchEmail =
        sessInfo.exists &&
        sessInfo.valid &&
        sessInfo.hasToken &&
        sessHasIdent &&
        !identityMatches(sessInfo, acct)
          ? sessInfo.email || sessInfo.sub
          : null;

      const missingCredential = !credInfo.exists || !credInfo.valid || !credInfo.hasToken;
      const tokenExpiredNoRefresh = Boolean(
        credInfo.exists &&
          credInfo.valid &&
          credInfo.hasToken &&
          !credInfo.hasRefreshToken &&
          credInfo.expiryMs &&
          credInfo.expiryMs <= loadedAtMs
      );

      const reading = usageRec && usageRec.reading ? usageRec.reading : null;
      let groups = normalizeGroups(reading);
      const readingTsSec = reading && typeof reading.ts === "number" ? reading.ts : null;
      const checkedAtSec =
        usageRec && typeof usageRec.checked_at === "number" ? usageRec.checked_at : readingTsSec;
      const ageSeconds = checkedAtSec ? Math.max(0, Math.round(nowSec - checkedAtSec)) : null;
      const limitedUntilSec = Number(acct.limited_until) || 0;
      const isLimited = limitedUntilSec > nowSec;
      const runningSessions = instancesBySlot.get(acct.slot) || [];
      const isDefaultLogin = identityMatches(activeIdent, acct);
      const isActive = hasManagedRunning ? runningSessions.length > 0 : isDefaultLogin;

      const rawPlan = usageRec && typeof usageRec.plan === "object" ? usageRec.plan : null;
      let plan = rawPlan
        ? {
            kind: rawPlan.kind || "free",
            id: rawPlan.id || "",
            name: rawPlan.name || rawPlan.label || "",
            label: rawPlan.label || rawPlan.name || "Sem plano",
          }
        : null;

      let usageStatus = (usageRec && usageRec.status) || "no_reading";
      let usageError = (usageRec && usageRec.error) || null;
      let verificationUrl =
        usageRec &&
        typeof usageRec.verification_url === "string" &&
        usageRec.verification_url.trim()
          ? sanitizeVerificationUrl(usageRec.verification_url)
          : null;
      let needsVerification = Boolean(
        (usageRec && usageRec.needs_verification) ||
          (typeof usageError === "string" && /verifica[cç][aã]o/i.test(usageError))
      );

      if (usageStatus === "ok") {
        verificationUrl = null;
        needsVerification = false;
      }

      if (credentialMismatch) {
        usageStatus = "credential_mismatch";
        const shownActual = actualCredEmail || "outra conta";
        usageError = duplicateOfSlot
          ? `Token salvo pertence a ${shownActual} (mesmo login da conta #${duplicateOfSlot}), não a ${expectedEmail}. Reautentique esta conta.`
          : `Token salvo pertence a ${shownActual}, não a ${expectedEmail}. Reautentique esta conta.`;
        groups = [];
        plan = null;
      } else if (missingCredential) {
        usageStatus = "no_login";
        usageError = !credInfo.exists
          ? "Credencial ausente para esta conta. Reautentique via '+ Conta'."
          : "Arquivo de credencial corrompido ou sem token válido.";
        groups = [];
        plan = null;
      } else if (tokenExpiredNoRefresh && usageStatus === "ok") {
        usageStatus = "token_expired";
        usageError = "Token de acesso expirado e sem refresh token. Reautentique esta conta.";
      }

      const maxUsedPct =
        groups.length > 0
          ? Math.max(...groups.flatMap((g) => g.buckets.map((b) => b.usedPct)))
          : null;
      const hasUsage = groups.some((g) => g.buckets.some((b) => b.hasUsage || b.usedPct > 0));

      return {
        slot: acct.slot,
        email: expectedEmail,
        alias: acct.alias || null,
        plan,
        active: isActive,
        isDefaultLogin,
        runningSessions,
        disabled: Boolean(acct.disabled),
        quarantined: Boolean(acct.quarantined),
        quarantineReason: acct.quarantine_reason || null,
        limited: isLimited,
        limitedUntilMs: isLimited ? Math.round(limitedUntilSec * 1000) : null,
        limitedReason: isLimited ? acct.limited_reason || null : null,
        credentialMismatch,
        credentialEmail: actualCredEmail,
        duplicateOfSlot,
        sessionMismatchEmail,
        usageStatus,
        usageError,
        verificationUrl,
        needsVerification,
        checkedAtMs: checkedAtSec ? Math.round(checkedAtSec * 1000) : null,
        ageSeconds,
        stale: ageSeconds !== null && ageSeconds > maxAgeSeconds,
        sourceHost: (reading && reading.host) || null,
        maxUsedPct,
        hasUsage,
        groups,
      };
    });

  const primaryAcct =
    primaryActiveSlot !== null
      ? accounts.find((a) => a.slot === primaryActiveSlot) || null
      : null;

  return {
    ok: true,
    dataDir: dir,
    wslInfo: parseWslUncPath(dir),
    maxAgeSeconds,
    loadedAtMs,
    primaryActiveSlot,
    activeSource,
    activeEmail: primaryAcct ? primaryAcct.email : activeIdent ? activeIdent.email : null,
    defaultLoginEmail: activeIdent ? activeIdent.email : null,
    runningInstances,
    agyModel: readAgyModelState(dir, primaryActiveSlot),
    accounts,
  };
}
