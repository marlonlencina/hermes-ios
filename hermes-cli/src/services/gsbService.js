import { startGsbTerminalViaWsl } from "./wslBridge.js";

function parseGsbErrorMessage(parsed, rawText, fallback) {
  if (parsed && typeof parsed === "object") {
    if (parsed.error && typeof parsed.error === "object" && parsed.error.message) {
      return String(parsed.error.message);
    }
    if (typeof parsed.error === "string" && parsed.error.trim()) {
      return parsed.error.trim();
    }
    if (typeof parsed.message === "string" && parsed.message.trim()) {
      return parsed.message.trim();
    }
  }
  if (typeof rawText === "string" && rawText.trim()) {
    return rawText.trim();
  }
  return fallback;
}

export async function fetchGsbUsage({ baseUrl = "http://127.0.0.1:20133", token = "public" } = {}) {
  const cleanUrl = String(baseUrl || "http://127.0.0.1:20133").trim().replace(/\/+$/, "");
  const cleanToken = String(token ?? "public").trim();
  try {
    const headers = {};
    if (cleanToken) headers.Authorization = `Bearer ${cleanToken}`;
    const quotaRes = await fetch(`${cleanUrl}/v1/quota`, {
      headers,
      signal: AbortSignal.timeout(8_000),
    });
    if (!quotaRes.ok) {
      return { ok: false, error: `HTTP ${quotaRes.status} em /v1/quota` };
    }
    const quotaJson = await quotaRes.json();

    let accJson = null;
    try {
      const accRes = await fetch(`${cleanUrl}/v1/accounts`, {
        headers,
        signal: AbortSignal.timeout(8_000),
      });
      if (accRes.ok) accJson = await accRes.json();
    } catch {
      // ignore secondary error
    }

    const quotas = Array.isArray(quotaJson?.accounts) ? quotaJson.accounts : [];
    const accounts = Array.isArray(accJson?.accounts)
      ? accJson.accounts
      : quotas.map((q) => ({ id: q.id, email: q.email, status: "ok", quota: q.quota || [] }));

    let sessions = [];
    try {
      const sessRes = await fetch(`${cleanUrl}/v1/sessions`, {
        headers,
        signal: AbortSignal.timeout(8_000),
      });
      if (sessRes.ok) {
        const sessJson = await sessRes.json();
        sessions = Array.isArray(sessJson?.sessions) ? sessJson.sessions : [];
      }
    } catch {
      // ignore secondary error
    }

    let rotateCursor = null;
    let accountStrategy = null;
    let gsbConfig = null;
    let adminAvailable = null;
    let adminError = null;

    try {
      const admHeaders = { ...headers };
      if (cleanToken) admHeaders["X-GSB-Admin-Key"] = cleanToken;
      const admRes = await fetch(`${cleanUrl}/v1/admin/config`, {
        headers: admHeaders,
        signal: AbortSignal.timeout(8_000),
      });
      if (admRes.ok) {
        const admJson = await admRes.json();
        gsbConfig =
          admJson?.config && typeof admJson.config === "object"
            ? admJson.config
            : admJson && typeof admJson === "object"
              ? admJson
              : null;
        rotateCursor = admJson?.rotateCursor || null;
        accountStrategy = admJson?.config?.accountStrategy || admJson?.accountStrategy || null;
        adminAvailable = true;
      } else {
        const admText = await admRes.text().catch(() => "");
        let admParsed = null;
        try {
          admParsed = admText ? JSON.parse(admText) : null;
        } catch {
          admParsed = null;
        }
        adminAvailable = false;
        adminError = parseGsbErrorMessage(
          admParsed,
          admText,
          `HTTP ${admRes.status} em /v1/admin/config`
        );
      }
    } catch (admErr) {
      adminAvailable = false;
      adminError = admErr?.message || "Falha ao consultar /v1/admin/config";
    }

    return {
      ok: true,
      error: null,
      quotas,
      accounts,
      sessions,
      rotateCursor,
      accountStrategy,
      gsbConfig,
      adminAvailable,
      adminError,
      updatedAtMs: Date.now(),
    };
  } catch (err) {
    return {
      ok: false,
      error: err?.message || "Falha ao conectar ao GSB",
    };
  }
}

