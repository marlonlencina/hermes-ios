import { formatAge, formatPct, formatShortDuration } from "../../format.js";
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

function getAccountBuckets(acc, quotas) {
  if (Array.isArray(acc.quota) && acc.quota.length > 0) return acc.quota;
  const match = (quotas || []).find(
    (q) => (q.id && q.id === acc.id) || (q.email && q.email === acc.email)
  );
  return Array.isArray(match?.quota) ? match.quota : [];
}

export function renderGsbView(state, width, height) {
  const lines = [];
  const nowMs = Date.now();
  const gsb = state.gsbState;
  const proc = state.gsbProc;
  const mode = state.pctMode || "used";
  const gsbCfg = state.config.gsb;

  const procStatus = proc.running
    ? `${FG.green}${BOLD}● RODANDO${RESET}${proc.wslPid ? ` ${FG.muted}(pid ${proc.wslPid})${RESET}` : ""}`
    : `${FG.muted}○ parado (${proc.status})${RESET}`;

  lines.push(
    sectionTitle(
      "GEMINI WEB (GSB)",
      `url:${gsbCfg.baseUrl}  ${gsb.updatedAtMs ? `att ${formatAge(gsb.updatedAtMs, nowMs)}` : ""}`,
      width
    )
  );
  lines.push(
    clip(
      ` ${FG.muted}Serviço local:${RESET} ${procStatus}   ${FG.muted}API:${RESET} ` +
        (gsb.loading
          ? `${FG.yellow}consultando...${RESET}`
          : gsb.ok
            ? `${FG.green}${BOLD}ONLINE${RESET}`
            : `${FG.red}OFFLINE${RESET}`) +
        `   ${FG.muted}Estratégia:${RESET} ${FG.cyan}${gsb.accountStrategy || "—"}${RESET}` +
        (gsb.rotateCursor ? `   ${FG.muted}Cursor:${RESET} ${FG.white}${gsb.rotateCursor}${RESET}` : "") +
        `   ${FG.muted}Sessões:${RESET} ${FG.white}${(gsb.sessions || []).length}${RESET}`,
      width
    )
  );

  if (gsb.error) {
    lines.push(clip(` ${FG.red}⚠ ${gsb.error}${RESET}`, width));
    lines.push(
      clip(
        ` ${FG.muted}Dica: pressione [s] para iniciar ${gsbCfg.scriptPath} ou [r] para reconectar.${RESET}`,
        width
      )
    );
  }

  const accounts = Array.isArray(gsb.accounts) ? gsb.accounts : [];
  const quotas = Array.isArray(gsb.quotas) ? gsb.quotas : [];
  const readyCount = accounts.filter((acc) => {
    const st = String(acc?.status || "ok").toLowerCase();
    return !acc?.disabled && !acc?.quarantined && (st === "ok" || st === "ready" || st === "active" || st === "");
  }).length;

  lines.push(
    sectionTitle(
      `CONTAS GSB (${accounts.length})`,
      `${readyCount} prontas · [s] start/restart [x] stop [t] terminal:${state.gsbShowLogs ? "on" : "off"}`,
      width
    )
  );

  const selectedIdx = Math.max(0, Math.min(state.gsbSelectedIdx || 0, Math.max(0, accounts.length - 1)));
  const selected = accounts[selectedIdx] || null;

  // Optional terminal log drawer at bottom
  const logLines = [];
  if (state.gsbShowLogs) {
    const maxLogRows = Math.max(5, Math.floor(height * 0.36));
    logLines.push(
      sectionTitle(
        `TERMINAL GSB (${proc.scriptPath})`,
        `[c] limpar · ${proc.lines.length} linhas`,
        width
      )
    );
    const tail = proc.lines.slice(-(maxLogRows - 1));
    if (tail.length === 0) {
      logLines.push(` ${FG.muted}(sem saída ainda — pressione [s] para iniciar o GSB)${RESET}`);
    } else {
      for (const item of tail) {
        const col =
          item.stream === "stderr"
            ? FG.red
            : item.stream === "system"
              ? FG.purple
              : FG.text;
        logLines.push(clip(` ${col}${item.text}${RESET}`, width));
      }
    }
  } else if (selected) {
    const selBuckets = getAccountBuckets(selected, quotas);
    logLines.push(
      sectionTitle(
        `DETALHE GSB · ${selected.email || selected.id}`,
        `id:${selected.id}${selected.accountGroup ? ` grupo:${selected.accountGroup}` : ""}`,
        width
      )
    );
    if (selected.error || selected.lastError) {
      logLines.push(clip(` ${FG.red}⚠ ${selected.error || selected.lastError}${RESET}`, width));
    }
    if (selBuckets.length === 0) {
      logLines.push(` ${FG.muted}Sem buckets de cota reportados para esta conta.${RESET}`);
    } else {
      for (const b of selBuckets) {
        const usedPct = Math.max(0, Math.min(100, Number(b?.usagePercentage ?? b?.usedPct ?? 0) || 0));
        const shown = mode === "remaining" ? Math.max(0, 100 - usedPct) : usedPct;
        const resetMs = b?.resetAt ? Date.parse(b.resetAt) : null;
        const resetTxt = resetMs && resetMs > nowMs ? ` reset ${formatShortDuration(resetMs, nowMs)}` : "";
        const unitsTxt =
          typeof b?.remaining === "number" && typeof b?.total === "number"
            ? ` (${b.remaining}/${b.total})`
            : "";
        logLines.push(
          clip(
            ` ${FG.cyan}${pad(b.label || b.id || "cota", 16)}${RESET} ${progressBar(usedPct, 18, mode)} ` +
              `${severityColor(usedPct)}${BOLD}${pad(formatPct(shown), 6, "right")}${RESET}${FG.muted}${unitsTxt}${resetTxt}${RESET}`,
            width
          )
        );
      }
    }
  }

  const availList = Math.max(3, height - lines.length - logLines.length - 1);
  const startIdx = Math.max(
    0,
    Math.min(selectedIdx - Math.floor(availList / 2), Math.max(0, accounts.length - availList))
  );
  const visible = accounts.slice(startIdx, startIdx + availList);

  if (visible.length === 0) {
    lines.push(` ${FG.muted}Nenhuma conta GSB carregada.${RESET}`);
  } else {
    const idW = Math.max(18, Math.min(36, width - 48));
    for (let i = 0; i < visible.length; i++) {
      const acc = visible[i];
      const realIdx = startIdx + i;
      const isSel = realIdx === selectedIdx;
      const st = String(acc?.status || "ok").toLowerCase();
      const okSt = !acc?.disabled && !acc?.quarantined && (st === "ok" || st === "ready" || st === "active" || st === "");
      const stBadge = okSt
        ? `${FG.green}${BOLD}OK    ${RESET}`
        : `${FG.red}${BOLD}${pad(st.toUpperCase(), 6)}${RESET}`;
      const buckets = getAccountBuckets(acc, quotas);
      const bSummary = buckets
        .slice(0, 2)
        .map((b) => {
          const u = Math.max(0, Math.min(100, Number(b?.usagePercentage ?? b?.usedPct ?? 0) || 0));
          const val = mode === "remaining" ? 100 - u : u;
          return `${FG.muted}${b.id || b.label}:${RESET}${severityColor(u)}${formatPct(val)}${RESET}`;
        })
        .join(" ");
      const label = acc.email ? `${acc.id} (${acc.email})` : acc.id;
      const reqs = typeof acc.totalRequests === "number" ? `${FG.muted}req:${acc.totalRequests}${RESET}` : "";
      const row = composeRow(
        `${isSel ? "▸" : " "} ${pad(label, idW)} ${stBadge} ${reqs}`,
        bSummary || `${FG.dim}sem cota${RESET}`,
        width
      );
      lines.push(isSel ? `${BG.selected}${pad(row, width)}${RESET}` : row);
    }
  }

  lines.push(...logLines);
  return lines;
}
