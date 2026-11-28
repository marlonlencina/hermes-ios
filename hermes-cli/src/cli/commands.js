import { loadConfig, saveConfig } from "../config.js";
import {
  computeGlobalKpis,
  computePoolWindow,
  formatBucketPct,
  formatPct,
  formatShortDuration,
  hasAccountAuthIssue,
  statusLabel,
} from "../format.js";
import { readAgyModelState, writeAgyModelSettings } from "../services/agyModel.js";
import { readAswapData } from "../services/aswapStore.js";
import { fetchGsbUsage, removeGsbAccount, updateGsbConfig } from "../services/gsbService.js";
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
  unsetAswapSettingViaWsl,
} from "../services/wslBridge.js";
import { BOLD, FG, RESET, progressBar, severityColor } from "../tui/ansi.js";

function parseFlags(argv) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i];
    if (tok === "--json") {
      flags.json = true;
    } else if (tok.startsWith("--")) {
      const key = tok.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = true;
      }
    } else {
      positional.push(tok);
    }
  }
  return { flags, positional };
}

export function printHelp() {
  console.log(`
${BOLD}${FG.purple}Hermes CLI${RESET} — Central de terminal para antigravity-swap (AGY), Gemini Web (GSB) e Agentes (OpenBot VPS)

${BOLD}USO:${RESET}
  hermes                              Abre a interface interativa (TUI)
  hermes status [--json]              Resumo global AGY, conta ativa, modelo e contas
  hermes refresh [slot] [--json]      Atualiza cotas via \`agy /usage\` (todas ou 1 slot)
  hermes model [--json]               Exibe modelo atual do agy
  hermes model set <slug> [--scope both|current|aswap_default] [--slot N]
  hermes add [--alias <nome>]         Salva conta atual logada no agy (\`aswap add\`)
  hermes remove <slot>                Remove conta do aswap
  hermes config [list|set <k> <v>|unset <k>] [--json]
  hermes gsb [status|strategy <nome>|remove <id>] [--json]
  hermes agents [status|logs [N]|vm start|vm stop|service start|stop|restart] [--json]
  hermes set-dir <caminho>            Altera pasta padrão do antigravity-swap
  hermes help                         Exibe esta ajuda
`);
}

