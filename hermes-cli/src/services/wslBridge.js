import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  extractPortFromUrl,
  getDefaultDataDir,
  inferHomeFromLinuxPath,
  parseRfc3339Ms,
  parseWslUncPath,
} from "./paths.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCRIPTS_DIR = path.resolve(__dirname, "..", "..", "scripts");

export function refreshViaWsl(dataDir, slot = null) {
  const dir = (dataDir || getDefaultDataDir()).trim();
  const wslInfo = parseWslUncPath(dir);
  const pyScript = fs.readFileSync(path.join(SCRIPTS_DIR, "refresh_wsl.py"), "utf8");
  const slotArg =
    slot !== null && slot !== undefined && String(slot).trim() ? String(slot).trim() : "";

  let cmd;
  let args;
  if (process.platform === "win32") {
    cmd = "wsl.exe";
    args = [];
    if (wslInfo && wslInfo.distro) {
      args.push("-d", wslInfo.distro);
    }
    args.push(
      "-e",
      "bash",
      "-lc",
      'export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"; exec python3 - "$1" "$2"',
      "_",
      wslInfo ? wslInfo.linuxPath : "",
      slotArg
    );
  } else {
    cmd = "bash";
    args = [
      "-lc",
      'export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"; exec python3 - "$1" "$2"',
      "_",
      dir,
      slotArg,
    ];
  }

  return new Promise((resolve) => {
    const child = spawn(cmd, args, { windowsHide: true });
    let stdout = "";
    let stderr = "";
    let finished = false;

    const timer = setTimeout(() => {
      if (!finished) {
        finished = true;
        child.kill();
        resolve({
          ok: false,
          error: "Tempo esgotado ao atualizar cotas (agy /usage).",
          output: stdout.trim(),
        });
      }
    }, 180_000);

    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", (err) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      resolve({
        ok: false,
        error: err.message || `Não foi possível iniciar ${cmd}.`,
        output: "",
      });
    });
    child.on("close", (code) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);

      const trimmed = stdout.trim();
      let parsed = null;
      try {
        const lastLine = trimmed.split(/\r?\n/).filter(Boolean).pop();
        if (lastLine && lastLine.startsWith("{")) {
          parsed = JSON.parse(lastLine);
        }
      } catch {
        parsed = null;
      }

      if (parsed) {
        if (parsed.ok) {
          resolve({
            ok: true,
            updated: parsed.updated,
            failed: parsed.failed,
            total: parsed.total,
            errors: parsed.errors || [],
            output: trimmed,
          });
          return;
        }
        resolve({
          ok: false,
          error: parsed.error || (parsed.errors || []).join("; ") || "Falha ao atualizar cotas.",
          output: trimmed,
        });
        return;
      }

      if (code === 0) {
        resolve({ ok: true, output: trimmed });
      } else {
        resolve({
          ok: false,
          error: (stderr || trimmed || `Processo saiu com código ${code}`).trim(),
          output: trimmed,
        });
      }
    });

    child.stdin.end(pyScript, "utf8");
  });
}

function spawnAddAccountHelper(dataDir, mode, alias = "") {
  const dir = (dataDir || getDefaultDataDir()).trim();
  const wslInfo = parseWslUncPath(dir);
  const pyScript = fs.readFileSync(path.join(SCRIPTS_DIR, "add_account_wsl.py"), "utf8");
  const pyB64 = Buffer.from(pyScript, "utf8").toString("base64");
  const bootstrap =
    "import base64,sys; code=base64.b64decode(sys.argv[1]).decode('utf-8'); sys.argv=['add_account_wsl.py']+sys.argv[2:]; exec(compile(code,'add_account_wsl.py','exec'),{'__name__':'__main__'})";
  const bashCmd =
    'export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"; exec python3 -u -c "$1" "$2" "$3" "$4" "$5"';
  const linuxDir = process.platform === "win32" ? (wslInfo ? wslInfo.linuxPath : "") : dir;

  if (process.platform === "win32") {
    const args = [];
    if (wslInfo && wslInfo.distro) {
      args.push("-d", wslInfo.distro);
    }
    args.push("-e", "bash", "-lc", bashCmd, "_", bootstrap, pyB64, mode, linuxDir, alias || "");
    return spawn("wsl.exe", args, { windowsHide: true });
  }

  return spawn(
    "bash",
    ["-lc", bashCmd, "_", bootstrap, pyB64, mode, linuxDir, alias || ""],
    { windowsHide: true }
  );
}

