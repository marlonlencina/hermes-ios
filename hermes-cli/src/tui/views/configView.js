import { BG, BOLD, FG, RESET, clip, composeRow, pad, sectionTitle } from "../ansi.js";

export const ASWAP_CONFIG_SCHEMA = [
  { key: "autoswitch.threshold", label: "Auto-switch: limite (%)", type: "number", help: "% de uso para procurar outra conta (1-100)." },
  { key: "autoswitch.interval_seconds", label: "Auto-switch: intervalo (s)", type: "number", help: "Segundos entre checagens (>= 15)." },
  { key: "autoswitch.cooldown_seconds", label: "Auto-switch: cooldown (s)", type: "number", help: "Intervalo mínimo entre trocas (>= 0)." },
  { key: "autoswitch.hysteresis_pct", label: "Auto-switch: histerese (%)", type: "number", help: "Diferença mínima para evitar ping-pong (0-50)." },
  { key: "autoswitch.strategy", label: "Auto-switch: estratégia", type: "choice", choices: ["best", "consume-first"], help: "Estratégia do aswap auto." },
  { key: "autoswitch.pool", label: "Auto-switch: pool", type: "choice", choices: ["gemini", "3p", "all"], help: "Pool usado no aswap auto." },
  { key: "run.failover", label: "Failover no aswap run", type: "bool", help: "Reinicia agy na próxima conta ao bater cota." },
  { key: "failover.strategy", label: "Failover: estratégia", type: "choice", choices: ["best", "rotate", "next-available", "consume-first"], help: "Escolha da próxima conta." },
  { key: "failover.max_hops", label: "Failover: max hops", type: "number", help: "0 = tentar todas as contas." },
  { key: "failover.limit_fallback_hours", label: "Failover: hold padrão (h)", type: "number", help: "Horas de hold sem horário de reset." },
  { key: "failover.resume_prompt", label: "Failover: prompt de retomada", type: "text", help: "Mensagem ao retomar conversa." },
  { key: "switch.verify", label: "Verificar login no switch", type: "bool", help: "Executa agy models após switch." },
  { key: "usage.max_age_seconds", label: "Validade do cache de cota (s)", type: "number", help: "Segundos antes de considerar leitura antiga." },
  { key: "usage.renew", label: "Renovar tokens expirados", type: "bool", help: "Renova tokens sem gastar cota." },
  { key: "usage.renew_inactive", label: "Renovar contas inativas", type: "bool", help: "Alterna brevemente em plataformas single-login." },
  { key: "agy.path", label: "Caminho do binário agy", type: "text", help: "Vazio = detectar no PATH." },
];

export function buildConfigItems(state) {
  const cfg = state.config;
  const aswapSettings = state.aswapSettings?.settings || {};

  const hermesItems = [
    {
      section: "HERMES CLI",
      kind: "local",
      key: "dataDir",
      label: "Pasta antigravity-swap",
      type: "text",
      value: cfg.dataDir,
      help: "Diretório com accounts.json e usage/*.json.",
    },
    {
      section: "HERMES CLI",
      kind: "local",
      key: "autoReloadSeconds",
      label: "Auto-reload do disco (s)",
      type: "number",
      value: cfg.autoReloadSeconds,
      help: "Intervalo em segundos (0 desativa).",
    },
    {
      section: "GSB",
      kind: "local",
      key: "gsb.baseUrl",
      label: "GSB: URL da API",
      type: "text",
      value: cfg.gsb.baseUrl,
      help: "Endpoint local do gemini-stealth-bridge.",
    },
    {
      section: "GSB",
      kind: "local",
      key: "gsb.token",
      label: "GSB: Token / Admin Key",
      type: "text",
      value: cfg.gsb.token,
      help: "Bearer / X-GSB-Admin-Key.",
    },
    {
      section: "GSB",
      kind: "local",
      key: "gsb.scriptPath",
      label: "GSB: Caminho do start.sh",
      type: "text",
      value: cfg.gsb.scriptPath,
      help: "Script executado ao iniciar o GSB pelo Hermes.",
    },
    {
      section: "OPENBOT VPS",
      kind: "local",
      key: "openbot.vmName",
      label: "OpenBot: Nome da VM Azure",
      type: "text",
      value: cfg.openbot.vmName,
      help: "Usado pelo az vm show/start/deallocate.",
    },
    {
      section: "OPENBOT VPS",
      kind: "local",
      key: "openbot.resourceGroup",
      label: "OpenBot: Resource Group",
      type: "text",
      value: cfg.openbot.resourceGroup,
      help: "Grupo de recursos na Azure.",
    },
    {
      section: "OPENBOT VPS",
      kind: "local",
      key: "openbot.sshHost",
      label: "OpenBot: SSH Host/IP",
      type: "text",
      value: cfg.openbot.sshHost,
      help: "IP público ou hostname da VPS.",
    },
    {
      section: "OPENBOT VPS",
      kind: "local",
      key: "openbot.sshUser",
      label: "OpenBot: SSH User",
      type: "text",
      value: cfg.openbot.sshUser,
      help: "Usuário SSH na VPS.",
    },
    {
      section: "OPENBOT VPS",
      kind: "local",
      key: "openbot.sshKey",
      label: "OpenBot: Chave SSH",
      type: "text",
      value: cfg.openbot.sshKey,
      help: "Caminho da chave privada SSH.",
    },
  ];

  const aswapItems = ASWAP_CONFIG_SCHEMA.map((meta) => {
    const entry = aswapSettings[meta.key];
    return {
      section: "ASWAP CONFIG",
      kind: "aswap",
      ...meta,
      value: entry ? entry.value : undefined,
      isDefault: entry ? Boolean(entry.default) : true,
    };
  });

  return [...hermesItems, ...aswapItems];
}

