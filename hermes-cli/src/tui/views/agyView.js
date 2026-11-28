import {
  computeGlobalKpis,
  computePoolWindow,
  formatAge,
  formatBucketPct,
  formatCountdown,
  formatPct,
  formatResetTime,
  formatShortDuration,
  hasAccountAuthIssue,
  statusLabel,
} from "../../format.js";
import {
  BG,
  BOLD,
  FG,
  RESET,
  clip,
  composeRow,
  pad,
  pill,
  progressBar,
  sectionTitle,
  severityColor,
} from "../ansi.js";

export function filterAgyAccounts(accounts, { filter = "all", query = "", nowMs = Date.now() } = {}) {
  const q = String(query || "").trim().toLowerCase();
  return (accounts || []).filter((a) => {
    const limitedNow = a.limited && (!a.limitedUntilMs || a.limitedUntilMs > nowMs);
    if (filter === "available") {
      if (a.disabled || hasAccountAuthIssue(a) || limitedNow || (a.maxUsedPct ?? 0) >= 99.5) {
        return false;
      }
    } else if (filter === "used") {
      if (!a.hasUsage && (a.maxUsedPct ?? 0) <= 0) return false;
    }
    if (!q) return true;
    return (
      String(a.email || "").toLowerCase().includes(q) ||
      (a.alias && a.alias.toLowerCase().includes(q)) ||
      (a.plan && a.plan.label.toLowerCase().includes(q)) ||
      String(a.slot) === q
    );
  });
}

function accountStatusBadge(acct, nowMs) {
  if (acct.disabled) return `${FG.muted}DESATIV${RESET}`;
  if (acct.credentialMismatch) return `${FG.red}${BOLD}TOK-ERR${RESET}`;
  if (hasAccountAuthIssue(acct)) return `${FG.red}${BOLD}AUTH-ER${RESET}`;
  const limitedNow = acct.limited && (!acct.limitedUntilMs || acct.limitedUntilMs > nowMs);
  if (limitedNow || (acct.maxUsedPct ?? 0) >= 99.5) return `${FG.yellow}${BOLD}LIMITAD${RESET}`;
  if (acct.active) return `${FG.green}${BOLD}● ATIVA${RESET}`;
  return `${FG.green}PRONTA ${RESET}`;
}

function pickQuickBucket(acct, poolPrefix, win) {
  for (const grp of acct.groups || []) {
    for (const b of grp.buckets || []) {
      const id = String(b.id || "").toLowerCase();
      if (id.startsWith(poolPrefix) && b.window === win) return b;
    }
  }
  return null;
}