export async function addGsbAccount({
  name,
  cookiePayload,
  accountGroup = "",
  proxyUrl = "",
  baseUrl = "http://127.0.0.1:20133",
  token = "public",
} = {}) {
  const cleanName = String(name || "").trim();
  const cleanCookie = String(cookiePayload || "").trim();
  if (cleanName && !/^[A-Za-z0-9._-]{1,64}$/.test(cleanName)) {
    return {
      ok: false,
      error: "Nome inválido: use 1 a 64 caracteres de A-Z, a-z, 0-9, '.', '_' ou '-'.",
    };
  }
  if (!cleanCookie) {
    return { ok: false, error: "Payload de cookies do GSB está vazio." };
  }
  const cleanUrl = String(baseUrl || "http://127.0.0.1:20133").trim().replace(/\/+$/, "");
  const cleanToken = String(token ?? "public").trim();
  try {
    const headers = { "Content-Type": "application/json" };
    if (cleanToken) {
      headers.Authorization = `Bearer ${cleanToken}`;
      headers["X-GSB-Admin-Key"] = cleanToken;
    }
    const resp = await fetch(`${cleanUrl}/v1/admin/accounts/import`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        id: cleanName,
        cookie: cleanCookie,
        accountGroup: String(accountGroup || "").trim(),
        proxyUrl: String(proxyUrl || "").trim(),
      }),
      signal: AbortSignal.timeout(90_000),
    });
    const rawText = await resp.text();
    let parsed = null;
    try {
      parsed = rawText ? JSON.parse(rawText) : null;
    } catch {
      parsed = null;
    }
    if (!resp.ok) {
      return {
        ok: false,
        error: parseGsbErrorMessage(parsed, rawText, `HTTP ${resp.status} ao importar conta no GSB`),
      };
    }
    const addedId = parsed?.account?.id || parsed?.id || cleanName || "conta";
    const addedEmail = parsed?.account?.email ? ` (${parsed.account.email})` : "";
    return {
      ok: true,
      message: parsed?.message || `Conta ${addedId}${addedEmail} adicionada ao GSB.`,
      account: parsed?.account || null,
    };
  } catch (err) {
    return { ok: false, error: err?.message || "Falha ao adicionar conta no GSB" };
  }
}

export async function browserLoginGsbAccount({
  name = "",
  accountGroup = "",
  proxyUrl = "",
  baseUrl = "http://127.0.0.1:20133",
  token = "public",
} = {}) {
  const cleanName = String(name || "").trim();
  if (cleanName && !/^[A-Za-z0-9._-]{1,64}$/.test(cleanName)) {
    return {
      ok: false,
      error: "Nome inválido: use 1 a 64 caracteres de A-Z, a-z, 0-9, '.', '_' ou '-'.",
    };
  }
  const cleanUrl = String(baseUrl || "http://127.0.0.1:20133").trim().replace(/\/+$/, "");
  const cleanToken = String(token ?? "public").trim();
  try {
    const headers = { "Content-Type": "application/json" };
    if (cleanToken) {
      headers.Authorization = `Bearer ${cleanToken}`;
      headers["X-GSB-Admin-Key"] = cleanToken;
    }
    const resp = await fetch(`${cleanUrl}/v1/admin/accounts/browser-login`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        id: cleanName,
        accountGroup: String(accountGroup || "").trim(),
        proxyUrl: String(proxyUrl || "").trim(),
      }),
      signal: AbortSignal.timeout(270_000),
    });
    const rawText = await resp.text();
    let parsed = null;
    try {
      parsed = rawText ? JSON.parse(rawText) : null;
    } catch {
      parsed = null;
    }
    if (!resp.ok) {
      return {
        ok: false,
        error: parseGsbErrorMessage(parsed, rawText, `HTTP ${resp.status} no login isolado do GSB`),
      };
    }
    const addedId = parsed?.account?.id || parsed?.id || cleanName || "conta";
    const addedEmail = parsed?.account?.email ? ` (${parsed.account.email})` : "";
    return {
      ok: true,
      message: parsed?.message || `Conta ${addedId}${addedEmail} adicionada ao GSB.`,
      account: parsed?.account || null,
    };
  } catch (err) {
    return { ok: false, error: err?.message || "Falha ao executar login isolado no GSB" };
  }
}