export function addCurrentViaWsl(dataDir, alias = "") {
  return new Promise((resolve) => {
    const child = spawnAddAccountHelper(dataDir, "current", alias);
    let stdout = "";
    let stderr = "";
    let finished = false;

    const timer = setTimeout(() => {
      if (!finished) {
        finished = true;
        child.kill();
        resolve({ ok: false, error: "Tempo esgotado ao executar `aswap add`." });
      }
    }, 60_000);

    child.stdout.on("data", (c) => {
      stdout += c.toString("utf8");
    });
    child.stderr.on("data", (c) => {
      stderr += c.toString("utf8");
    });
    child.on("error", (err) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      resolve({ ok: false, error: err.message || "Não foi possível iniciar o processo." });
    });
    child.on("close", (code) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      const lines = stdout.trim().split(/\r?\n/).filter(Boolean);
      for (let i = lines.length - 1; i >= 0; i--) {
        if (lines[i].startsWith("{")) {
          try {
            const parsed = JSON.parse(lines[i]);
            resolve({
              ok: Boolean(parsed.ok),
              message: parsed.message || null,
              error: parsed.error || null,
              slot: parsed.slot ?? null,
            });
            return;
          } catch {
            // keep scanning
          }
        }
      }
      resolve({
        ok: code === 0,
        message: code === 0 ? stdout.trim() : null,
        error:
          code === 0 ? null : (stderr || stdout || `Erro ao executar aswap add (${code})`).trim(),
      });
    });
    child.stdin.end();
  });
}

export function startOAuthAddViaWsl(dataDir, alias, onEvent) {
  const child = spawnAddAccountHelper(dataDir, "oauth", alias);
  let buf = "";
  let stderr = "";
  let doneSent = false;

  const emitOnceDone = (evt) => {
    if (doneSent) return;
    doneSent = true;
    onEvent(evt);
  };

  child.stdout.on("data", (chunk) => {
    buf += chunk.toString("utf8");
    const lines = buf.split(/\r?\n/);
    buf = lines.pop() || "";
    for (const ln of lines) {
      const s = ln.trim();
      if (!s || !s.startsWith("{")) continue;
      try {
        const evt = JSON.parse(s);
        if (evt.event === "done") {
          emitOnceDone(evt);
        } else {
          onEvent(evt);
        }
      } catch {
        // ignore non-JSON output
      }
    }
  });

  child.stderr.on("data", (chunk) => {
    stderr += chunk.toString("utf8");
  });

  child.on("error", (err) => {
    emitOnceDone({
      event: "done",
      ok: false,
      error: err.message || "Não foi possível iniciar o processo OAuth.",
    });
  });

  child.on("close", (code) => {
    emitOnceDone({
      event: "done",
      ok: code === 0,
      error: code === 0 ? null : stderr.trim() || `Processo encerrado (código ${code}).`,
    });
  });

  return {
    submitCode(code) {
      if (child.exitCode === null && child.stdin.writable) {
        child.stdin.write(String(code).trim() + "\n", "utf8");
        return true;
      }
      return false;
    },
    cancel() {
      doneSent = true;
      if (child.exitCode === null) {
        child.kill();
      }
    },
  };
}

