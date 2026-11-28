export function formatResetTime(tsMs, nowMs = Date.now()) {
  if (!tsMs) return null;
  const date = new Date(tsMs);
  const now = new Date(nowMs);
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();

  const hm = date.toLocaleTimeString("pt-BR", {
    hour: "2-digit",
    minute: "2-digit",
  });

  if (sameDay) return hm;

  const dayMonth = date.toLocaleDateString("pt-BR", {
    day: "2-digit",
    month: "short",
  });
  return `${dayMonth} ${hm}`;
}

export function formatCountdown(tsMs, nowMs = Date.now()) {
  if (!tsMs) return null;
  const diffSec = Math.floor((tsMs - nowMs) / 1000);
  if (diffSec <= 0) return "resetado";
  if (diffSec <= 60) return "em <1m";

  const days = Math.floor(diffSec / 86400);
  const hours = Math.floor((diffSec % 86400) / 3600);
  const mins = Math.floor((diffSec % 3600) / 60);

  if (days > 0) return `em ${days}d ${hours}h`;
  if (hours > 0) return `em ${hours}h ${mins}m`;
  return `em ${mins}m`;
}

export function formatAge(checkedAtMs, nowMs = Date.now()) {
  if (!checkedAtMs) return "nunca lido";
  const sec = Math.max(0, Math.floor((nowMs - checkedAtMs) / 1000));
  if (sec < 60) return "agora";
  if (sec < 3600) return `há ${Math.floor(sec / 60)}m`;
  if (sec < 172800) return `há ${Math.floor(sec / 3600)}h`;
  return `há ${Math.floor(sec / 86400)}d`;
}

export function severityLevel(usedPct) {
  if (usedPct >= 90) return "bad";
  if (usedPct >= 70) return "warn";
  return "good";
}

export function hasAccountAuthIssue(account) {
  if (!account) return false;
  return Boolean(
    account.quarantined ||
      account.credentialMismatch ||
      account.usageStatus === "credential_mismatch" ||
      account.usageStatus === "dead_login" ||
      account.usageStatus === "token_expired" ||
      account.usageStatus === "no_login"
  );
}

export function statusLabel(status) {
  switch (status) {
    case "credential_mismatch":
      return "token trocado";
    case "token_expired":
      return "token expirado";
    case "dead_login":
      return "login revogado";
    case "no_login":
      return "sem login";
    case "unavailable":
      return "indisponível";
    case "no_reading":
      return "sem leitura";
    case "ok":
      return "ok";
    default:
      return status || "—";
  }
}

export function formatPct(value) {
  if (value === null || value === undefined || Number.isNaN(Number(value))) return "—";
  const rounded = Math.round(Number(value) * 10) / 10;
  return Number.isInteger(rounded) ? `${rounded}%` : `${rounded.toFixed(1).replace(".", ",")}%`;
}

export function formatBucketPct(bucket, mode = "used") {
  if (!bucket) return "—";
  if (mode === "remaining") {
    if (bucket.hasUsage && bucket.remainingPct >= 100) return ">99,9%";
    return formatPct(bucket.remainingPct);
  }
  if (bucket.hasUsage && bucket.usedPct <= 0) return "<0,1%";
  return formatPct(bucket.usedPct);
}

export function formatShortDuration(tsMs, nowMs = Date.now()) {
  if (!tsMs) return "—";
  const diffSec = Math.floor((tsMs - nowMs) / 1000);
  if (diffSec <= 0) return "agora";
  if (diffSec < 60) return "<1 min";

  const days = Math.floor(diffSec / 86400);
  const hours = Math.floor((diffSec % 86400) / 3600);
  const mins = Math.floor((diffSec % 3600) / 60);

  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
  return `${mins} min`;
}

export function formatMemMb(mb) {
  if (!Number.isFinite(Number(mb)) || Number(mb) <= 0) return "—";
  const num = Number(mb);
  if (num >= 1024) return `${(num / 1024).toFixed(1)} GiB`;
  return `${Math.round(num)} MiB`;
}

export function formatBytes(bytes) {
  if (!Number.isFinite(Number(bytes)) || Number(bytes) <= 0) return "—";
  const mb = Number(bytes) / (1024 * 1024);
  if (mb >= 1024) return `${(mb / 1024).toFixed(2)} GiB`;
  return `${Math.round(mb)} MiB`;
}

function matchesPool(bucket, pool) {
  const id = (bucket.id || "").toLowerCase();
  if (pool === "claude") {
    return id === "3p-5h" || id === "3p-weekly" || id.startsWith("3p-");
  }
  if (pool === "gemini") {
    return id === "gemini-5h" || id === "gemini-weekly" || id.includes("argon");
  }
  return false;
}