export async function removeGsbAccount({
  accountId,
  baseUrl = "http://127.0.0.1:20133",
  token = "public",
} = {}) {
  const cleanId = String(accountId || "").trim();
  if (!cleanId) return { ok: false, error: "ID da conta GSB não informado." };
  const cleanUrl = String(baseUrl || "http://127.0.0.1:20133").trim().replace(/\/+$/, "");
  const cleanToken = String(token ?? "public").trim();
  const headers = {};
  if (cleanToken) {
    headers.Authorization = `Bearer ${cleanToken}`;
    headers["X-GSB-Admin-Key"] = cleanToken;
  }
  const encodedId = encodeURIComponent(cleanId);
  const attempts = [
    { url: `${cleanUrl}/v1/admin/accounts/${encodedId}`, method: "DELETE", body: null },
    {
      url: `${cleanUrl}/v1/admin/accounts/remove`,
      method: "POST",
      body: JSON.stringify({ id: cleanId }),
    },
    {
      url: `${cleanUrl}/v1/admin/accounts/delete`,
      method: "POST",
      body: JSON.stringify({ id: cleanId }),
    },
  ];
  let lastError = "Falha ao remover conta do GSB.";
  for (const attempt of attempts) {
    try {
      const reqHeaders = attempt.body
        ? { ...headers, "Content-Type": "application/json" }
        : headers;
      const resp = await fetch(attempt.url, {
        method: attempt.method,
        headers: reqHeaders,
        ...(attempt.body ? { body: attempt.body } : {}),
        signal: AbortSignal.timeout(20_000),
      });
      const rawText = await resp.text();
      let parsed = null;
      try {
        parsed = rawText ? JSON.parse(rawText) : null;
      } catch {
        parsed = null;
      }
      if (resp.ok) {
        return {
          ok: true,
          message: parsed?.message || `Conta ${cleanId} removida do GSB.`,
          accountId: cleanId,
        };
      }
      lastError = parseGsbErrorMessage(
        parsed,
        rawText,
        `HTTP ${resp.status} ao remover conta ${cleanId} no GSB`
      );
      if (resp.status === 404 || resp.status === 405) continue;
      return { ok: false, error: lastError };
    } catch (err) {
      lastError = err?.message || `Falha ao conectar ao GSB para remover ${cleanId}`;
    }
  }
  return { ok: false, error: lastError };
}