export function runAswapCli(dataDir, cliArgs, timeoutMs = 30_000) {
  const dir = (dataDir || getDefaultDataDir()).trim();
  const wslInfo = parseWslUncPath(dir);
  const linuxDir = process.platform === "win32" ? (wslInfo ? wslInfo.linuxPath : "") : dir;
  const script =
    'export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"; if [ -n "$1" ]; then export ASWAP_HOME="$1"; fi; shift; exec aswap "$@"';

  let cmd;
  let args;
  if (process.platform === "win32") {
    cmd = "wsl.exe";
    args = [];
    if (wslInfo && wslInfo.distro) {
      args.push("-d", wslInfo.distro);
    }
    args.push("-e", "bash", "-lc", script, "_", linuxDir, ...cliArgs);
  } else {
    cmd = "bash";
    args = ["-lc", script, "_", linuxDir, ...cliArgs];
  }

  return new Promise((resolve) => {
    const child = spawn(cmd, args, { windowsHide: true });
    let stdout = "";
    let stderr = "";
    let finished = false;

    const timer = setTimeout(() => {
      if (!finished) {
        finished = true;
        child.kill();
        resolve({
          ok: false,
          code: -1,
          stdout: stdout.trim(),
          stderr: "Tempo esgotado ao executar comando no aswap.",
        });
      }
    }, timeoutMs);

    child.stdout.on("data", (c) => {
      stdout += c.toString("utf8");
    });
    child.stderr.on("data", (c) => {
      stderr += c.toString("utf8");
    });
    child.on("error", (err) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      resolve({
        ok: false,
        code: -1,
        stdout: "",
        stderr: err.message || `Não foi possível iniciar ${cmd}.`,
      });
    });
    child.on("close", (code) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      resolve({
        ok: code === 0,
        code,
        stdout: stdout.trim(),
        stderr: stderr.trim(),
      });
    });

    child.stdin.end();
  });
}

export async function removeAccountViaWsl(dataDir, targetSlot) {
  const slotNum = Number(targetSlot);
  if (!Number.isInteger(slotNum) || slotNum < 1) {
    return {
      ok: false,
      slot: null,
      error: "Número de slot inválido para remoção.",
    };
  }
  const res = await runAswapCli(dataDir, ["remove", String(slotNum)], 25_000);
  if (!res.ok) {
    return {
      ok: false,
      slot: slotNum,
      error: (res.stderr || res.stdout || `Falha ao remover conta #${slotNum}.`).replace(
        /^aswap:\s*/i,
        ""
      ),
    };
  }
  return {
    ok: true,
    slot: slotNum,
    message: res.stdout || `Conta #${slotNum} removida do aswap.`,
  };
}

export async function getAswapStatusViaWsl(dataDir) {
  const res = await runAswapCli(dataDir, ["status", "--json"], 8_000);
  if (!res.ok || !res.stdout) {
    return null;
  }
  try {
    const parsed = JSON.parse(res.stdout);
    const rawInstances = Array.isArray(parsed.runningInstances) ? parsed.runningInstances : [];
    const runningInstances = rawInstances.map((inst) => ({
      pid: Number(inst.pid) || null,
      mode: inst.mode || "TUI",
      cwd: inst.cwd || null,
      slot:
        inst.accountNumber !== null &&
        inst.accountNumber !== undefined &&
        Number.isInteger(Number(inst.accountNumber))
          ? Number(inst.accountNumber)
          : null,
      account: inst.account || null,
      startedAtMs: parseRfc3339Ms(inst.startedAt),
    }));
    return {
      ok: true,
      signedIn: Boolean(parsed.signedIn),
      managed: Boolean(parsed.managed),
      email: parsed.email || null,
      activeAccountNumber:
        parsed.activeAccountNumber !== null && parsed.activeAccountNumber !== undefined
          ? Number(parsed.activeAccountNumber)
          : null,
      runningInstances,
    };
  } catch {
    return null;
  }
}

