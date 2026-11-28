import readline from "node:readline";
import { execSync } from "node:child_process";
import { loadConfig, saveConfig } from "../config.js";
import { hasAccountAuthIssue } from "../format.js";
import { KNOWN_MODEL_DISPLAY, readAgyModelState, writeAgyModelSettings } from "../services/agyModel.js";
import { readAswapData } from "../services/aswapStore.js";
import {
  addGsbAccount,
  browserLoginGsbAccount,
  createGsbProcessManager,
  fetchGsbUsage,
  removeGsbAccount,
  updateGsbConfig,
} from "../services/gsbService.js";
import {
  fetchOpenBotFullState,
  fetchOpenBotLogs,
  runAzureVmAction,
  runOpenBotServiceAction,
} from "../services/openbotService.js";
import {
  addCurrentViaWsl,
  getAswapSettingsViaWsl,
  getAswapStatusViaWsl,
  refreshViaWsl,
  removeAccountViaWsl,
  setAswapSettingViaWsl,
  startOAuthAddViaWsl,
  unsetAswapSettingViaWsl,
} from "../services/wslBridge.js";
import {
  BG,
  BOLD,
  FG,
  RESET,
  SCREEN,
  clip,
  composeRow,
  hr,
  pad,
} from "./ansi.js";
import { filterAgyAccounts, renderAgyView } from "./views/agyView.js";
import { renderAgentsView } from "./views/agentsView.js";
import { buildConfigItems, renderConfigView } from "./views/configView.js";
import { renderGsbView } from "./views/gsbView.js";

const TABS = [
  { id: "agy", key: "1", label: "AGY (aswap)" },
  { id: "gsb", key: "2", label: "Gemini Web (GSB)" },
  { id: "agents", key: "3", label: "Agentes (VPS)" },
  { id: "config", key: "4", label: "Configs" },
];

const MODEL_CHOICES = [
  { value: "", label: "(Padrão automático do agy)" },
  ...Object.entries(KNOWN_MODEL_DISPLAY).map(([slug, display]) => ({
    value: slug,
    label: `${display} [${slug}]`,
  })),
];