export function computePoolWindow(accounts, pool, windowKey, nowMs = Date.now()) {
  const breakdown = [];
  const planCounts = {};
  let nextReset = null;

  for (const acct of accounts || []) {
    if (acct.disabled || hasAccountAuthIssue(acct)) continue;
    const bucket = (acct.groups || [])
      .flatMap((g) => g.buckets || [])
      .find((b) => matchesPool(b, pool) && b.window === windowKey);

    if (!bucket) continue;

    const usedPct = Math.max(0, Math.min(100, Number(bucket.usedPct) || 0));
    const remainingPct = Math.max(0, Math.round((100 - usedPct) * 10) / 10);
    const hasUsage = Boolean(bucket.hasUsage || usedPct > 0);
    const planLabel = acct.plan ? acct.plan.label : null;
    if (planLabel) {
      planCounts[planLabel] = (planCounts[planLabel] || 0) + 1;
    }

    if (hasUsage && bucket.resetsAtMs && bucket.resetsAtMs > nowMs) {
      if (!nextReset || bucket.resetsAtMs < nextReset.tsMs) {
        nextReset = {
          tsMs: bucket.resetsAtMs,
          slot: acct.slot,
          usedPct,
        };
      }
    }

    breakdown.push({
      slot: acct.slot,
      label: acct.alias || acct.email || `Conta ${acct.slot}`,
      planLabel,
      usedPct,
      remainingPct,
      hasUsage,
      resetsAtMs: bucket.resetsAtMs || null,
    });
  }

  const count = breakdown.length;
  if (count === 0) {
    return {
      pool,
      window: windowKey,
      count: 0,
      maxCapacityPct: 0,
      totalUsedPct: 0,
      totalRemainingPct: 0,
      avgUsedPct: null,
      avgRemainingPct: null,
      planCounts: {},
      nextReset: null,
      breakdown: [],
    };
  }

  const totalUsedPct = Math.round(breakdown.reduce((acc, x) => acc + x.usedPct, 0) * 10) / 10;
  const maxCapacityPct = count * 100;
  const totalRemainingPct = Math.max(0, Math.round((maxCapacityPct - totalUsedPct) * 10) / 10);
  const avgUsedPct = Math.round((totalUsedPct / maxCapacityPct) * 1000) / 10;
  const avgRemainingPct = Math.max(0, Math.round((100 - avgUsedPct) * 10) / 10);

  return {
    pool,
    window: windowKey,
    count,
    maxCapacityPct,
    totalUsedPct,
    totalRemainingPct,
    avgUsedPct,
    avgRemainingPct,
    planCounts,
    nextReset,
    breakdown,
  };
}

export function computeGlobalKpis(accounts, pools, nowMs = Date.now()) {
  const list = accounts || [];
  const totalAccounts = list.length;

  const availableAccounts = list.filter((a) => {
    const limitedNow = a.limited && (!a.limitedUntilMs || a.limitedUntilMs > nowMs);
    return (
      !a.disabled &&
      !hasAccountAuthIssue(a) &&
      !limitedNow &&
      (a.maxUsedPct ?? 0) < 99.5
    );
  }).length;

  const availablePct =
    totalAccounts > 0 ? Math.round((availableAccounts / totalAccounts) * 1000) / 10 : 0;

  const poolList = (pools || []).filter((p) => p && p.count > 0 && p.maxCapacityPct > 0);
  const totalUsedAcrossPools = poolList.reduce((acc, p) => acc + p.totalUsedPct, 0);
  const totalCapAcrossPools = poolList.reduce((acc, p) => acc + p.maxCapacityPct, 0);
  const combinedUsedPct =
    totalCapAcrossPools > 0
      ? Math.round((totalUsedAcrossPools / totalCapAcrossPools) * 1000) / 10
      : null;
  const combinedRemainingPct =
    combinedUsedPct !== null ? Math.max(0, Math.round((100 - combinedUsedPct) * 10) / 10) : null;

  const activePoolAccounts = list.filter((a) => !a.disabled && !hasAccountAuthIssue(a));
  const accountsWithUsage = activePoolAccounts.filter(
    (a) =>
      a.hasUsage ||
      (a.groups || []).some((g) => (g.buckets || []).some((b) => b.hasUsage || (b.usedPct || 0) > 0))
  ).length;

  let nextReset = null;
  for (const acct of activePoolAccounts) {
    if (acct.limited && acct.limitedUntilMs && acct.limitedUntilMs > nowMs) {
      if (!nextReset || acct.limitedUntilMs < nextReset.tsMs) {
        nextReset = {
          tsMs: acct.limitedUntilMs,
          slot: acct.slot,
          label: "hold de cota",
        };
      }
    }
    for (const grp of acct.groups || []) {
      for (const b of grp.buckets || []) {
        if ((b.hasUsage || (b.usedPct || 0) > 0) && b.resetsAtMs && b.resetsAtMs > nowMs) {
          if (!nextReset || b.resetsAtMs < nextReset.tsMs) {
            nextReset = {
              tsMs: b.resetsAtMs,
              slot: acct.slot,
              label: b.label || `${grp.name} ${b.window}`,
            };
          }
        }
      }
    }
  }

  return {
    totalAccounts,
    availableAccounts,
    availablePct,
    combinedUsedPct,
    combinedRemainingPct,
    accountsWithUsage,
    enabledAccounts: activePoolAccounts.length,
    nextReset,
  };
}