export async function runCliCommand(argv) {
  const { flags, positional } = parseFlags(argv);
  const cmd = (positional[0] || "help").toLowerCase();
  const cfg = loadConfig();
  const dataDir = flags.dir || cfg.dataDir;

  if (cmd === "help" || cmd === "-h" || cmd === "--help") {
    printHelp();
    return 0;
  }

  if (cmd === "set-dir") {
    const nextDir = positional[1];
    if (!nextDir) {
      console.error("Uso: hermes set-dir <caminho>");
      return 1;
    }
    const saved = saveConfig({ dataDir: nextDir });
    console.log(`Pasta dataDir salva: ${saved.dataDir}`);
    return 0;
  }

  if (cmd === "status" || cmd === "accounts") {
    const statusInfo = await getAswapStatusViaWsl(dataDir).catch(() => null);
    const data = readAswapData(dataDir, statusInfo);
    if (flags.json) {
      console.log(JSON.stringify(data, null, 2));
      return data.ok ? 0 : 1;
    }
    if (!data.ok) {
      console.error(`${FG.red}Erro:${RESET} ${data.error}`);
      return 1;
    }
    const nowMs = Date.now();
    const c5 = computePoolWindow(data.accounts, "claude", "5h", nowMs);
    const c7 = computePoolWindow(data.accounts, "claude", "7d", nowMs);
    const g5 = computePoolWindow(data.accounts, "gemini", "5h", nowMs);
    const g7 = computePoolWindow(data.accounts, "gemini", "7d", nowMs);
    const kpis = computeGlobalKpis(data.accounts, [c5, c7, g5, g7], nowMs);

    console.log(`${BOLD}${FG.purple}☠ HERMES — STATUS AGY${RESET} ${FG.muted}(${data.dataDir})${RESET}`);
    console.log(
      `Ativas: ${FG.green}${BOLD}${kpis.availableAccounts}/${kpis.totalAccounts}${RESET}  ` +
        `Consumido: ${severityColor(kpis.combinedUsedPct ?? 0)}${formatPct(kpis.combinedUsedPct)}${RESET}  ` +
        `Modelo: ${FG.cyan}${data.agyModel?.model || "padrão"}${RESET}  ` +
        `Conta ativa: ${data.primaryActiveSlot ? `#${data.primaryActiveSlot} (${data.activeEmail})` : "nenhuma"}`
    );
    for (const [lbl, st] of [
      ["Claude/GPT 5h", c5],
      ["Claude/GPT 7d", c7],
      ["Gemini     5h", g5],
      ["Gemini     7d", g7],
    ]) {
      if (st.count === 0) continue;
      const rst = st.nextReset ? ` · reset ${formatShortDuration(st.nextReset.tsMs, nowMs)} (#${st.nextReset.slot})` : "";
      console.log(
        `  ${lbl}  ${progressBar(st.avgUsedPct ?? 0, 18)} ${severityColor(st.avgUsedPct ?? 0)}${formatPct(st.avgUsedPct)}${RESET}${FG.muted}${rst}${RESET}`
      );
    }
    console.log("");
    for (const a of data.accounts) {
      const mark = a.active ? `${FG.green}●${RESET}` : hasAccountAuthIssue(a) ? `${FG.red}!${RESET}` : " ";
      const plan = a.plan ? `[${a.plan.label}]` : "";
      const buckets = a.groups
        .flatMap((g) => g.buckets)
        .map((b) => `${b.label}:${severityColor(b.usedPct)}${formatBucketPct(b)}${RESET}`)
        .join("  ");
      const err = a.usageError ? `${FG.red}${statusLabel(a.usageStatus)}${RESET}` : "";
      console.log(` ${mark} #${String(a.slot).padStart(2, "0")} ${a.email} ${FG.purple}${plan}${RESET}  ${buckets || err}`);
    }
    return 0;
  }

  if (cmd === "refresh") {
    const slot = positional[1] || null;
    const res = await refreshViaWsl(dataDir, slot);
    if (flags.json) {
      console.log(JSON.stringify(res, null, 2));
      return res.ok ? 0 : 1;
    }
    if (res.ok) {
      console.log(`${FG.green}✔ Cotas atualizadas${RESET} (${res.updated ?? "?"}/${res.total ?? "?"})`);
      if (res.errors?.length) console.log(`${FG.yellow}Falhas:${RESET} ${res.errors.join(", ")}`);
      return 0;
    }
    console.error(`${FG.red}✖ Erro:${RESET} ${res.error}`);
    return 1;
  }

  if (cmd === "model") {
    const sub = (positional[1] || "get").toLowerCase();
    if (sub === "set") {
      const modelVal = positional[2] ?? "";
      const scope = flags.scope || "both";
      const slot = flags.slot ? Number(flags.slot) : null;
      const res = writeAgyModelSettings(dataDir, { model: modelVal, scope, slot });
      if (flags.json) {
        console.log(JSON.stringify(res, null, 2));
        return res.ok ? 0 : 1;
      }
      if (res.ok) {
        console.log(`${FG.green}✔ Modelo atualizado:${RESET} ${modelVal || "(padrão)"} (${scope})`);
        return 0;
      }
      console.error(`${FG.red}✖ Erro:${RESET} ${res.error}`);
      return 1;
    }
    const state = readAgyModelState(dataDir, null);
    if (flags.json) {
      console.log(JSON.stringify(state, null, 2));
      return 0;
    }
    console.log(`Modelo atual: ${FG.cyan}${state.model || "padrão automático"}${RESET} (${state.source || "nenhum"})`);
    return 0;
  }

  if (cmd === "add") {
    const res = await addCurrentViaWsl(dataDir, flags.alias || "");
    if (flags.json) {
      console.log(JSON.stringify(res, null, 2));
      return res.ok ? 0 : 1;
    }
    if (res.ok) {
      console.log(`${FG.green}✔${RESET} ${res.message || "Conta adicionada."}`);
      return 0;
    }
    console.error(`${FG.red}✖${RESET} ${res.error}`);
    return 1;
  }

  if (cmd === "remove") {
    const slot = positional[1];
    const res = await removeAccountViaWsl(dataDir, slot);
    if (flags.json) {
      console.log(JSON.stringify(res, null, 2));
      return res.ok ? 0 : 1;
    }
    if (res.ok) {
      console.log(`${FG.green}✔${RESET} ${res.message}`);
      return 0;
    }
    console.error(`${FG.red}✖${RESET} ${res.error}`);
    return 1;
  }

  if (cmd === "config") {
    const sub = (positional[1] || "list").toLowerCase();
    if (sub === "set") {
      const res = await setAswapSettingViaWsl(dataDir, positional[2], positional[3]);
      if (flags.json) console.log(JSON.stringify(res, null, 2));
      else if (res.ok) console.log(`${FG.green}✔${RESET} ${positional[2]} = ${positional[3]}`);
      else console.error(`${FG.red}✖${RESET} ${res.error}`);
      return res.ok ? 0 : 1;
    }
    if (sub === "unset") {
      const res = await unsetAswapSettingViaWsl(dataDir, positional[2]);
      if (flags.json) console.log(JSON.stringify(res, null, 2));
      else if (res.ok) console.log(`${FG.green}✔${RESET} ${positional[2]} restaurado`);
      else console.error(`${FG.red}✖${RESET} ${res.error}`);
      return res.ok ? 0 : 1;
    }
    const res = await getAswapSettingsViaWsl(dataDir);
    if (flags.json) {
      console.log(JSON.stringify(res, null, 2));
      return res.ok ? 0 : 1;
    }
    if (!res.ok) {
      console.error(`${FG.red}✖${RESET} ${res.error}`);
      return 1;
    }
    for (const [k, entry] of Object.entries(res.settings || {})) {
      const mark = entry?.default ? `${FG.muted}(default)${RESET}` : `${FG.yellow}*${RESET}`;
      console.log(`  ${k.padEnd(32)} ${entry?.value ?? ""} ${mark}`);
    }
    return 0;
  }

  if (cmd === "gsb") {
    const sub = (positional[1] || "status").toLowerCase();
    if (sub === "remove") {
      const res = await removeGsbAccount({
        accountId: positional[2],
        baseUrl: cfg.gsb.baseUrl,
        token: cfg.gsb.token,
      });
      if (flags.json) console.log(JSON.stringify(res, null, 2));
      else console.log(res.ok ? `${FG.green}✔${RESET} ${res.message}` : `${FG.red}✖${RESET} ${res.error}`);
      return res.ok ? 0 : 1;
    }
    if (sub === "strategy") {
      const res = await updateGsbConfig({
        config: { accountStrategy: positional[2] },
        baseUrl: cfg.gsb.baseUrl,
        token: cfg.gsb.token,
      });
      if (flags.json) console.log(JSON.stringify(res, null, 2));
      else console.log(res.ok ? `${FG.green}✔${RESET} estratégia: ${res.accountStrategy}` : `${FG.red}✖${RESET} ${res.error}`);
      return res.ok ? 0 : 1;
    }
    const res = await fetchGsbUsage({ baseUrl: cfg.gsb.baseUrl, token: cfg.gsb.token });
    if (flags.json) {
      console.log(JSON.stringify(res, null, 2));
      return res.ok ? 0 : 1;
    }
    if (!res.ok) {
      console.error(`${FG.red}✖ GSB offline:${RESET} ${res.error}`);
      return 1;
    }
    console.log(
      `${BOLD}${FG.cyan}GSB ONLINE${RESET} · contas: ${res.accounts.length} · estratégia: ${res.accountStrategy || "—"} · sessões: ${res.sessions.length}`
    );
    for (const acc of res.accounts) {
      console.log(`  • ${acc.id}${acc.email ? ` (${acc.email})` : ""} [${acc.status || "ok"}]`);
    }
    return 0;
  }

  if (cmd === "agents") {
    const sub = (positional[1] || "status").toLowerCase();
    if (sub === "logs") {
      const n = Number(positional[2]) || 80;
      const res = await fetchOpenBotLogs(dataDir, cfg.openbot, n);
      if (flags.json) console.log(JSON.stringify(res, null, 2));
      else if (res.ok) console.log(res.logs);
      else console.error(`${FG.red}✖${RESET} ${res.error}`);
      return res.ok ? 0 : 1;
    }
    if (sub === "vm") {
      const res = await runAzureVmAction(dataDir, positional[2], cfg.openbot);
      if (flags.json) console.log(JSON.stringify(res, null, 2));
      else console.log(res.ok ? `${FG.green}✔${RESET} ${res.message}` : `${FG.red}✖${RESET} ${res.error}`);
      return res.ok ? 0 : 1;
    }
    if (sub === "service") {
      const res = await runOpenBotServiceAction(dataDir, positional[2], cfg.openbot);
      if (flags.json) console.log(JSON.stringify(res, null, 2));
      else console.log(res.ok ? `${FG.green}✔${RESET} ${res.message}` : `${FG.red}✖${RESET} ${res.error}`);
      return res.ok ? 0 : 1;
    }
    const res = await fetchOpenBotFullState(dataDir, cfg.openbot);
    if (flags.json) {
      console.log(JSON.stringify(res, null, 2));
      return res.ok ? 0 : 1;
    }
    console.log(
      `${BOLD}${FG.purple}VPS OpenBot${RESET} · VM: ${res.vm?.powerState || (res.sshReachable ? "SSH online" : "indisponível")} · serviço: ${res.service?.activeState || "—"}`
    );
    console.log(`Agentes (${res.agents.length}):`);
    for (const ag of res.agents) {
      console.log(`  • ${ag.name} [${ag.enabled !== false ? "ativo" : "pausado"}] ${ag.model || ""}`);
    }
    return res.ok ? 0 : 1;
  }

  console.error(`Comando desconhecido: ${cmd}. Use \`hermes help\`.`);
  return 1;
}
