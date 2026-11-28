import { formatAge, formatBucketPct, formatBytes, formatMemMb } from "../../format.js";
import {
  BG,
  BOLD,
  FG,
  RESET,
  clip,
  composeRow,
  pad,
  progressBar,
  sectionTitle,
  severityColor,
} from "../ansi.js";

export function renderAgentsView(state, width, height) {
  const lines = [];
  const nowMs = Date.now();
  const ob = state.openbotState;
  const obLogs = state.openbotLogs;
  const cfg = state.config.openbot;
  const mode = state.pctMode || "used";

  const vm = ob.vm;
  const svc = ob.service;
  const host = ob.host;

  const vmBadge = ob.vmBusy
    ? `${FG.yellow}${BOLD}OPERANDO...${RESET}`
    : vm?.running
      ? `${FG.green}${BOLD}● RUNNING${RESET}`
      : vm?.deallocated
        ? `${FG.yellow}○ DESALOCADA${RESET}`
        : ob.sshReachable
          ? `${FG.green}${BOLD}● ONLINE (SSH)${RESET}`
          : `${FG.muted}○ desconhecido${RESET}`;

  const svcBadge = ob.serviceBusy
    ? `${FG.yellow}${BOLD}OPERANDO...${RESET}`
    : svc?.running
      ? `${FG.green}${BOLD}● ACTIVE${RESET}${svc.pid ? ` ${FG.muted}(pid ${svc.pid})${RESET}` : ""}`
      : svc
        ? `${FG.red}${BOLD}✖ ${svc.activeState}${RESET}`
        : `${FG.muted}—${RESET}`;

  lines.push(
    sectionTitle(
      `AGENTES / OPENBOT (${ob.server?.name || cfg.vmName})`,
      ob.fetchedAtMs ? `att ${formatAge(ob.fetchedAtMs, nowMs)}` : "não consultado",
      width
    )
  );

  lines.push(
    clip(
      ` ${FG.muted}VM Azure:${RESET} ${vmBadge} ${FG.muted}(${cfg.vmName} @ ${cfg.sshHost})${RESET}` +
        `   ${FG.muted}openbot.service:${RESET} ${svcBadge}`,
      width
    )
  );

  if (host) {
    const memUsed =
      host.memTotalMb && host.memAvailMb !== null
        ? `${formatMemMb(host.memTotalMb - host.memAvailMb)}/${formatMemMb(host.memTotalMb)}`
        : "—";
    const svcMem = svc?.memoryBytes ? ` · svc ${formatBytes(svc.memoryBytes)}` : "";
    lines.push(
      clip(
        ` ${FG.muted}Host:${RESET} ${FG.white}${host.hostname || "—"}${RESET}` +
          `   ${FG.muted}RAM:${RESET} ${FG.cyan}${memUsed}${svcMem}${RESET}` +
          `   ${FG.muted}Disco:${RESET} ${FG.white}${host.diskUsedPct || "—"} (livre ${host.diskAvail || "—"})${RESET}` +
          (host.uptimeText ? `   ${FG.muted}${host.uptimeText}${RESET}` : ""),
        width
      )
    );
  }

  if (ob.loading) {
    lines.push(` ${FG.yellow}Consultando Azure VM + SSH na VPS...${RESET}`);
  }
  if (ob.vmError) {
    lines.push(clip(` ${FG.yellow}⚠ Azure CLI: ${ob.vmError}${RESET}`, width));
  }
  if (ob.sshError) {
    lines.push(clip(` ${FG.red}⚠ SSH: ${ob.sshError}${RESET}`, width));
  }

  // If logs drawer is open, dedicate the lower area to journalctl logs
  if (state.openbotShowLogs) {
    lines.push(
      sectionTitle(
        "LOGS OPENBOT (journalctl -u openbot)",
        `[g] fechar logs · [L] recarregar logs · ↑/↓ rolar`,
        width
      )
    );
    if (obLogs.loading) {
      lines.push(` ${FG.yellow}Buscando logs via SSH...${RESET}`);
      return lines;
    }
    if (obLogs.error) {
      lines.push(clip(` ${FG.red}⚠ ${obLogs.error}${RESET}`, width));
      return lines;
    }
    const rawLines = String(obLogs.logs || "")
      .split(/\r?\n/)
      .filter(Boolean);
    if (rawLines.length === 0) {
      lines.push(` ${FG.muted}(nenhum log carregado — pressione [L] para buscar)${RESET}`);
      return lines;
    }
    const avail = Math.max(4, height - lines.length - 1);
    const maxOffset = Math.max(0, rawLines.length - avail);
    const offset = Math.max(0, Math.min(state.openbotLogScroll ?? maxOffset, maxOffset));
    for (const ln of rawLines.slice(offset, offset + avail)) {
      const col = /error|fail|panic|exception/i.test(ln)
        ? FG.red
        : /warn/i.test(ln)
          ? FG.yellow
          : FG.text;
      lines.push(clip(` ${col}${ln}${RESET}`, width));
    }
    return lines;
  }

  // Connected accounts on VPS (with fallback to local aswap cache by email)
  const localByEmail = new Map();
  for (const a of state.agyPayload?.accounts || []) {
    if (a.email && a.groups?.length) {
      localByEmail.set(a.email.toLowerCase(), a);
    }
  }
  const connected = (ob.connectedAccounts || []).map((acc) => {
    const emailKey = String(acc.email || "").toLowerCase();
    const localMatch = emailKey ? localByEmail.get(emailKey) : null;
    if ((!acc.groups || acc.groups.length === 0) && localMatch) {
      return {
        ...acc,
        groups: localMatch.groups,
        plan: acc.plan || localMatch.plan,
        quotaSource: "aswap local",
      };
    }
    return acc;
  });

  if (connected.length > 0) {
    lines.push(sectionTitle(`CONTAS CONECTADAS NA VPS (${connected.length})`, "", width));
    for (const acc of connected.slice(0, 5)) {
      const who = acc.email || acc.id;
      const src = acc.quotaSource ? `${FG.muted}[${acc.quotaSource}]${RESET}` : "";
      const bList = (acc.groups || [])
        .flatMap((g) => g.buckets || [])
        .slice(0, 2)
        .map(
          (b) =>
            `${FG.muted}${b.label}:${RESET} ${progressBar(b.usedPct, 8, mode)} ${severityColor(b.usedPct)}${formatBucketPct(b, mode)}${RESET}`
        )
        .join("  ");
      lines.push(
        clip(
          ` ${FG.cyan}${pad(who, 28)}${RESET} ${FG.muted}${pad(acc.provider || "", 18)}${RESET} ${bList || (acc.quotaError ? `${FG.red}${acc.quotaError}${RESET}` : `${FG.dim}sem cota${RESET}`)} ${src}`,
          width
        )
      );
    }
  }

  // Agents list
  const agents = Array.isArray(ob.agents) ? ob.agents : [];
  const activeAgents = agents.filter((a) => a.enabled !== false).length;
  lines.push(
    sectionTitle(
      `AGENTES OPENBOT (${activeAgents}/${agents.length} ativos)`,
      `[r] atualizar [S/X] VM [u/p/k] svc [g] logs`,
      width
    )
  );

  const selectedIdx = Math.max(0, Math.min(state.agentsSelectedIdx || 0, Math.max(0, agents.length - 1)));
  const selected = agents[selectedIdx] || null;
  const detailLines = [];
  if (selected) {
    detailLines.push(
      sectionTitle(`DETALHE AGENTE · ${selected.name}`, selected.source || "", width)
    );
    if (selected.description) {
      detailLines.push(clip(` ${FG.text}${selected.description}${RESET}`, width));
    }
    const meta = [
      selected.model ? `modelo: ${selected.model}` : null,
      selected.provider ? `provider: ${selected.provider}` : null,
      selected.workspace ? `workspace: ${selected.workspace}` : null,
      selected.schedule ? `rotina: ${selected.schedule}` : null,
    ]
      .filter(Boolean)
      .join("  ·  ");
    if (meta) detailLines.push(clip(` ${FG.muted}${meta}${RESET}`, width));
  }

  const availList = Math.max(3, height - lines.length - detailLines.length - 1);
  const startIdx = Math.max(
    0,
    Math.min(selectedIdx - Math.floor(availList / 2), Math.max(0, agents.length - availList))
  );
  const visible = agents.slice(startIdx, startIdx + availList);

  if (visible.length === 0) {
    lines.push(
      ` ${FG.muted}${ob.fetchedAtMs ? "Nenhum agente encontrado na VPS." : "Pressione [r] para consultar a VPS OpenBot."}${RESET}`
    );
  } else {
    const nameW = Math.max(16, Math.min(30, width - 48));
    for (let i = 0; i < visible.length; i++) {
      const ag = visible[i];
      const realIdx = startIdx + i;
      const isSel = realIdx === selectedIdx;
      const stBadge =
        ag.enabled !== false
          ? `${FG.green}${BOLD}ATIVO  ${RESET}`
          : `${FG.yellow}PAUSADO${RESET}`;
      const right = `${FG.cyan}${ag.model || "—"}${RESET} ${FG.muted}${ag.provider || ""}${RESET}`;
      const row = composeRow(
        `${isSel ? "▸" : " "} ${pad(ag.name, nameW)} ${stBadge} ${FG.muted}${ag.schedule || ""}${RESET}`,
        right,
        width
      );
      lines.push(isSel ? `${BG.selected}${pad(row, width)}${RESET}` : row);
    }
  }

  lines.push(...detailLines);
  return lines;
}
