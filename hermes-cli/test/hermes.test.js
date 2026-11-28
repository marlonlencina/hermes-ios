import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { getDefaultConfig, loadConfig, saveConfig } from "../src/config.js";
import { computeGlobalKpis, computePoolWindow, formatPct, hasAccountAuthIssue } from "../src/format.js";
import { readAgyModelState, writeAgyModelSettings } from "../src/services/agyModel.js";
import { readAswapData } from "../src/services/aswapStore.js";
import { clip, pad, progressBar, stripAnsi, visibleLen } from "../src/tui/ansi.js";
import { renderAgyView } from "../src/tui/views/agyView.js";
import { renderGsbView } from "../src/tui/views/gsbView.js";
import { renderAgentsView } from "../src/tui/views/agentsView.js";
import { renderConfigView } from "../src/tui/views/configView.js";

function makeTempWorkspace() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hermes-cli-test-"));
  const aswapDir = path.join(root, ".local", "share", "antigravity-swap");
  const geminiDir = path.join(root, ".gemini", "antigravity-cli");
  fs.mkdirSync(path.join(aswapDir, "usage"), { recursive: true });
  fs.mkdirSync(path.join(aswapDir, "credentials"), { recursive: true });
  fs.mkdirSync(geminiDir, { recursive: true });

  const makeJwt = (payload) => {
    const h = Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url");
    const b = Buffer.from(JSON.stringify(payload)).toString("base64url");
    return `${h}.${b}.sig`;
  };

  fs.writeFileSync(
    path.join(aswapDir, "accounts.json"),
    JSON.stringify({
      accounts: [
        { slot: 1, email: "alice@example.com", alias: "main" },
        { slot: 2, email: "bob@example.com" },
      ],
    })
  );

  fs.writeFileSync(
    path.join(aswapDir, "credentials", "1.json"),
    JSON.stringify({
      id_token: makeJwt({ email: "alice@example.com", sub: "sub-1" }),
      token: { access_token: "tok-1", refresh_token: "ref-1" },
    })
  );
  fs.writeFileSync(
    path.join(aswapDir, "credentials", "2.json"),
    JSON.stringify({
      id_token: makeJwt({ email: "bob@example.com", sub: "sub-2" }),
      token: { access_token: "tok-2", refresh_token: "ref-2" },
    })
  );
  fs.writeFileSync(
    path.join(geminiDir, "antigravity-oauth-token"),
    JSON.stringify({
      id_token: makeJwt({ email: "alice@example.com", sub: "sub-1" }),
      token: { access_token: "tok-1" },
    })
  );

  const futureIso = new Date(Date.now() + 3600_000).toISOString();
  fs.writeFileSync(
    path.join(aswapDir, "usage", "1.json"),
    JSON.stringify({
      status: "ok",
      checked_at: Date.now() / 1000,
      plan: { kind: "pro", label: "Pro" },
      reading: {
        ts: Date.now() / 1000,
        host: "agy",
        groups: [
          {
            display_name: "Claude and GPT models",
            buckets: [
              { bucket_id: "3p-5h", window: "5h", remaining_fraction: 0.6, reset_time: futureIso },
              { bucket_id: "3p-weekly", window: "weekly", remaining_fraction: 0.8, reset_time: futureIso },
            ],
          },
          {
            display_name: "Gemini Models",
            buckets: [
              { bucket_id: "gemini-5h", window: "5h", remaining_fraction: 0.9, reset_time: futureIso },
            ],
          },
        ],
      },
    })
  );
  fs.writeFileSync(
    path.join(aswapDir, "usage", "2.json"),
    JSON.stringify({
      status: "ok",
      checked_at: Date.now() / 1000,
      plan: { kind: "ultra", label: "Ultra" },
      reading: {
        ts: Date.now() / 1000,
        host: "agy",
        groups: [
          {
            display_name: "Claude and GPT models",
            buckets: [
              { bucket_id: "3p-5h", window: "5h", remaining_fraction: 1.0, reset_time: futureIso },
            ],
          },
        ],
      },
    })
  );

  return { root, aswapDir, geminiDir };
}