export async function startInteractiveTui() {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    console.error("Hermes TUI requer um terminal interativo (TTY). Use `hermes status` para saída direta.");
    process.exitCode = 1;
    return;
  }

  const config = loadConfig();
  let lastKnownStatus = null;
  let activeOAuth = null;
  let autoReloadTimer = null;
  let tickTimer = null;
  let noticeTimer = null;
  let cleaningUp = false;

  const state = {
    config,
    activeTab: "agy",
    pctMode: "used", // used | remaining
    busy: false,
    busyText: "",
    notice: null, // { type: 'ok' | 'warn' | 'error' | 'info', text }
    modal: null, // null | { kind: 'input' | 'confirm' | 'select' | 'help' | 'oauth', ... }

    // AGY tab
    agyPayload: null,
    agyWinFilter: "all", // all | 5h | 7d
    agyShowBreakdown: false,
    agyFilter: "all", // all | available | used
    agyQuery: "",
    agySelectedIdx: 0,

    // GSB tab
    gsbState: {
      loading: false,
      ok: null,
      error: null,
      quotas: [],
      accounts: [],
      sessions: [],
      rotateCursor: null,
      accountStrategy: null,
      gsbConfig: null,
      updatedAtMs: null,
    },
    gsbProc: {
      running: false,
      status: "idle",
      scriptPath: config.gsb.scriptPath,
      port: "20133",
      wslPid: null,
      lines: [],
    },
    gsbSelectedIdx: 0,
    gsbShowLogs: false,

    // OpenBot / Agents tab
    openbotState: {
      loading: false,
      vmBusy: false,
      serviceBusy: false,
      ok: null,
      vm: null,
      vmError: null,
      sshReachable: false,
      sshError: null,
      service: null,
      host: null,
      server: { name: "VPS Azure OpenBot", panelUrl: config.openbot.panelUrl },
      agents: [],
      connectedAccounts: [],
      fetchedAtMs: null,
    },
    openbotLogs: {
      loading: false,
      logs: "",
      error: null,
      fetchedAtMs: null,
    },
    agentsSelectedIdx: 0,
    openbotShowLogs: false,
    openbotLogScroll: null,

    // Config tab
    aswapSettings: { loading: false, error: null, settings: null },
    configSelectedIdx: 0,
  };

  const gsbProcMgr = createGsbProcessManager((snap) => {
    state.gsbProc = snap;
    render();
  });
  state.gsbProc = gsbProcMgr.getState();

  function setNotice(type, text, durationMs = 6000) {
    if (noticeTimer) clearTimeout(noticeTimer);
    state.notice = { type, text };
    render();
    if (durationMs > 0) {
      noticeTimer = setTimeout(() => {
        state.notice = null;
        render();
      }, durationMs);
    }
  }

  function setBusy(busy, text = "") {
    state.busy = busy;
    state.busyText = text;
    render();
  }

  async function loadAgy({ includeStatus = true } = {}) {
    if (includeStatus) {
      const st = await getAswapStatusViaWsl(state.config.dataDir).catch(() => null);
      if (st) lastKnownStatus = st;
    }
    state.agyPayload = readAswapData(state.config.dataDir, lastKnownStatus);
    render();
  }

  async function refreshAgy(slot = null) {
    if (state.busy) return;
    setBusy(true, slot ? `Atualizando cota do slot #${slot}...` : "Atualizando todas as cotas (agy /usage)...");
    try {
      const res = await refreshViaWsl(state.config.dataDir, slot);
      await loadAgy({ includeStatus: true });
      if (res.ok) {
        const extra = slot
          ? `slot #${slot}`
          : typeof res.updated === "number"
            ? `${res.updated}/${res.total} contas`
            : "concluído";
        const warn = res.failed > 0 ? ` · ${res.failed} falha(s)` : "";
        setNotice(res.failed > 0 ? "warn" : "ok", `Cotas atualizadas (${extra}${warn}).`);
      } else {
        setNotice("error", res.error || "Falha ao atualizar cotas.");
      }
    } finally {
      setBusy(false);
    }
  }

  async function loadGsb() {
    state.gsbState.loading = true;
    render();
    const res = await fetchGsbUsage({
      baseUrl: state.config.gsb.baseUrl,
      token: state.config.gsb.token,
    });
    if (res.ok) {
      state.gsbState = { ...res, loading: false };
    } else {
      state.gsbState = {
        ...state.gsbState,
        loading: false,
        ok: false,
        error: res.error || "Falha ao conectar ao GSB",
      };
    }
    render();
  }

  async function loadOpenBot() {
    state.openbotState.loading = true;
    render();
    const res = await fetchOpenBotFullState(state.config.dataDir, state.config.openbot, {
      includeVm: true,
      fetchQuotas: true,
    });
    state.openbotState = {
      ...state.openbotState,
      ...res,
      loading: false,
    };
    render();
  }

  async function loadOpenBotLogs() {
    state.openbotLogs.loading = true;
    render();
    const res = await fetchOpenBotLogs(state.config.dataDir, state.config.openbot, 120);
    state.openbotLogs = {
      loading: false,
      logs: res.logs || "",
      error: res.ok ? null : res.error || "Falha ao buscar logs",
      fetchedAtMs: Date.now(),
    };
    state.openbotLogScroll = null;
    render();
  }

  async function loadAswapSettings() {
    state.aswapSettings.loading = true;
    render();
    const res = await getAswapSettingsViaWsl(state.config.dataDir);
    state.aswapSettings = {
      loading: false,
      error: res.ok ? null : res.error,
      settings: res.ok ? res.settings : state.aswapSettings.settings,
    };
    render();
  }

  function resetAutoReload() {
    if (autoReloadTimer) {
      clearInterval(autoReloadTimer);
      autoReloadTimer = null;
    }
    const sec = Number(state.config.autoReloadSeconds) || 0;
    if (sec > 0) {
      autoReloadTimer = setInterval(() => {
        if (!state.busy && !state.modal) {
          state.agyPayload = readAswapData(state.config.dataDir, lastKnownStatus);
          render();
        }
      }, sec * 1000);
    }
  }

  function openInputModal({ title, prompt, initial = "", onSubmit }) {
    state.modal = {
      kind: "input",
      title,
      prompt,
      value: String(initial ?? ""),
      onSubmit,
    };
    render();
  }

  function openConfirmModal({ title, message, onConfirm }) {
    state.modal = {
      kind: "confirm",
      title,
      message,
      onConfirm,
    };
    render();
  }

  function openSelectModal({ title, options, selectedIdx = 0, onSelect }) {
    state.modal = {
      kind: "select",
      title,
      options,
      selectedIdx: Math.max(0, Math.min(selectedIdx, Math.max(0, options.length - 1))),
      onSelect,
    };
    render();
  }

  function openOAuthAddModal(alias = "") {
    if (activeOAuth) {
      activeOAuth.cancel();
      activeOAuth = null;
    }
    state.modal = {
      kind: "oauth",
      title: "ADICIONAR CONTA AGY (OAUTH ISOLADO)",
      status: "Iniciando agy para gerar link de login Google...",
      url: "",
      code: "",
      submitted: false,
    };
    render();

    activeOAuth = startOAuthAddViaWsl(state.config.dataDir, alias, async (evt) => {
      if (!state.modal || state.modal.kind !== "oauth") return;
      if (evt.event === "auth_url") {
        state.modal.url = evt.url || "";
        state.modal.status = `Abra a URL no navegador, conclua o login e cole o código abaixo (timeout ${evt.timeout_s || 60}s):`;
        render();
      } else if (evt.event === "status") {
        state.modal.status = evt.text || "Processando...";
        render();
      } else if (evt.event === "done") {
        activeOAuth = null;
        state.modal = null;
        await loadAgy({ includeStatus: true });
        if (evt.ok) {
          setNotice("ok", evt.message || "Conta adicionada ao aswap com sucesso!");
        } else {
          setNotice("error", evt.error || "Falha ao adicionar conta via OAuth.");
        }
      }
    });
  }

  function getSelectedAgyAccount() {
    const filtered = filterAgyAccounts(state.agyPayload?.accounts || [], {
      filter: state.agyFilter,
      query: state.agyQuery,
    });
    const idx = Math.max(0, Math.min(state.agySelectedIdx, Math.max(0, filtered.length - 1)));
    return filtered[idx] || null;
  }

  function renderHeader(width) {
    const accounts = state.agyPayload?.accounts || [];
    const agyCount = accounts.length;
    const gsbCount = (state.gsbState.accounts || []).length;
    const agCount = (state.openbotState.agents || []).length;

    const tabsStr = TABS.map((t) => {
      const count =
        t.id === "agy"
          ? ` (${agyCount})`
          : t.id === "gsb" && gsbCount > 0
            ? ` (${gsbCount})`
            : t.id === "agents" && agCount > 0
              ? ` (${agCount})`
              : "";
      const active = state.activeTab === t.id;
      return active
        ? `${BG.tabActive}${FG.white}${BOLD} [${t.key}] ${t.label}${count} ${RESET}`
        : `${BG.tabIdle}${FG.muted} [${t.key}] ${t.label}${count} ${RESET}`;
    }).join(" ");

    const brand = `${BOLD}${FG.purple}☠ HERMES CLI${RESET} ${FG.dim}v1.0${RESET}`;
    const right = state.busy
      ? `${BG.warn}${FG.white}${BOLD} ⟳ ${state.busyText || "Operando..."} ${RESET}`
      : `${FG.muted}[?] ajuda  [q] sair${RESET}`;

    return [
      `${BG.header}${pad(composeRow(` ${brand}  ${tabsStr}`, `${right} `, width), width)}${RESET}`,
      hr(width, "═", FG.violet),
    ];
  }

  function renderFooter(width) {
    const lines = [];
    if (state.notice) {
      const bg =
        state.notice.type === "error"
          ? BG.err
          : state.notice.type === "warn"
            ? BG.warn
            : state.notice.type === "ok"
              ? BG.ok
              : BG.header;
      const icon =
        state.notice.type === "error"
          ? "✖"
          : state.notice.type === "warn"
            ? "⚠"
            : state.notice.type === "ok"
              ? "✔"
              : "ℹ";
      lines.push(`${bg}${FG.white}${BOLD}${pad(` ${icon} ${state.notice.text}`, width)}${RESET}`);
    } else {
      lines.push(hr(width, "─", FG.dim));
    }

    let hints = "";
    if (state.activeTab === "agy") {
      hints =
        " [1-4] Abas  [↑/↓] Conta  [r] Att slot  [R] Att todas  [l] Reload  [M] Modelo  [a] +Conta  [d] Remover  [v] Verificar  [w] Janela  [m] Modo%  [b] Breakdown  [f] Filtro  [/] Busca";
    } else if (state.activeTab === "gsb") {
      hints =
        " [1-4] Abas  [↑/↓] Conta  [r] Att GSB  [s] Start/Restart GSB  [x] Stop GSB  [t] Terminal  [c] Limpar log  [a] +Conta  [d] Remover  [e] Estratégia  [m] Modo%";
    } else if (state.activeTab === "agents") {
      hints =
        " [1-4] Abas  [↑/↓] Agente/Scroll  [r] Att VPS  [S] Ligar VM  [X] Desalocar VM  [u] Restart svc  [p] Start svc  [k] Stop svc  [g] Logs  [L] Reload logs";
    } else {
      hints =
        " [1-4] Abas  [↑/↓] Item  [Enter] Editar/Alternar  [u] Resetar chave aswap  [r] Recarregar aswap config";
    }

    lines.push(`${BG.header}${FG.muted}${pad(hints, width)}${RESET}`);
    return lines;
  }

  function renderModal(width, height) {
    const m = state.modal;
    if (!m) return null;
    const boxW = Math.max(46, Math.min(width - 6, 86));
    const innerW = boxW - 4;
    const rows = [];
    rows.push(`${FG.purple}╭${"─".repeat(boxW - 2)}╮${RESET}`);
    rows.push(`${FG.purple}│${RESET} ${BOLD}${FG.white}${pad(m.title, innerW)}${RESET} ${FG.purple}│${RESET}`);
    rows.push(`${FG.purple}├${"─".repeat(boxW - 2)}┤${RESET}`);

    const pushLine = (txt) => {
      rows.push(`${FG.purple}│${RESET} ${pad(txt, innerW)} ${FG.purple}│${RESET}`);
    };

    if (m.kind === "input") {
      pushLine(`${FG.muted}${m.prompt}${RESET}`);
      pushLine("");
      pushLine(`${BG.panel}${FG.white}${pad(` > ${m.value}█`, innerW)}${RESET}`);
      pushLine("");
      pushLine(`${FG.muted}[Enter] confirmar   [Esc] cancelar${RESET}`);
    } else if (m.kind === "confirm") {
      for (const ln of String(m.message).split("\n")) {
        pushLine(`${FG.text}${ln}${RESET}`);
      }
      pushLine("");
      pushLine(`${FG.yellow}${BOLD}[y / Enter] Confirmar${RESET}    ${FG.muted}[n / Esc] Cancelar${RESET}`);
    } else if (m.kind === "select") {
      const maxOpts = Math.max(4, Math.min(14, height - 10));
      const start = Math.max(
        0,
        Math.min(m.selectedIdx - Math.floor(maxOpts / 2), Math.max(0, m.options.length - maxOpts))
      );
      const vis = m.options.slice(start, start + maxOpts);
      for (let i = 0; i < vis.length; i++) {
        const opt = vis[i];
        const isSel = start + i === m.selectedIdx;
        const txt = `${isSel ? "▸" : " "} ${opt.label}`;
        pushLine(isSel ? `${BG.selected}${FG.white}${BOLD}${pad(txt, innerW)}${RESET}` : `${FG.text}${txt}${RESET}`);
      }
      pushLine("");
      pushLine(`${FG.muted}[↑/↓] escolher   [Enter] aplicar   [Esc] cancelar${RESET}`);
    } else if (m.kind === "oauth") {
      pushLine(`${FG.cyan}${m.status}${RESET}`);
      if (m.url) {
        pushLine("");
        // Wrap URL across lines so user can copy it cleanly
        for (let i = 0; i < m.url.length; i += innerW) {
          pushLine(`${FG.yellow}${m.url.slice(i, i + innerW)}${RESET}`);
        }
        pushLine("");
        pushLine(`${FG.muted}Cole o código ou URL de callback:${RESET}`);
        pushLine(`${BG.panel}${FG.white}${pad(` > ${m.code}█`, innerW)}${RESET}`);
      }
      pushLine("");
      pushLine(`${FG.muted}[Enter] enviar código   [Esc] cancelar${RESET}`);
    } else if (m.kind === "help") {
      const helpLines = [
        `${BOLD}${FG.cyan}Navegação Global${RESET}`,
        "  1 / 2 / 3 / 4 ou Tab  — Trocar entre AGY, GSB, Agentes (VPS) e Configs",
        "  ↑ / ↓ ou j / k        — Navegar listas ou rolar logs",
        "  m                     — Alternar exibição entre Usado % e Restante %",
        "  q ou Ctrl+C           — Sair do Hermes CLI",
        "",
        `${BOLD}${FG.cyan}Aba AGY (antigravity-swap)${RESET}`,
        "  r / R / l             — Atualizar slot selecionado / todas as contas / ler disco",
        "  M                     — Trocar modelo do agy (sessão atual + padrão aswap)",
        "  a / d / v             — Adicionar conta (atual ou OAuth) / Remover / Verificar",
        "  w / b / f / /         — Janela (5h/7d) / Breakdown / Filtro / Buscar",
        "",
        `${BOLD}${FG.cyan}Aba Gemini Web (GSB)${RESET}`,
        "  r / s / x / t / c     — Atualizar / Start-Restart / Stop / Terminal / Limpar",
        "  a / d / e             — +Conta (browser-login ou cookie) / Remover / Estratégia",
        "",
        `${BOLD}${FG.cyan}Aba Agentes (OpenBot VPS)${RESET}`,
        "  r / g / L             — Atualizar VPS / Abrir-Fechar logs / Recarregar logs",
        "  S / X                 — Ligar VM Azure / Desalocar VM Azure",
        "  u / p / k             — systemctl restart / start / stop openbot.service",
        "",
        `${FG.muted}Pressione [Esc] ou [?] para fechar.${RESET}`,
      ];
      for (const ln of helpLines) pushLine(ln);
    }

    rows.push(`${FG.purple}╰${"─".repeat(boxW - 2)}╯${RESET}`);
    return { rows, boxW };
  }

  function render() {
    const width = Math.max(60, process.stdout.columns || 100);
    const height = Math.max(18, process.stdout.rows || 30);

    const header = renderHeader(width);
    const footer = renderFooter(width);
    const bodyHeight = Math.max(6, height - header.length - footer.length);

    let body = [];
    if (state.activeTab === "agy") {
      body = renderAgyView(state, width, bodyHeight);
    } else if (state.activeTab === "gsb") {
      body = renderGsbView(state, width, bodyHeight);
    } else if (state.activeTab === "agents") {
      body = renderAgentsView(state, width, bodyHeight);
    } else {
      body = renderConfigView(state, width, bodyHeight);
    }

    // Pad/clip body to exact bodyHeight so screen never jitters
    const normalizedBody = [];
    for (let i = 0; i < bodyHeight; i++) {
      normalizedBody.push(i < body.length ? pad(body[i], width) : " ".repeat(width));
    }

    // Overlay modal if active
    const modalBox = renderModal(width, height);
    if (modalBox) {
      const startRow = Math.max(0, Math.floor((bodyHeight - modalBox.rows.length) / 2));
      const padLeft = Math.max(0, Math.floor((width - modalBox.boxW) / 2));
      for (let i = 0; i < modalBox.rows.length; i++) {
        const target = startRow + i;
        if (target >= 0 && target < normalizedBody.length) {
          normalizedBody[target] = pad(" ".repeat(padLeft) + modalBox.rows[i], width);
        }
      }
    }

    const frame = [...header, ...normalizedBody, ...footer].map((ln) => `${SCREEN.clearLine}${ln}`).join("\n");
    process.stdout.write(`${SCREEN.home}${frame}`);
  }

  async function handleModalKey(str, key) {
    const m = state.modal;
    if (!m) return;

    if (m.kind === "help") {
      if (key.name === "escape" || str === "?" || key.name === "return" || str === "q") {
        state.modal = null;
        render();
      }
      return;
    }

    if (m.kind === "confirm") {
      if (key.name === "escape" || str === "n" || str === "N") {
        state.modal = null;
        render();
      } else if (str === "y" || str === "Y" || key.name === "return") {
        const fn = m.onConfirm;
        state.modal = null;
        render();
        if (fn) await fn();
      }
      return;
    }

    if (m.kind === "select") {
      if (key.name === "escape") {
        state.modal = null;
        render();
      } else if (key.name === "up" || str === "k") {
        m.selectedIdx = Math.max(0, m.selectedIdx - 1);
        render();
      } else if (key.name === "down" || str === "j") {
        m.selectedIdx = Math.min(m.options.length - 1, m.selectedIdx + 1);
        render();
      } else if (key.name === "return") {
        const chosen = m.options[m.selectedIdx];
        const fn = m.onSelect;
        state.modal = null;
        render();
        if (fn && chosen) await fn(chosen);
      }
      return;
    }

    if (m.kind === "input") {
      if (key.name === "escape") {
        state.modal = null;
        render();
      } else if (key.name === "return") {
        const val = m.value;
        const fn = m.onSubmit;
        state.modal = null;
        render();
        if (fn) await fn(val);
      } else if (key.name === "backspace") {
        m.value = m.value.slice(0, -1);
        render();
      } else if (str && !key.ctrl && !key.meta) {
        m.value += str;
        render();
      }
      return;
    }

    if (m.kind === "oauth") {
      if (key.name === "escape") {
        if (activeOAuth) {
          activeOAuth.cancel();
          activeOAuth = null;
        }
        state.modal = null;
        setNotice("info", "Fluxo OAuth cancelado.");
      } else if (key.name === "return") {
        if (activeOAuth && m.code.trim()) {
          m.submitted = true;
          m.status = "Enviando código ao agy...";
          activeOAuth.submitCode(m.code.trim());
          render();
        }
      } else if (key.name === "backspace") {
        m.code = m.code.slice(0, -1);
        render();
      } else if (str && !key.ctrl && !key.meta) {
        m.code += str;
        render();
      }
    }
  }

  async function switchTab(tabId) {
    state.activeTab = tabId;
    render();
    if (tabId === "agy") {
      await loadAgy({ includeStatus: false });
    } else if (tabId === "gsb") {
      if (!state.gsbState.updatedAtMs && !state.gsbState.loading) {
        await loadGsb();
      }
    } else if (tabId === "agents") {
      if (!state.openbotState.fetchedAtMs && !state.openbotState.loading) {
        await loadOpenBot();
      }
    } else if (tabId === "config") {
      if (!state.aswapSettings.settings && !state.aswapSettings.loading) {
        await loadAswapSettings();
      }
    }
  }

  async function handleAgyKey(str, key) {
    const filtered = filterAgyAccounts(state.agyPayload?.accounts || [], {
      filter: state.agyFilter,
      query: state.agyQuery,
    });
    if (key.name === "up" || str === "k") {
      state.agySelectedIdx = Math.max(0, state.agySelectedIdx - 1);
      render();
      return;
    }
    if (key.name === "down" || str === "j") {
      state.agySelectedIdx = Math.min(Math.max(0, filtered.length - 1), state.agySelectedIdx + 1);
      render();
      return;
    }
    if (str === "w") {
      const order = ["all", "5h", "7d"];
      state.agyWinFilter = order[(order.indexOf(state.agyWinFilter) + 1) % order.length];
      render();
      return;
    }
    if (str === "b") {
      state.agyShowBreakdown = !state.agyShowBreakdown;
      render();
      return;
    }
    if (str === "f") {
      const order = ["all", "available", "used"];
      state.agyFilter = order[(order.indexOf(state.agyFilter) + 1) % order.length];
      state.agySelectedIdx = 0;
      render();
      return;
    }
    if (str === "/") {
      openInputModal({
        title: "FILTRAR CONTAS AGY",
        prompt: "Digite email, alias, plano (pro/ultra) ou #slot (vazio limpa):",
        initial: state.agyQuery,
        onSubmit: (val) => {
          state.agyQuery = val.trim();
          state.agySelectedIdx = 0;
          render();
        },
      });
      return;
    }
    if (str === "l") {
      await loadAgy({ includeStatus: true });
      setNotice("info", "Arquivos locais do antigravity-swap recarregados.");
      return;
    }
    if (str === "r") {
      const sel = getSelectedAgyAccount();
      if (!sel) return;
      await refreshAgy(sel.slot);
      return;
    }
    if (str === "R") {
      await refreshAgy(null);
      return;
    }
    if (str === "M") {
      const curModel = state.agyPayload?.agyModel?.modelId || "";
      const initIdx = Math.max(0, MODEL_CHOICES.findIndex((c) => c.value === curModel));
      openSelectModal({
        title: "ESCOLHER MODELO DO AGY (atual + padrão aswap)",
        options: MODEL_CHOICES,
        selectedIdx: initIdx,
        onSelect: async (chosen) => {
          const slot = state.agyPayload?.primaryActiveSlot ?? null;
          const res = writeAgyModelSettings(state.config.dataDir, {
            model: chosen.value,
            scope: "both",
            slot,
          });
          await loadAgy({ includeStatus: false });
          if (res.ok) {
            setNotice("ok", `Modelo ajustado para: ${chosen.label}`);
          } else {
            setNotice("error", res.error || "Falha ao alterar modelo.");
          }
        },
      });
      return;
    }
    if (str === "a") {
      openSelectModal({
        title: "ADICIONAR CONTA AO ASWAP",
        options: [
          { value: "oauth", label: "Login Google isolado (OAuth sem alterar conta ativa)" },
          { value: "current", label: "Salvar conta já logada no agy (`aswap add`)" },
        ],
        onSelect: (chosen) => {
          openInputModal({
            title: "ALIAS DA CONTA (OPCIONAL)",
            prompt: "Informe um apelido curto ou deixe em branco:",
            initial: "",
            onSubmit: async (alias) => {
              if (chosen.value === "oauth") {
                openOAuthAddModal(alias.trim());
              } else {
                setBusy(true, "Salvando conta ativa via aswap add...");
                try {
                  const res = await addCurrentViaWsl(state.config.dataDir, alias.trim());
                  await loadAgy({ includeStatus: true });
                  if (res.ok) setNotice("ok", res.message || "Conta adicionada!");
                  else setNotice("error", res.error || "Falha ao executar aswap add.");
                } finally {
                  setBusy(false);
                }
              }
            },
          });
        },
      });
      return;
    }
    if (str === "d") {
      const sel = getSelectedAgyAccount();
      if (!sel) return;
      openConfirmModal({
        title: "REMOVER CONTA DO ASWAP",
        message: `Remover conta #${sel.slot} (${sel.email}) do aswap?\nO login ativo do agy não será apagado.`,
        onConfirm: async () => {
          setBusy(true, `Removendo conta #${sel.slot}...`);
          try {
            const res = await removeAccountViaWsl(state.config.dataDir, sel.slot);
            await loadAgy({ includeStatus: true });
            if (res.ok) {
              state.agySelectedIdx = Math.max(0, state.agySelectedIdx - 1);
              setNotice("ok", res.message || `Conta #${sel.slot} removida.`);
            } else {
              setNotice("error", res.error || "Falha ao remover conta.");
            }
          } finally {
            setBusy(false);
          }
        },
      });
      return;
    }
    if (str === "v") {
      const sel = getSelectedAgyAccount();
      if (!sel) return;
      await refreshAgy(sel.slot);
      const updated = (state.agyPayload?.accounts || []).find((a) => a.slot === sel.slot);
      if (updated?.usageStatus === "ok") {
        setNotice("ok", `Conta #${sel.slot} verificada e operacional!`);
      } else if (updated?.verificationUrl) {
        setNotice("warn", `Verificação necessária: ${updated.verificationUrl}`, 15000);
      } else if (updated && hasAccountAuthIssue(updated)) {
        setNotice("warn", `Conta #${sel.slot} precisa ser reautenticada ([a]).`);
      }
    }
  }

  async function handleGsbKey(str, key) {
    const accounts = state.gsbState.accounts || [];
    if (key.name === "up" || str === "k") {
      state.gsbSelectedIdx = Math.max(0, state.gsbSelectedIdx - 1);
      render();
      return;
    }
    if (key.name === "down" || str === "j") {
      state.gsbSelectedIdx = Math.min(Math.max(0, accounts.length - 1), state.gsbSelectedIdx + 1);
      render();
      return;
    }
    if (str === "r") {
      await loadGsb();
      setNotice(state.gsbState.ok ? "ok" : "error", state.gsbState.ok ? "Cotas do GSB atualizadas." : state.gsbState.error);
      return;
    }
    if (str === "t") {
      state.gsbShowLogs = !state.gsbShowLogs;
      render();
      return;
    }
    if (str === "c") {
      gsbProcMgr.clearLogs();
      setNotice("info", "Saída do terminal GSB limpa.");
      return;
    }
    if (str === "s") {
      state.gsbShowLogs = true;
      const restart = Boolean(state.gsbProc.running);
      const res = await gsbProcMgr.start({
        dataDir: state.config.dataDir,
        baseUrl: state.config.gsb.baseUrl,
        scriptPath: state.config.gsb.scriptPath,
        restart,
      });
      setNotice("info", restart ? "Reiniciando processo GSB..." : res.alreadyRunning ? "GSB já rodando." : "Iniciando processo GSB...");
      setTimeout(() => loadGsb(), 2500);
      return;
    }
    if (str === "x") {
      await gsbProcMgr.stop();
      setNotice("info", "Processo GSB encerrado.");
      setTimeout(() => loadGsb(), 800);
      return;
    }
    if (str === "e") {
      const choices = ["rotate", "sticky", "least-used", "round-robin"];
      openSelectModal({
        title: "ESTRATÉGIA DE CONTAS GSB",
        options: choices.map((c) => ({ value: c, label: c })),
        onSelect: async (chosen) => {
          const res = await updateGsbConfig({
            config: { accountStrategy: chosen.value },
            baseUrl: state.config.gsb.baseUrl,
            token: state.config.gsb.token,
          });
          if (res.ok) {
            setNotice("ok", `Estratégia GSB atualizada para '${chosen.value}'.`);
            await loadGsb();
          } else {
            setNotice("error", res.error || "Falha ao atualizar estratégia GSB.");
          }
        },
      });
      return;
    }
    if (str === "a") {
      openSelectModal({
        title: "ADICIONAR CONTA NO GSB",
        options: [
          { value: "browser", label: "Login isolado via navegador do GSB (browser-login)" },
          { value: "clipboard", label: "Importar cookies do clipboard (JSON Cookie-Editor ou header)" },
          { value: "cookie", label: "Digitar/colar header Cookie (linha única)" },
        ],
        onSelect: (chosen) => {
          openInputModal({
            title: "ID / NOME DA CONTA GSB (OPCIONAL)",
            prompt: "Use letras/números/._- ou deixe vazio:",
            initial: "",
            onSubmit: async (name) => {
              if (chosen.value === "browser") {
                setBusy(true, "Aguardando browser-login no GSB (faça login na janela do navegador)...");
                try {
                  const res = await browserLoginGsbAccount({
                    name: name.trim(),
                    baseUrl: state.config.gsb.baseUrl,
                    token: state.config.gsb.token,
                  });
                  await loadGsb();
                  setNotice(res.ok ? "ok" : "error", res.ok ? res.message : res.error, 10000);
                } finally {
                  setBusy(false);
                }
              } else if (chosen.value === "clipboard") {
                let clipText = "";
                try {
                  const cmd =
                    process.platform === "darwin"
                      ? "pbpaste"
                      : process.platform === "win32"
                        ? "powershell -NoProfile -Command Get-Clipboard"
                        : "wl-paste 2>/dev/null || xclip -selection clipboard -o 2>/dev/null || xsel --clipboard --output 2>/dev/null";
                  clipText = execSync(cmd, { encoding: "utf8", timeout: 3000 }).trim();
                } catch {
                  clipText = "";
                }
                if (!clipText) {
                  setNotice("error", "Clipboard vazio ou indisponível. Copie o JSON/Cookie primeiro.");
                  return;
                }
                setBusy(true, "Importando cookies do clipboard no GSB...");
                try {
                  const res = await addGsbAccount({
                    name: name.trim(),
                    cookiePayload: clipText,
                    baseUrl: state.config.gsb.baseUrl,
                    token: state.config.gsb.token,
                  });
                  await loadGsb();
                  setNotice(res.ok ? "ok" : "error", res.ok ? res.message : res.error, 10000);
                } finally {
                  setBusy(false);
                }
              } else {
                openInputModal({
                  title: "COOKIE PAYLOAD DO GSB",
                  prompt: "Cole o header Cookie em linha única:",
                  initial: "",
                  onSubmit: async (cookiePayload) => {
                    setBusy(true, "Importando conta no GSB...");
                    try {
                      const res = await addGsbAccount({
                        name: name.trim(),
                        cookiePayload,
                        baseUrl: state.config.gsb.baseUrl,
                        token: state.config.gsb.token,
                      });
                      await loadGsb();
                      setNotice(res.ok ? "ok" : "error", res.ok ? res.message : res.error, 10000);
                    } finally {
                      setBusy(false);
                    }
                  },
                });
              }
            },
          });
        },
      });
      return;
    }
    if (str === "d") {
      const sel = accounts[state.gsbSelectedIdx];
      if (!sel) return;
      openConfirmModal({
        title: "REMOVER CONTA GSB",
        message: `Remover conta "${sel.email || sel.id}" (${sel.id}) do GSB?`,
        onConfirm: async () => {
          setBusy(true, `Removendo ${sel.id} do GSB...`);
          try {
            const res = await removeGsbAccount({
              accountId: sel.id,
              baseUrl: state.config.gsb.baseUrl,
              token: state.config.gsb.token,
            });
            await loadGsb();
            setNotice(res.ok ? "ok" : "error", res.ok ? res.message : res.error);
          } finally {
            setBusy(false);
          }
        },
      });
    }
  }

  async function handleAgentsKey(str, key) {
    const agents = state.openbotState.agents || [];
    if (state.openbotShowLogs) {
      const rawLines = String(state.openbotLogs.logs || "").split(/\r?\n/).filter(Boolean);
      const maxScroll = Math.max(0, rawLines.length - 10);
      if (key.name === "up" || str === "k") {
        const cur = state.openbotLogScroll ?? maxScroll;
        state.openbotLogScroll = Math.max(0, cur - 3);
        render();
        return;
      }
      if (key.name === "down" || str === "j") {
        const cur = state.openbotLogScroll ?? maxScroll;
        state.openbotLogScroll = Math.min(maxScroll, cur + 3);
        render();
        return;
      }
    } else {
      if (key.name === "up" || str === "k") {
        state.agentsSelectedIdx = Math.max(0, state.agentsSelectedIdx - 1);
        render();
        return;
      }
      if (key.name === "down" || str === "j") {
        state.agentsSelectedIdx = Math.min(Math.max(0, agents.length - 1), state.agentsSelectedIdx + 1);
        render();
        return;
      }
    }

    if (str === "r") {
      await loadOpenBot();
      setNotice(
        state.openbotState.ok ? "ok" : "warn",
        state.openbotState.ok ? "Estado da VPS OpenBot atualizado." : "VPS indisponível ou desligada."
      );
      return;
    }
    if (str === "g") {
      state.openbotShowLogs = !state.openbotShowLogs;
      render();
      if (state.openbotShowLogs && !state.openbotLogs.fetchedAtMs) {
        await loadOpenBotLogs();
      }
      return;
    }
    if (str === "L") {
      state.openbotShowLogs = true;
      await loadOpenBotLogs();
      return;
    }
    if (str === "S" || str === "X") {
      const action = str === "S" ? "start" : "stop";
      openConfirmModal({
        title: action === "start" ? "LIGAR VM AZURE" : "DESALOCAR VM AZURE",
        message:
          action === "start"
            ? `Executar \`az vm start\` na VM ${state.config.openbot.vmName}?`
            : `Executar \`az vm deallocate\` na VM ${state.config.openbot.vmName}?\nIsso pausa a cobrança de compute e desliga o OpenBot.`,
        onConfirm: async () => {
          state.openbotState.vmBusy = true;
          setBusy(true, action === "start" ? "Ligando VM Azure..." : "Desalocando VM Azure...");
          try {
            const res = await runAzureVmAction(state.config.dataDir, action, state.config.openbot);
            setNotice(res.ok ? "ok" : "error", res.ok ? res.message : res.error);
            await loadOpenBot();
          } finally {
            state.openbotState.vmBusy = false;
            setBusy(false);
          }
        },
      });
      return;
    }
    if (str === "u" || str === "p" || str === "k") {
      if (state.openbotShowLogs && str === "k") return;
      const action = str === "u" ? "restart" : str === "p" ? "start" : "stop";
      openConfirmModal({
        title: `SYSTEMCTL ${action.toUpperCase()} OPENBOT`,
        message: `Executar \`sudo systemctl ${action} openbot\` via SSH em ${state.config.openbot.sshHost}?`,
        onConfirm: async () => {
          state.openbotState.serviceBusy = true;
          setBusy(true, `Executando systemctl ${action} openbot...`);
          try {
            const res = await runOpenBotServiceAction(state.config.dataDir, action, state.config.openbot);
            setNotice(res.ok ? "ok" : "error", res.ok ? res.message : res.error);
            await loadOpenBot();
          } finally {
            state.openbotState.serviceBusy = false;
            setBusy(false);
          }
        },
      });
    }
  }

  async function handleConfigKey(str, key) {
    const items = buildConfigItems(state);
    if (key.name === "up" || str === "k") {
      state.configSelectedIdx = Math.max(0, state.configSelectedIdx - 1);
      render();
      return;
    }
    if (key.name === "down" || str === "j") {
      state.configSelectedIdx = Math.min(items.length - 1, state.configSelectedIdx + 1);
      render();
      return;
    }
    if (str === "r") {
      await loadAswapSettings();
      setNotice("info", "Configurações do aswap recarregadas.");
      return;
    }

    const item = items[state.configSelectedIdx];
    if (!item) return;

    if (str === "u" && item.kind === "aswap") {
      setBusy(true, `Resetando ${item.key}...`);
      try {
        const res = await unsetAswapSettingViaWsl(state.config.dataDir, item.key);
        if (res.ok) {
          state.aswapSettings.settings = res.settings || state.aswapSettings.settings;
          setNotice("ok", `Chave ${item.key} restaurada para o padrão.`);
        } else {
          setNotice("error", res.error || `Falha ao resetar ${item.key}.`);
        }
      } finally {
        setBusy(false);
      }
      return;
    }

    if (key.name === "return") {
      if (item.kind === "local") {
        openInputModal({
          title: `EDITAR ${item.key}`,
          prompt: item.help,
          initial: item.value ?? "",
          onSubmit: async (val) => {
            const trimmed = val.trim();
            if (item.key === "dataDir") {
              state.config = saveConfig({ dataDir: trimmed });
              await loadAgy({ includeStatus: true });
            } else if (item.key === "autoReloadSeconds") {
              const num = Number(trimmed);
              if (!Number.isFinite(num) || num < 0) {
                setNotice("error", "Informe um número >= 0.");
                return;
              }
              state.config = saveConfig({ autoReloadSeconds: num });
              resetAutoReload();
            } else if (item.key.startsWith("gsb.")) {
              const field = item.key.slice(4);
              state.config = saveConfig({ gsb: { [field]: trimmed } });
            } else if (item.key.startsWith("openbot.")) {
              const field = item.key.slice(8);
              state.config = saveConfig({ openbot: { [field]: trimmed } });
            }
            setNotice("ok", `Salvo: ${item.key}`);
          },
        });
        return;
      }

      // aswap config key
      if (item.type === "bool") {
        const nextVal = !Boolean(item.value);
        setBusy(true, `Gravando ${item.key}=${nextVal}...`);
        try {
          const res = await setAswapSettingViaWsl(state.config.dataDir, item.key, nextVal);
          if (res.ok) {
            state.aswapSettings.settings = res.settings || state.aswapSettings.settings;
            setNotice("ok", `${item.key} = ${nextVal}`);
          } else {
            setNotice("error", res.error);
          }
        } finally {
          setBusy(false);
        }
      } else if (item.type === "choice") {
        const idx = Math.max(0, item.choices.indexOf(String(item.value || "")));
        openSelectModal({
          title: `ESCOLHER ${item.key}`,
          options: item.choices.map((c) => ({ value: c, label: c })),
          selectedIdx: idx,
          onSelect: async (chosen) => {
            setBusy(true, `Gravando ${item.key}=${chosen.value}...`);
            try {
              const res = await setAswapSettingViaWsl(state.config.dataDir, item.key, chosen.value);
              if (res.ok) {
                state.aswapSettings.settings = res.settings || state.aswapSettings.settings;
                setNotice("ok", `${item.key} = ${chosen.value}`);
              } else {
                setNotice("error", res.error);
              }
            } finally {
              setBusy(false);
            }
          },
        });
      } else {
        openInputModal({
          title: `EDITAR ${item.key}`,
          prompt: item.help,
          initial: item.value ?? "",
          onSubmit: async (val) => {
            setBusy(true, `Gravando ${item.key}...`);
            try {
              const res = await setAswapSettingViaWsl(state.config.dataDir, item.key, val.trim());
              if (res.ok) {
                state.aswapSettings.settings = res.settings || state.aswapSettings.settings;
                setNotice("ok", `${item.key} atualizado.`);
              } else {
                setNotice("error", res.error);
              }
            } finally {
              setBusy(false);
            }
          },
        });
      }
    }
  }

  async function shutdown() {
    if (cleaningUp) return;
    cleaningUp = true;
    if (autoReloadTimer) clearInterval(autoReloadTimer);
    if (tickTimer) clearInterval(tickTimer);
    if (noticeTimer) clearTimeout(noticeTimer);
    if (activeOAuth) {
      activeOAuth.cancel();
      activeOAuth = null;
    }
    await gsbProcMgr.stop().catch(() => {});
    process.stdin.removeListener("keypress", onKeypress);
    if (process.stdin.isTTY) {
      try {
        process.stdin.setRawMode(false);
      } catch {
        // ignore
      }
    }
    process.stdin.pause();
    process.stdout.write(`${SCREEN.showCursor}${SCREEN.leaveAlt}`);
  }

  async function onKeypress(str, key = {}) {
    if (key.ctrl && key.name === "c") {
      await shutdown();
      process.exit(0);
    }

    if (state.modal) {
      await handleModalKey(str, key);
      return;
    }

    if (str === "q") {
      await shutdown();
      process.exit(0);
    }
    if (str === "?") {
      state.modal = { kind: "help", title: "ATALHOS DO HERMES CLI" };
      render();
      return;
    }
    if (str === "m") {
      state.pctMode = state.pctMode === "used" ? "remaining" : "used";
      render();
      return;
    }
    if (str === "1" || str === "2" || str === "3" || str === "4") {
      await switchTab(TABS[Number(str) - 1].id);
      return;
    }
    if (key.name === "tab") {
      const idx = TABS.findIndex((t) => t.id === state.activeTab);
      const next = TABS[(idx + (key.shift ? TABS.length - 1 : 1)) % TABS.length];
      await switchTab(next.id);
      return;
    }

    if (state.activeTab === "agy") await handleAgyKey(str, key);
    else if (state.activeTab === "gsb") await handleGsbKey(str, key);
    else if (state.activeTab === "agents") await handleAgentsKey(str, key);
    else if (state.activeTab === "config") await handleConfigKey(str, key);
  }

  readline.emitKeypressEvents(process.stdin, { escapeCodeTimeout: 80 });
  process.stdin.setRawMode(true);
  process.stdin.resume();
  process.stdout.write(`${SCREEN.enterAlt}${SCREEN.hideCursor}${SCREEN.clearHome}`);

  process.stdin.on("keypress", onKeypress);
  process.stdout.on("resize", render);
  process.once("SIGTERM", async () => {
    await shutdown();
    process.exit(0);
  });

  render();
  resetAutoReload();

  // Keep relative countdowns & live agy model fresh every 5s
  tickTimer = setInterval(() => {
    if (!state.modal && state.agyPayload?.ok) {
      state.agyPayload.agyModel = readAgyModelState(
        state.config.dataDir,
        state.agyPayload.primaryActiveSlot
      );
      render();
    }
  }, 5000);

  // Initial background loads (AGY + GSB silently)
  await loadAgy({ includeStatus: true });
  loadGsb().catch(() => {});
}