export async function updateGsbConfig({
  config: nextConfig,
  baseUrl = "http://127.0.0.1:20133",
  token = "public",
} = {}) {
  const cleanUrl = String(baseUrl || "http://127.0.0.1:20133").trim().replace(/\/+$/, "");
  const cleanToken = String(token ?? "public").trim();
  if (!nextConfig || typeof nextConfig !== "object" || Array.isArray(nextConfig)) {
    return { ok: false, error: "Payload de configuração do GSB inválido." };
  }
  try {
    const headers = { "Content-Type": "application/json" };
    if (cleanToken) {
      headers.Authorization = `Bearer ${cleanToken}`;
      headers["X-GSB-Admin-Key"] = cleanToken;
    }
    const resp = await fetch(`${cleanUrl}/v1/admin/config`, {
      method: "PATCH",
      headers,
      body: JSON.stringify(nextConfig),
      signal: AbortSignal.timeout(15_000),
    });
    const rawText = await resp.text();
    let parsed = null;
    try {
      parsed = rawText ? JSON.parse(rawText) : null;
    } catch {
      parsed = null;
    }
    if (!resp.ok) {
      return {
        ok: false,
        error: parseGsbErrorMessage(
          parsed,
          rawText,
          `HTTP ${resp.status} ao atualizar configuração no GSB`
        ),
      };
    }
    const updatedConfig =
      parsed?.config && typeof parsed.config === "object"
        ? parsed.config
        : parsed && typeof parsed === "object"
          ? parsed
          : nextConfig;
    return {
      ok: true,
      config: updatedConfig,
      rotateCursor: parsed?.rotateCursor || null,
      accountStrategy:
        parsed?.config?.accountStrategy ||
        parsed?.accountStrategy ||
        nextConfig.accountStrategy ||
        null,
    };
  } catch (err) {
    return { ok: false, error: err?.message || "Falha ao atualizar configuração no GSB" };
  }
}

export function createGsbProcessManager(onChange = () => {}) {
  let active = null;
  const maxLines = 300;
  const state = {
    running: false,
    status: "idle",
    scriptPath: "~/gemini-stealth-bridge/start.sh",
    port: "20133",
    wslPid: null,
    startedAtMs: null,
    exitCode: null,
    lines: [],
  };

  function pushText(stream, text) {
    const raw = String(text || "").replace(/\r/g, "");
    for (const ln of raw.split("\n")) {
      if (!ln) continue;
      state.lines.push({ stream, text: ln, ts: Date.now() });
    }
    if (state.lines.length > maxLines) {
      state.lines = state.lines.slice(-maxLines);
    }
  }

  function snapshot() {
    return {
      ...state,
      lines: [...state.lines],
    };
  }

  return {
    getState: snapshot,
    async start({ dataDir, baseUrl, scriptPath, restart = false } = {}) {
      if (active && active.running) {
        if (!restart) return { ok: true, alreadyRunning: true, state: snapshot() };
        const prev = active;
        active = null;
        await prev.stop().catch(() => {});
      }
      state.running = true;
      state.status = "starting";
      state.wslPid = null;
      state.startedAtMs = Date.now();
      state.exitCode = null;
      if (scriptPath) state.scriptPath = scriptPath;
      pushText("system", `[hermes] iniciando GSB (${state.scriptPath})...`);
      onChange(snapshot());

      const session = startGsbTerminalViaWsl(dataDir, { baseUrl, scriptPath }, (evt) => {
        if (evt.type === "meta") {
          state.wslPid = evt.wslPid ?? null;
          state.scriptPath = evt.scriptPath || state.scriptPath;
          state.port = evt.port || state.port;
          state.status = "running";
          onChange(snapshot());
        } else if (evt.type === "output") {
          if (state.status === "starting") state.status = "running";
          pushText(evt.stream, evt.data);
          onChange(snapshot());
        } else if (evt.type === "exit") {
          if (active === session) active = null;
          state.running = false;
          state.exitCode = evt.code;
          state.status =
            evt.code === 0 || evt.code === 130 || evt.code === 143 ? "exited" : "error";
          pushText("system", `[hermes] GSB finalizado (código ${evt.code ?? "?"}).`);
          onChange(snapshot());
        }
      });

      active = session;
      state.port = session.port || state.port;
      return { ok: true, alreadyRunning: false, state: snapshot() };
    },
    async stop() {
      if (!active) {
        state.running = false;
        return { ok: true, stopped: false, state: snapshot() };
      }
      const prev = active;
      active = null;
      await prev.stop().catch(() => {});
      state.running = false;
      onChange(snapshot());
      return { ok: true, stopped: true, state: snapshot() };
    },
    clearLogs() {
      state.lines = [];
      onChange(snapshot());
    },
  };
}