test("readAswapData parses accounts, active identity, and global KPIs", () => {
  const { root, aswapDir } = makeTempWorkspace();
  try {
    const data = readAswapData(aswapDir);
    assert.equal(data.ok, true);
    assert.equal(data.accounts.length, 2);
    assert.equal(data.primaryActiveSlot, 1);
    assert.equal(data.accounts[0].active, true);
    assert.equal(data.accounts[0].plan.label, "Pro");
    assert.equal(hasAccountAuthIssue(data.accounts[0]), false);

    const claude5h = computePoolWindow(data.accounts, "claude", "5h");
    assert.equal(claude5h.count, 2);
    assert.equal(claude5h.totalUsedPct, 40);
    assert.equal(claude5h.avgUsedPct, 20);

    const kpis = computeGlobalKpis(data.accounts, [claude5h]);
    assert.equal(kpis.availableAccounts, 2);
    assert.equal(kpis.totalAccounts, 2);
    assert.equal(formatPct(kpis.combinedUsedPct), "20%");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("writeAgyModelSettings and readAgyModelState round-trip model selection", () => {
  const { root, aswapDir } = makeTempWorkspace();
  try {
    const writeRes = writeAgyModelSettings(aswapDir, {
      model: "claude-opus-5-5-high",
      scope: "both",
    });
    assert.equal(writeRes.ok, true);
    const readRes = readAgyModelState(aswapDir);
    assert.equal(readRes.model, "Claude Opus 5.5 (High)");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("config saveConfig and loadConfig persist to HERMES_CLI_CONFIG", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hermes-cfg-"));
  const cfgFile = path.join(tmpDir, "config.json");
  const prevEnv = process.env.HERMES_CLI_CONFIG;
  process.env.HERMES_CLI_CONFIG = cfgFile;
  try {
    const saved = saveConfig({
      autoReloadSeconds: 45,
      gsb: { baseUrl: "http://127.0.0.1:29999/" },
      openbot: { vmName: "vm-custom" },
    });
    assert.equal(saved.autoReloadSeconds, 45);
    assert.equal(saved.gsb.baseUrl, "http://127.0.0.1:29999");
    assert.equal(saved.openbot.vmName, "vm-custom");

    const loaded = loadConfig();
    assert.equal(loaded.autoReloadSeconds, 45);
    assert.equal(loaded.openbot.vmName, "vm-custom");
  } finally {
    if (prevEnv === undefined) delete process.env.HERMES_CLI_CONFIG;
    else process.env.HERMES_CLI_CONFIG = prevEnv;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("ANSI helpers clip, pad, and render progress bars accurately", () => {
  const bar = progressBar(50, 10, "used");
  assert.equal(visibleLen(bar), 10);
  const clipped = clip("\x1b[31mHello World Long String\x1b[0m", 10);
  assert.equal(visibleLen(clipped), 10);
  assert.equal(stripAnsi(clipped).endsWith("…"), true);
  assert.equal(visibleLen(pad("abc", 8)), 8);
});

test("all 4 TUI views render cleanly without throwing", () => {
  const { root, aswapDir } = makeTempWorkspace();
  try {
    const cfg = getDefaultConfig();
    cfg.dataDir = aswapDir;
    const state = {
      config: cfg,
      pctMode: "used",
      agyPayload: readAswapData(aswapDir),
      agyWinFilter: "all",
      agyShowBreakdown: true,
      agyFilter: "all",
      agyQuery: "",
      agySelectedIdx: 0,
      gsbState: {
        loading: false,
        ok: true,
        error: null,
        accounts: [{ id: "acc-1", email: "g@example.com", status: "ok", quota: [{ id: "5h", usagePercentage: 25 }] }],
        quotas: [],
        sessions: [],
        accountStrategy: "rotate",
        updatedAtMs: Date.now(),
      },
      gsbProc: { running: false, status: "idle", scriptPath: "~/gemini-stealth-bridge/start.sh", lines: [] },
      gsbSelectedIdx: 0,
      gsbShowLogs: false,
      openbotState: {
        loading: false,
        vmBusy: false,
        serviceBusy: false,
        ok: true,
        vm: { name: "vm-openbot", running: true, powerState: "VM running" },
        service: { running: true, activeState: "active", pid: 1234 },
        host: { hostname: "vps", memTotalMb: 4096, memAvailMb: 2048, diskUsedPct: "42%", diskAvail: "18G" },
        server: { name: "VPS Azure" },
        agents: [{ id: "a1", name: "Watcher", enabled: true, model: "gemini-4-neon-high" }],
        connectedAccounts: [{ id: "default", email: "alice@example.com", provider: "Antigravity (Gemini)", groups: [] }],
        fetchedAtMs: Date.now(),
      },
      openbotLogs: { loading: false, logs: "line 1\nline 2", error: null, fetchedAtMs: Date.now() },
      agentsSelectedIdx: 0,
      openbotShowLogs: false,
      aswapSettings: { loading: false, error: null, settings: { "run.failover": { value: true, default: true } } },
      configSelectedIdx: 0,
    };

    assert.ok(renderAgyView(state, 100, 30).length > 5);
    assert.ok(renderGsbView(state, 100, 30).length > 4);
    assert.ok(renderAgentsView(state, 100, 30).length > 5);
    assert.ok(renderConfigView(state, 100, 30).length > 5);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