export async function getAswapSettingsViaWsl(dataDir) {
  const res = await runAswapCli(dataDir, ["config", "--json"], 20_000);
  if (!res.ok) {
    return {
      ok: false,
      error: (res.stderr || res.stdout || "Falha ao ler `aswap config --json`.").replace(
        /^aswap:\s*/i,
        ""
      ),
      settings: null,
    };
  }
  try {
    const parsed = JSON.parse(res.stdout);
    return { ok: true, settings: parsed };
  } catch (err) {
    return {
      ok: false,
      error: `Resposta inválida de aswap config: ${err.message}`,
      settings: null,
    };
  }
}

export async function setAswapSettingViaWsl(dataDir, key, value) {
  const strVal = typeof value === "boolean" ? (value ? "true" : "false") : String(value ?? "");
  const res = await runAswapCli(dataDir, ["config", "set", String(key), strVal], 20_000);
  if (!res.ok) {
    return {
      ok: false,
      error: (res.stderr || res.stdout || `Falha ao alterar ${key}.`).replace(/^aswap:\s*/i, ""),
      settings: null,
    };
  }
  const fresh = await getAswapSettingsViaWsl(dataDir);
  return {
    ok: true,
    output: res.stdout,
    settings: fresh.ok ? fresh.settings : null,
  };
}

export async function unsetAswapSettingViaWsl(dataDir, key) {
  const res = await runAswapCli(dataDir, ["config", "unset", String(key)], 20_000);
  if (!res.ok) {
    return {
      ok: false,
      error: (res.stderr || res.stdout || `Falha ao resetar ${key}.`).replace(/^aswap:\s*/i, ""),
      settings: null,
    };
  }
  const fresh = await getAswapSettingsViaWsl(dataDir);
  return {
    ok: true,
    output: res.stdout,
    settings: fresh.ok ? fresh.settings : null,
  };
}

function sendSignalToWslPid(distro, wslPid, signal = "TERM", pidFile = "") {
  const pidNum = Number(wslPid);
  const sig = signal === "INT" ? "INT" : signal === "KILL" ? "KILL" : "TERM";
  const killScript = [
    'PID="$1"',
    'SIG="$2"',
    'PFILE="$3"',
    'if [ -z "$PID" ] && [ -n "$PFILE" ] && [ -f "$PFILE" ]; then PID="$(cat "$PFILE" 2>/dev/null || true)"; fi',
    'if [ -n "$PID" ] && [ "$PID" -gt 1 ] 2>/dev/null; then',
    '  kill -s "$SIG" -- "-$PID" 2>/dev/null || kill -s "$SIG" "$PID" 2>/dev/null || true',
    "fi",
    'if [ "$SIG" = "KILL" ] && [ -n "$PFILE" ]; then rm -f "$PFILE" 2>/dev/null || true; fi',
  ].join("\n");

  const pidArg = Number.isInteger(pidNum) && pidNum > 1 ? String(pidNum) : "";
  if (!pidArg && !pidFile) return Promise.resolve(false);

  return new Promise((resolve) => {
    let cmd;
    let args;
    if (process.platform === "win32") {
      cmd = "wsl.exe";
      args = [];
      if (distro) args.push("-d", distro);
      args.push("-e", "bash", "-c", killScript, "_", pidArg, sig, pidFile || "");
    } else {
      cmd = "bash";
      args = ["-c", killScript, "_", pidArg, sig, pidFile || ""];
    }
    try {
      const killer = spawn(cmd, args, { windowsHide: true, stdio: "ignore" });
      let done = false;
      const timer = setTimeout(() => {
        if (!done) {
          done = true;
          try {
            killer.kill();
          } catch {
            // ignore
          }
          resolve(false);
        }
      }, 4000);
      killer.once("error", () => {
        if (!done) {
          done = true;
          clearTimeout(timer);
          resolve(false);
        }
      });
      killer.once("close", () => {
        if (!done) {
          done = true;
          clearTimeout(timer);
          resolve(true);
        }
      });
    } catch {
      resolve(false);
    }
  });
}