export function renderAgyView(state, width, height) {
  const lines = [];
  const nowMs = Date.now();
  const payload = state.agyPayload;

  if (!payload) {
    lines.push(`${FG.muted}Carregando dados do antigravity-swap...${RESET}`);
    return lines;
  }

  if (!payload.ok) {
    lines.push(`${FG.red}${BOLD}✖ Não foi possível ler antigravity-swap${RESET}`);
    lines.push(`${FG.text}${payload.error || "Erro desconhecido"}${RESET}`);
    lines.push(`${FG.muted}Pasta atual: ${state.config.dataDir}${RESET}`);
    lines.push(`${FG.muted}Use [4] Configs para alterar dataDir ou [l] para tentar novamente.${RESET}`);
    return lines;
  }

  const accounts = payload.accounts || [];
  const winFilter = state.agyWinFilter || "all";
  const mode = state.pctMode || "used";
  const showBreakdown = Boolean(state.agyShowBreakdown);

  const claude5h = computePoolWindow(accounts, "claude", "5h", nowMs);
  const claude7d = computePoolWindow(accounts, "claude", "7d", nowMs);
  const gemini5h = computePoolWindow(accounts, "gemini", "5h", nowMs);
  const gemini7d = computePoolWindow(accounts, "gemini", "7d", nowMs);

  const allWin = [claude5h, claude7d, gemini5h, gemini7d].filter((w) => w.count > 0);
  const activeWin = winFilter === "all" ? allWin : allWin.filter((w) => w.window === winFilter);
  const kpis = computeGlobalKpis(accounts, activeWin, nowMs);

  // 1. Global KPIs line
  const capPct = mode === "remaining" ? kpis.combinedRemainingPct : kpis.combinedUsedPct;
  const capColor = kpis.combinedUsedPct !== null ? severityColor(kpis.combinedUsedPct) : FG.muted;
  const resetStr = kpis.nextReset
    ? `${FG.cyan}${formatShortDuration(kpis.nextReset.tsMs, nowMs)}${RESET} ${FG.muted}(#${kpis.nextReset.slot} ${formatResetTime(kpis.nextReset.tsMs, nowMs)})${RESET}`
    : `${FG.muted}todas cheias${RESET}`;

  lines.push(
    sectionTitle(
      "USO GLOBAL COMBINADO (AGY)",
      `janela:[${winFilter}] modo:[${mode === "used" ? "usado" : "livre"}] breakdown:[${showBreakdown ? "on" : "off"}]`,
      width
    )
  );
  lines.push(
    clip(
      ` ${FG.muted}Ativas:${RESET} ${FG.green}${BOLD}${kpis.availableAccounts}/${kpis.totalAccounts}${RESET} (${formatPct(kpis.availablePct)})` +
        `   ${FG.muted}${mode === "remaining" ? "Livre" : "Consumido"}:${RESET} ${capColor}${BOLD}${formatPct(capPct)}${RESET}` +
        `   ${FG.muted}Com uso:${RESET} ${FG.white}${kpis.accountsWithUsage}/${kpis.enabledAccounts}${RESET}` +
        `   ${FG.muted}Próx reset:${RESET} ${resetStr}`,
      width
    )
  );

  // 2. Provider windows
  const barW = Math.max(12, Math.min(24, Math.floor((width - 54) / 1)));
  const renderWinLine = (label, stats, accent) => {
    if (!stats || stats.count === 0) return;
    if (winFilter !== "all" && stats.window !== winFilter) return;
    const avgVal = mode === "remaining" ? stats.avgRemainingPct : stats.avgUsedPct;
    const sumVal = mode === "remaining" ? stats.totalRemainingPct : stats.totalUsedPct;
    const rst = stats.nextReset
      ? `reset ${formatShortDuration(stats.nextReset.tsMs, nowMs)} (#${stats.nextReset.slot})`
      : "cheias";
    lines.push(
      clip(
        ` ${accent}${pad(label, 14)}${RESET} ${progressBar(stats.avgUsedPct ?? 0, barW, mode)} ` +
          `${severityColor(stats.avgUsedPct ?? 0)}${BOLD}${pad(formatPct(avgVal), 6, "right")}${RESET} ` +
          `${FG.muted}(${formatPct(sumVal)}/${stats.maxCapacityPct}% · ${rst})${RESET}`,
        width
      )
    );
    if (showBreakdown && stats.breakdown.length > 0) {
      const chips = stats.breakdown
        .map(
          (item) =>
            `#${item.slot}:${severityColor(item.usedPct)}${formatBucketPct(item, mode)}${RESET}`
        )
        .join("  ");
      lines.push(clip(`   ${FG.dim}└─${RESET} ${chips}`, width));
    }
  };

  renderWinLine("Claude/GPT 5h", claude5h, FG.orange);
  renderWinLine("Claude/GPT 7d", claude7d, FG.orange);
  renderWinLine("Gemini     5h", gemini5h, FG.cyan);
  renderWinLine("Gemini     7d", gemini7d, FG.cyan);
  if (allWin.length === 0) {
    lines.push(` ${FG.muted}Sem leituras de cota em cache. Pressione [R] para consultar agy /usage.${RESET}`);
  }

  // 3. Active Account + agy Model banner
  const activeAcct =
    accounts.find((a) => a.slot === payload.primaryActiveSlot) ||
    accounts.find((a) => a.active) ||
    null;
  const agyModel = payload.agyModel;
  const modelText = agyModel?.model
    ? `${FG.cyan}${BOLD}${agyModel.model}${RESET} ${FG.muted}(${agyModel.source === "live_session" ? "ao vivo" : "padrão"})${RESET}`
    : `${FG.muted}padrão automático do agy${RESET}`;
  const activeText = activeAcct
    ? `${FG.green}${BOLD}#${String(activeAcct.slot).padStart(2, "0")}${RESET} ${FG.white}${activeAcct.email}${RESET}` +
      (activeAcct.plan ? ` ${pill(activeAcct.plan.label, FG.purple)}` : "") +
      (activeAcct.runningSessions?.length ? ` ${FG.green}(${activeAcct.runningSessions.length} sessão)${RESET}` : "")
    : `${FG.muted}nenhuma conta ativa detectada${RESET}`;

  lines.push(sectionTitle("CONTA EM USO & MODELO AGY", "[M] trocar modelo", width));
  lines.push(clip(` ${FG.muted}Conta:${RESET} ${activeText}`, width));
  lines.push(clip(` ${FG.muted}Modelo:${RESET} ${modelText}`, width));

  // Auth alerts banner
  const authAlerts = accounts.filter((a) => !a.disabled && hasAccountAuthIssue(a));
  if (authAlerts.length > 0) {
    const names = authAlerts
      .slice(0, 3)
      .map((a) => `#${a.slot} ${a.email} (${statusLabel(a.usageStatus)})`)
      .join(", ");
    lines.push(
      clip(
        ` ${BG.err}${FG.white}${BOLD} ALERTA AUTH (${authAlerts.length}) ${RESET} ${FG.red}${names}${RESET}`,
        width
      )
    );
  }

  // 4. Accounts list + detail panel
  const filtered = filterAgyAccounts(accounts, {
    filter: state.agyFilter,
    query: state.agyQuery,
    nowMs,
  });
  const selectedIdx = Math.max(0, Math.min(state.agySelectedIdx || 0, Math.max(0, filtered.length - 1)));
  const selectedAcct = filtered[selectedIdx] || null;

  const filterBadge = `filtro:[${state.agyFilter}]${state.agyQuery ? ` busca:"${state.agyQuery}"` : ""}`;
  lines.push(
    sectionTitle(
      `CONTAS VINCULADAS (${filtered.length}/${accounts.length})`,
      `${filterBadge}  ↑/↓ navegar`,
      width
    )
  );

  // Reserve room at bottom for selected account details
  const detailLines = [];
  if (selectedAcct) {
    detailLines.push(
      sectionTitle(
        `DETALHE #${String(selectedAcct.slot).padStart(2, "0")} · ${selectedAcct.email}`,
        selectedAcct.checkedAtMs ? `lido ${formatAge(selectedAcct.checkedAtMs, nowMs)}` : "sem leitura",
        width
      )
    );
    if (selectedAcct.usageError) {
      detailLines.push(clip(` ${FG.red}⚠ ${selectedAcct.usageError}${RESET}`, width));
    }
    if (selectedAcct.verificationUrl) {
      detailLines.push(clip(` ${FG.yellow}URL verificação: ${selectedAcct.verificationUrl}${RESET}`, width));
    }
    if (selectedAcct.limited && selectedAcct.limitedUntilMs > nowMs) {
      detailLines.push(
        clip(
          ` ${FG.yellow}Hold ativo até ${formatResetTime(selectedAcct.limitedUntilMs, nowMs)} (${formatCountdown(selectedAcct.limitedUntilMs, nowMs)})${RESET}`,
          width
        )
      );
    }
    if (selectedAcct.groups.length === 0) {
      detailLines.push(` ${FG.muted}Sem grupos de cota salvos. Pressione [r] para atualizar este slot.${RESET}`);
    } else {
      for (const grp of selectedAcct.groups) {
        const bParts = grp.buckets.map((b) => {
          const pct = formatBucketPct(b, mode);
          const rst = b.resetsAtMs && b.hasUsage ? ` ${FG.muted}(${formatShortDuration(b.resetsAtMs, nowMs)})${RESET}` : "";
          return `${FG.muted}${b.window}:${RESET} ${progressBar(b.usedPct, 10, mode)} ${severityColor(b.usedPct)}${BOLD}${pct}${RESET}${rst}`;
        });
        detailLines.push(clip(` ${FG.cyan}${pad(grp.name, 22)}${RESET} ${bParts.join("   ")}`, width));
      }
    }
  }

  const availForList = Math.max(3, height - lines.length - detailLines.length - 1);
  const startIdx = Math.max(0, Math.min(selectedIdx - Math.floor(availForList / 2), Math.max(0, filtered.length - availForList)));
  const visibleAccounts = filtered.slice(startIdx, startIdx + availForList);

  if (visibleAccounts.length === 0) {
    lines.push(` ${FG.muted}Nenhuma conta corresponde ao filtro atual.${RESET}`);
  } else {
    const emailW = Math.max(16, Math.min(34, width - 58));
    for (let i = 0; i < visibleAccounts.length; i++) {
      const acct = visibleAccounts[i];
      const realIdx = startIdx + i;
      const isSel = realIdx === selectedIdx;
      const slotStr = `#${String(acct.slot).padStart(2, "0")}`;
      const planStr = acct.plan ? pad(acct.plan.label, 6) : pad("—", 6);
      const c5 = pickQuickBucket(acct, "3p-", "5h");
      const g5 = pickQuickBucket(acct, "gemini-", "5h");
      const c5Txt = c5 ? `${severityColor(c5.usedPct)}${pad(formatBucketPct(c5, mode), 5, "right")}${RESET}` : `${FG.dim}   — ${RESET}`;
      const g5Txt = g5 ? `${severityColor(g5.usedPct)}${pad(formatBucketPct(g5, mode), 5, "right")}${RESET}` : `${FG.dim}   — ${RESET}`;
      const badge = accountStatusBadge(acct, nowMs);
      const aliasPart = acct.alias ? ` ${FG.purple}(${acct.alias})${RESET}` : "";
      const rowLeft = `${isSel ? "▸" : " "} ${BOLD}${slotStr}${RESET} ${pad(acct.email + aliasPart, emailW)} ${FG.muted}${planStr}${RESET} ${badge}`;
      const rowRight = `${FG.muted}C5h:${RESET}${c5Txt} ${FG.muted}G5h:${RESET}${g5Txt}`;
      const row = composeRow(rowLeft, rowRight, width);
      lines.push(isSel ? `${BG.selected}${pad(row, width)}${RESET}` : row);
    }
  }

  lines.push(...detailLines);
  return lines;
}