export function renderConfigView(state, width, height) {
  const lines = [];
  const items = buildConfigItems(state);
  const selectedIdx = Math.max(0, Math.min(state.configSelectedIdx || 0, items.length - 1));
  const selected = items[selectedIdx];

  lines.push(
    sectionTitle(
      "CONFIGURAÇÕES (HERMES CLI + ASWAP)",
      `[Enter] editar/alternar  [u] resetar aswap  [r] recarregar`,
      width
    )
  );

  if (state.aswapSettings?.loading) {
    lines.push(` ${FG.yellow}Lendo chaves de \`aswap config --json\`...${RESET}`);
  } else if (state.aswapSettings?.error) {
    lines.push(clip(` ${FG.red}⚠ aswap config: ${state.aswapSettings.error}${RESET}`, width));
  }

  const avail = Math.max(5, height - lines.length - 4);
  const startIdx = Math.max(
    0,
    Math.min(selectedIdx - Math.floor(avail / 2), Math.max(0, items.length - avail))
  );
  const visible = items.slice(startIdx, startIdx + avail);

  const keyW = Math.max(24, Math.min(34, Math.floor(width * 0.42)));
  for (let i = 0; i < visible.length; i++) {
    const item = visible[i];
    const realIdx = startIdx + i;
    const isSel = realIdx === selectedIdx;
    const tag =
      item.kind === "aswap"
        ? `${FG.purple}aswap${RESET}`
        : item.section === "GSB"
          ? `${FG.cyan}gsb  ${RESET}`
          : item.section === "OPENBOT VPS"
            ? `${FG.orange}vps  ${RESET}`
            : `${FG.green}cli  ${RESET}`;

    let valStr;
    if (item.value === undefined || item.value === null || item.value === "") {
      valStr = `${FG.muted}(vazio/padrão)${RESET}`;
    } else if (typeof item.value === "boolean") {
      valStr = item.value ? `${FG.green}${BOLD}true${RESET}` : `${FG.red}false${RESET}`;
    } else {
      valStr = `${FG.white}${String(item.value)}${RESET}`;
    }

    const defMark = item.kind === "aswap" && !item.isDefault ? ` ${FG.yellow}*${RESET}` : "";
    const row = composeRow(
      `${isSel ? "▸" : " "} ${tag} ${pad(item.key, keyW)}`,
      `${valStr}${defMark}`,
      width
    );
    lines.push(isSel ? `${BG.selected}${pad(row, width)}${RESET}` : row);
  }

  if (selected) {
    lines.push(sectionTitle("AJUDA", selected.label, width));
    lines.push(clip(` ${FG.muted}${selected.help}${RESET}`, width));
  }

  return lines;
}