export function startGsbTerminalViaWsl(dataDir, opts = {}, onEvent = () => {}) {
  const dir = (dataDir || getDefaultDataDir()).trim();
  const wslInfo = parseWslUncPath(dir);
  const distro =
    process.platform === "win32" ? (wslInfo && wslInfo.distro ? wslInfo.distro : "Ubuntu") : null;
  const fallbackHome =
    process.platform === "win32"
      ? inferHomeFromLinuxPath(wslInfo ? wslInfo.linuxPath : "")
      : os.homedir();
  const customScript = typeof opts.scriptPath === "string" ? opts.scriptPath.trim() : "";
  const portArg = extractPortFromUrl(opts.baseUrl) || "";
  const runId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const pidFile = `/tmp/hermes-gsb-${runId}.pid`;

  const launchScript = [
    'export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/local/go/bin:$HOME/go/bin:$PATH"',
    'SCRIPT="$1"',
    'FALLBACK_HOME="$2"',
    'PORT_ARG="$3"',
    'PID_FILE="$4"',
    'if [ -n "$SCRIPT" ]; then',
    '  case "$SCRIPT" in "~/"*) SCRIPT="$HOME/${SCRIPT#"~/"}" ;; esac',
    "else",
    '  if [ -f "$HOME/gemini-stealth-bridge/start.sh" ]; then',
    '    SCRIPT="$HOME/gemini-stealth-bridge/start.sh"',
    '  elif [ -n "$FALLBACK_HOME" ] && [ -f "$FALLBACK_HOME/gemini-stealth-bridge/start.sh" ]; then',
    '    SCRIPT="$FALLBACK_HOME/gemini-stealth-bridge/start.sh"',
    "  else",
    '    SCRIPT="$HOME/gemini-stealth-bridge/start.sh"',
    "  fi",
    "fi",
    'if [ ! -f "$SCRIPT" ]; then',
    '  echo "[hermes] erro: start.sh não encontrado em $SCRIPT" >&2',
    "  exit 127",
    "fi",
    'if [ -n "$PORT_ARG" ]; then',
    '  export PORT="$PORT_ARG"',
    "fi",
    'echo "$$" > "$PID_FILE"',
    'printf "__HERMES_GSB_META__:%s:%s\\n" "$$" "$SCRIPT"',
    'exec bash "$SCRIPT"',
  ].join("\n");

  let cmd;
  let args;
  if (process.platform === "win32") {
    cmd = "wsl.exe";
    args = [];
    if (wslInfo && wslInfo.distro) {
      args.push("-d", wslInfo.distro);
    }
    args.push("-e", "bash", "-lc", launchScript, "_", customScript, fallbackHome, portArg, pidFile);
  } else {
    cmd = "bash";
    args = ["-lc", launchScript, "_", customScript, fallbackHome, portArg, pidFile];
  }

  const child = spawn(cmd, args, {
    windowsHide: true,
    detached: process.platform !== "win32",
    stdio: ["pipe", "pipe", "pipe"],
  });

  let wslPid = null;
  let resolvedScript = customScript || "~/gemini-stealth-bridge/start.sh";
  let closed = false;
  let stopping = false;
  let metaBuffer = "";
  let metaResolved = false;
  let exitFallbackTimer = null;

  const emit = (evt) => {
    try {
      onEvent(evt);
    } catch {
      // ignore listener errors
    }
  };

  const finalizeExit = (code, signal) => {
    if (exitFallbackTimer) {
      clearTimeout(exitFallbackTimer);
      exitFallbackTimer = null;
    }
    if (metaBuffer) {
      emit({ type: "output", stream: "stdout", data: metaBuffer, ts: Date.now() });
      metaBuffer = "";
    }
    if (closed) return;
    closed = true;
    sendSignalToWslPid(wslInfo ? wslInfo.distro : null, null, "KILL", pidFile).catch(() => {});
    emit({ type: "exit", code: code ?? null, signal: signal || null, ts: Date.now() });
  };

  child.stdout.on("data", (buf) => {
    let text = buf.toString("utf8");
    if (!metaResolved) {
      metaBuffer += text;
      const nlIdx = metaBuffer.indexOf("\n");
      if (nlIdx < 0 && metaBuffer.length < 512) return;
      metaResolved = true;
      const firstLine = nlIdx >= 0 ? metaBuffer.slice(0, nlIdx).replace(/\r$/, "") : metaBuffer;
      const rest = nlIdx >= 0 ? metaBuffer.slice(nlIdx + 1) : "";
      metaBuffer = "";
      const metaMatch = firstLine.match(/^__HERMES_GSB_META__:(\d+):(.*)$/);
      if (metaMatch) {
        wslPid = Number(metaMatch[1]) || null;
        if (metaMatch[2] && metaMatch[2].trim()) {
          resolvedScript = metaMatch[2].trim();
        }
        emit({
          type: "meta",
          wslPid,
          scriptPath: resolvedScript,
          distro,
          port: portArg || "20133",
          ts: Date.now(),
        });
        text = rest;
      } else {
        text = nlIdx >= 0 ? `${firstLine}\n${rest}` : firstLine;
      }
    }
    if (text) {
      emit({ type: "output", stream: "stdout", data: text, ts: Date.now() });
    }
  });

  child.stderr.on("data", (buf) => {
    const text = buf.toString("utf8");
    if (text) {
      emit({ type: "output", stream: "stderr", data: text, ts: Date.now() });
    }
  });

  child.on("error", (err) => {
    if (closed) return;
    emit({
      type: "output",
      stream: "stderr",
      data: `[hermes] falha ao iniciar processo (${cmd}): ${err.message || err}\n`,
      ts: Date.now(),
    });
    finalizeExit(-1, null);
  });

  child.on("exit", (code, signal) => {
    if (closed || exitFallbackTimer) return;
    exitFallbackTimer = setTimeout(() => {
      finalizeExit(code, signal);
    }, 250);
  });

  child.on("close", (code, signal) => {
    finalizeExit(code, signal);
  });

  return {
    distro,
    port: portArg || "20133",
    get wslPid() {
      return wslPid;
    },
    get scriptPath() {
      return resolvedScript;
    },
    get running() {
      return !closed && child.exitCode === null;
    },
    sendInput(text) {
      if (closed || child.exitCode !== null || !child.stdin || !child.stdin.writable) {
        return false;
      }
      child.stdin.write(String(text), "utf8");
      return true;
    },
    async interrupt() {
      if (closed) return false;
      emit({
        type: "output",
        stream: "system",
        data: "[hermes] enviando SIGINT (Ctrl+C) para o GSB...\n",
        ts: Date.now(),
      });
      await sendSignalToWslPid(wslInfo ? wslInfo.distro : null, wslPid, "INT", pidFile);
      return true;
    },
    async stop() {
      if (closed || stopping) return true;
      stopping = true;
      emit({
        type: "output",
        stream: "system",
        data: "[hermes] encerrando gemini-stealth-bridge (SIGTERM)...\n",
        ts: Date.now(),
      });
      await sendSignalToWslPid(wslInfo ? wslInfo.distro : null, wslPid, "TERM", pidFile);
      const waitClosed = new Promise((resolve) => {
        if (closed || child.exitCode !== null) return resolve(true);
        const timer = setTimeout(() => resolve(false), 1800);
        child.once("close", () => {
          clearTimeout(timer);
          resolve(true);
        });
      });
      const exitedGracefully = await waitClosed;
      if (!exitedGracefully && !closed) {
        await sendSignalToWslPid(wslInfo ? wslInfo.distro : null, wslPid, "KILL", pidFile);
        try {
          child.kill("SIGKILL");
        } catch {
          try {
            child.kill();
          } catch {
            // ignore
          }
        }
      }
      return true;
    },
  };
}
