import { spawn } from "node:child_process";
import { getDefaultDataDir, parseWslUncPath } from "./paths.js";
import { DEFAULT_OPENBOT_CONFIG, sanitizeOpenBotConfig } from "../config.js";

export { DEFAULT_OPENBOT_CONFIG, sanitizeOpenBotConfig };

function runWslBash(dataDir, script, scriptArgs = [], { timeoutMs = 25_000, stdinText = null } = {}) {
  const dir = (dataDir || getDefaultDataDir()).trim();
  const wslInfo = parseWslUncPath(dir);

  let cmd;
  let args;
  if (process.platform === "win32") {
    cmd = "wsl.exe";
    args = [];
    if (wslInfo && wslInfo.distro) {
      args.push("-d", wslInfo.distro);
    }
    args.push("-e", "bash", "-lc", script, "_", ...scriptArgs);
  } else {
    cmd = "bash";
    args = ["-lc", script, "_", ...scriptArgs];
  }

  return new Promise((resolve) => {
    const child = spawn(cmd, args, { windowsHide: true });
    let stdout = "";
    let stderr = "";
    let finished = false;

    const timer = setTimeout(() => {
      if (!finished) {
        finished = true;
        try {
          child.kill();
        } catch {
          // ignore
        }
        resolve({
          ok: false,
          code: -1,
          stdout: stdout.trim(),
          stderr: "Tempo esgotado ao executar comando remoto.",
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

    if (stdinText !== null && stdinText !== undefined) {
      child.stdin.end(String(stdinText), "utf8");
    } else {
      child.stdin.end();
    }
  });
}

export async function getAzureVmStatus(dataDir, cfgInput = {}) {
  const cfg = sanitizeOpenBotConfig(cfgInput);
  const script = [
    'export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"',
    'if ! command -v az >/dev/null 2>&1; then',
    '  echo "Azure CLI (az) não encontrada no PATH." >&2',
    "  exit 127",
    "fi",
    'exec az vm show -g "$1" -n "$2" --show-details --query "{name:name, size:hardwareProfile.vmSize, location:location, powerState:powerState, publicIps:publicIps, priority:priority}" -o json',
  ].join("\n");

  const res = await runWslBash(dataDir, script, [cfg.resourceGroup, cfg.vmName], {
    timeoutMs: 25_000,
  });

  if (!res.ok) {
    return {
      ok: false,
      error: res.stderr || res.stdout || "Falha ao consultar status da VM na Azure.",
      vm: null,
    };
  }

  try {
    const parsed = JSON.parse(res.stdout);
    const powerState = String(parsed.powerState || "Unknown");
    const low = powerState.toLowerCase();
    return {
      ok: true,
      error: null,
      vm: {
        name: parsed.name || cfg.vmName,
        resourceGroup: cfg.resourceGroup,
        size: parsed.size || null,
        location: parsed.location || null,
        priority: parsed.priority || null,
        powerState,
        running: low.includes("running"),
        deallocated: low.includes("deallocated"),
        stopped: low.includes("stopped") || low.includes("deallocated"),
        starting: low.includes("starting"),
        publicIps: parsed.publicIps || cfg.sshHost || null,
      },
    };
  } catch (err) {
    return {
      ok: false,
      error: `Resposta inválida do Azure CLI: ${err.message}`,
      vm: null,
    };
  }
}

export async function runAzureVmAction(dataDir, action, cfgInput = {}) {
  const cfg = sanitizeOpenBotConfig(cfgInput);
  const cleanAction = action === "start" || action === "stop" ? action : null;
  if (!cleanAction) {
    return { ok: false, error: "Ação inválida para a VM Azure (use 'start' ou 'stop')." };
  }

  const azSubcmd = cleanAction === "start" ? "start" : "deallocate";
  const script = [
    'export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"',
    'if ! command -v az >/dev/null 2>&1; then',
    '  echo "Azure CLI (az) não encontrada no PATH." >&2',
    "  exit 127",
    "fi",
    'az vm "$1" -g "$2" -n "$3" -o none',
  ].join("\n");

  const res = await runWslBash(dataDir, script, [azSubcmd, cfg.resourceGroup, cfg.vmName], {
    timeoutMs: 180_000,
  });

  if (!res.ok) {
    return {
      ok: false,
      error: res.stderr || res.stdout || `Falha ao executar az vm ${azSubcmd}.`,
    };
  }

  const statusRes = await getAzureVmStatus(dataDir, cfg);
  return {
    ok: true,
    action: cleanAction,
    message:
      cleanAction === "start"
        ? `VM ${cfg.vmName} iniciada! Aguarde ~30–60s para o openbot.service ficar pronto.`
        : `VM ${cfg.vmName} desalocada — cobrança de compute pausada.`,
    vm: statusRes.ok ? statusRes.vm : null,
  };
}

const REMOTE_INSPECT_PY = String.raw`
import base64, concurrent.futures, json, os, re, shutil, socket, sqlite3, subprocess, sys, tempfile, time, urllib.error, urllib.parse, urllib.request
from datetime import datetime
from pathlib import Path

CONFIG_DIR = Path(sys.argv[1] if len(sys.argv) > 1 and sys.argv[1] else "/var/lib/openbot/.config/OpenBot")
FETCH_QUOTAS = (sys.argv[2] != "0") if len(sys.argv) > 2 else True
SENSITIVE_RE = re.compile(r"(token|secret|password|passwd|api[_-]?key|cookie|credential|private[_-]?key|refresh|authorization|session[_-]?id)", re.I)
LOAD_CODE_ASSIST_HOSTS = ("daily-cloudcode-pa.googleapis.com", "cloudcode-pa.googleapis.com")
MODELS_PREFIX = "models within this group:"
WINDOW_SHORT = {"5h": "5h", "daily": "1d", "weekly": "7d"}
WINDOW_RANK = {"5h": 0, "1d": 1, "7d": 2}
BUCKET_LABELS = {
    "gemini-5h": "Gemini 5h",
    "gemini-weekly": "Gemini 7d",
    "3p-5h": "Claude/GPT 5h",
    "3p-weekly": "Claude/GPT 7d",
}

def run_cmd(args, timeout=8):
    try:
        r = subprocess.run(args, capture_output=True, text=True, timeout=timeout)
        return r.returncode, (r.stdout or "").strip(), (r.stderr or "").strip()
    except Exception as e:
        return -1, "", str(e)

def parse_rfc3339_ms(value):
    if not isinstance(value, str) or not value:
        return None
    s = value.replace("Z", "+00:00")
    if "." in s:
        head, rest = s.split(".", 1)
        cut = len(rest)
        for i, ch in enumerate(rest):
            if not ch.isdigit():
                cut = i
                break
        s = head + "." + rest[:min(cut, 6)] + rest[cut:]
    try:
        ms = int(round(datetime.fromisoformat(s).timestamp() * 1000))
        return ms if ms > 0 else None
    except ValueError:
        return None

def jwt_claims(token):
    if not isinstance(token, str) or token.count(".") < 2:
        return {}
    part = token.split(".")[1]
    part += "=" * (-len(part) % 4)
    try:
        return json.loads(base64.urlsafe_b64decode(part.encode()).decode("utf-8"))
    except Exception:
        return {}

def redact(obj, depth=0):
    if depth > 6:
        return None
    if isinstance(obj, dict):
        out = {}
        for k, v in obj.items():
            if SENSITIVE_RE.search(str(k)):
                continue
            out[k] = redact(v, depth + 1)
        return out
    if isinstance(obj, list):
        return [redact(x, depth + 1) for x in obj[:60]]
    if isinstance(obj, str) and len(obj) > 600:
        return obj[:600] + "..."
    return obj

def read_service():
    rc, out, _ = run_cmd([
        "systemctl", "show", "openbot.service",
        "--property=ActiveState,SubState,MainPID,ActiveEnterTimestamp,MemoryCurrent,Description",
        "--no-page"
    ])
    info = {}
    for ln in out.splitlines():
        if "=" in ln:
            k, v = ln.split("=", 1)
            info[k.strip()] = v.strip()
    active_state = info.get("ActiveState") or "unknown"
    mem_raw = info.get("MemoryCurrent") or ""
    mem_bytes = int(mem_raw) if mem_raw.isdigit() and int(mem_raw) < 10**14 else None
    pid_raw = info.get("MainPID") or ""
    pid = int(pid_raw) if pid_raw.isdigit() and int(pid_raw) > 0 else None
    return {
        "activeState": active_state,
        "subState": info.get("SubState") or "",
        "running": active_state == "active",
        "pid": pid,
        "since": info.get("ActiveEnterTimestamp") or None,
        "memoryBytes": mem_bytes,
        "description": info.get("Description") or "OpenBot Server",
    }

def read_host():
    mem_total_mb = None
    mem_avail_mb = None
    try:
        mem_map = {}
        for ln in Path("/proc/meminfo").read_text(encoding="utf-8", errors="ignore").splitlines():
            parts = ln.split(":")
            if len(parts) == 2:
                num = parts[1].strip().split()[0]
                if num.isdigit():
                    mem_map[parts[0].strip()] = int(num)
        if "MemTotal" in mem_map:
            mem_total_mb = round(mem_map["MemTotal"] / 1024)
        if "MemAvailable" in mem_map:
            mem_avail_mb = round(mem_map["MemAvailable"] / 1024)
    except Exception:
        pass
    _, up_out, _ = run_cmd(["uptime", "-p"])
    _, df_out, _ = run_cmd(["df", "-h", "--output=pcent,avail,size", "/"])
    disk_used_pct = None
    disk_avail = None
    df_lines = [x.strip() for x in df_out.splitlines() if x.strip()]
    if len(df_lines) >= 2:
        cols = df_lines[1].split()
        if len(cols) >= 2:
            disk_used_pct = cols[0]
            disk_avail = cols[1]
    return {
        "hostname": socket.gethostname(),
        "uptimeText": up_out or None,
        "memTotalMb": mem_total_mb,
        "memAvailMb": mem_avail_mb,
        "diskUsedPct": disk_used_pct,
        "diskAvail": disk_avail,
    }

def detect_version():
    for candidate in (Path("/opt/OpenBot/package.json"), Path("/opt/OpenBot/version.json")):
        if candidate.is_file():
            try:
                data = json.loads(candidate.read_text(encoding="utf-8", errors="ignore"))
                if isinstance(data, dict) and data.get("version"):
                    return str(data["version"])
            except Exception:
                pass
    rc, out, _ = run_cmd(["openbot", "--version"])
    if rc == 0 and out:
        return out.splitlines()[0].strip()
    return None

def find_agy_binary():
    direct = shutil.which("agy")
    if direct:
        return [direct]
    for p in (
        Path("/var/lib/openbot/.local/bin/agy"),
        Path("/usr/local/bin/agy"),
        Path("/opt/OpenBot/bin/agy"),
        Path("/home/marlon/.local/bin/agy"),
    ):
        if p.is_file() and os.access(p, os.X_OK):
            return [str(p)]
    return None

def parse_models_desc(description):
    if not description or not isinstance(description, str):
        return []
    low = description.lower()
    idx = low.find(MODELS_PREFIX)
    if idx < 0:
        return []
    tail = description[idx + len(MODELS_PREFIX):].split("\n", 1)[0]
    return [m.strip().rstrip(".") for m in tail.split(",") if m.strip().rstrip(".")]

def parse_response_fractions(resp):
    out = {}
    text = resp.get("response") if isinstance(resp, dict) else None
    if not isinstance(text, str) or not text.strip():
        return out
    for line in text.splitlines():
        parts = line.split("\t")
        if len(parts) < 3:
            continue
        grp, name, pct_str = parts[0].strip().lower(), parts[1].strip().lower(), parts[2].strip()
        if pct_str.endswith("%"):
            try:
                pct = float(pct_str[:-1].replace(",", "."))
                out[(grp, name)] = max(0.0, min(1.0, pct / 100.0))
            except ValueError:
                pass
    return out

def normalize_agy_groups(resp):
    if not isinstance(resp, dict):
        return []
    raw_groups = resp.get("groups")
    if raw_groups is None and isinstance(resp.get("command"), dict):
        raw_groups = resp.get("command", {}).get("data", {}).get("groups")
    resp_fractions = parse_response_fractions(resp)
    groups = []
    for g in raw_groups or []:
        g_name = g.get("displayName") or g.get("display_name") or g.get("name") or "Modelos"
        buckets = []
        for b in g.get("buckets") or []:
            if not isinstance(b, dict) or b.get("disabled"):
                continue
            rem = b.get("remainingFraction")
            if rem is None:
                rem = b.get("remaining_fraction")
            b_id = b.get("bucketId") or b.get("bucket_id") or b.get("id") or ""
            b_win = b.get("window") or ""
            b_reset = b.get("resetTime") or b.get("reset_time") or ""
            b_name = b.get("name") or b.get("displayName") or ""
            if rem is None:
                rem = resp_fractions.get((g_name.lower(), b_name.lower()))
            if rem is None:
                if b_id and (b_win or b_reset):
                    rem = 0.0
                else:
                    continue
            clamped_rem = max(0.0, min(1.0, float(rem)))
            raw_used = (1.0 - clamped_rem) * 100.0
            used_pct = max(0.0, min(100.0, round(raw_used, 1)))
            rem_pct = max(0.0, min(100.0, round(clamped_rem * 100.0, 1)))
            short_win = WINDOW_SHORT.get(b_win) or ("7d" if b_id.endswith("weekly") else ("5h" if b_id.endswith("5h") else (b_win or "?")))
            lbl = BUCKET_LABELS.get(b_id) or f"{g_name} {short_win}".strip()
            buckets.append({
                "id": b_id,
                "window": short_win,
                "label": lbl,
                "usedPct": used_pct,
                "remainingPct": rem_pct,
                "hasUsage": raw_used > 1e-4,
                "exhausted": clamped_rem <= 1e-6 or used_pct >= 100,
                "resetsAtMs": parse_rfc3339_ms(b_reset),
            })
        buckets.sort(key=lambda x: WINDOW_RANK.get(x["window"], 9))
        if buckets:
            exhausted_b = [b for b in buckets if b["exhausted"] or b["usedPct"] >= 100]
            groups.append({
                "name": g_name,
                "models": g.get("models") if isinstance(g.get("models"), list) else parse_models_desc(g.get("description")),
                "available": len(exhausted_b) == 0,
                "buckets": buckets,
            })
    return groups

def classify_plan(resp):
    if not isinstance(resp, dict):
        return None
    paid = resp.get("paidTier") if isinstance(resp.get("paidTier"), dict) else None
    curr = resp.get("currentTier") if isinstance(resp.get("currentTier"), dict) else None
    for tier, is_paid in ((paid, True), (curr, False)):
        if tier and (tier.get("id") or tier.get("name")):
            tid = str(tier.get("id") or "")
            tname = str(tier.get("name") or tid)
            low = f"{tid} {tname}".lower()
            if "ultra" in low:
                return {"kind": "ultra", "id": tid, "name": tname, "label": "Ultra"}
            if "pro" in low:
                return {"kind": "pro", "id": tid, "name": tname, "label": "Pro"}
            if not is_paid and ("free" in low or tid == "free-tier"):
                return {"kind": "free", "id": tid, "name": tname, "label": "Sem plano"}
            return {"kind": "paid", "id": tid, "name": tname, "label": tname}
    if "allowedTiers" in resp or "ineligibleTiers" in resp:
        return {"kind": "free", "id": "free-tier", "name": "Free", "label": "Sem plano"}
    return None

def refresh_google_token_in_memory(cred_obj):
    tok = cred_obj.get("token") if isinstance(cred_obj.get("token"), dict) else cred_obj
    if not isinstance(tok, dict):
        return None
    access = tok.get("access_token") or tok.get("accessToken")
    expiry = tok.get("expiry") or tok.get("expires_at") or tok.get("expiresAt")
    exp_ms = None
    if isinstance(expiry, (int, float)):
        exp_ms = int(expiry * 1000) if expiry < 1e12 else int(expiry)
    elif isinstance(expiry, str):
        exp_ms = parse_rfc3339_ms(expiry)
    now_ms = int(time.time() * 1000)
    if access and (exp_ms is None or exp_ms > now_ms + 60_000):
        return access
    refresh = tok.get("refresh_token") or tok.get("refreshToken")
    client_id = tok.get("client_id") or tok.get("clientId") or cred_obj.get("client_id") or cred_obj.get("clientId")
    client_secret = tok.get("client_secret") or tok.get("clientSecret") or cred_obj.get("client_secret") or cred_obj.get("clientSecret")
    if refresh and client_id:
        form = {"grant_type": "refresh_token", "refresh_token": refresh, "client_id": client_id}
        if client_secret:
            form["client_secret"] = client_secret
        req = urllib.request.Request(
            "https://oauth2.googleapis.com/token",
            data=urllib.parse.urlencode(form).encode("utf-8"),
            method="POST",
            headers={"Content-Type": "application/x-www-form-urlencoded"},
        )
        try:
            with urllib.request.urlopen(req, timeout=10) as resp:
                refreshed = json.loads(resp.read().decode("utf-8"))
            if refreshed.get("access_token"):
                return refreshed["access_token"]
        except Exception:
            pass
    return access

def fetch_cloudcode_quota_direct(access_token):
    if not access_token:
        return None, None, None, "Sem access_token válido"
    headers = {
        "Authorization": f"Bearer {access_token}",
        "Content-Type": "application/json",
        "User-Agent": "antigravity/1.5.16",
    }
    plan = None
    project = None
    last_err = None
    for host in LOAD_CODE_ASSIST_HOSTS:
        try:
            req = urllib.request.Request(
                f"https://{host}/v1internal:loadCodeAssist",
                data=json.dumps({"metadata": {"ideType": "ANTIGRAVITY"}}).encode("utf-8"),
                method="POST",
                headers=headers,
            )
            with urllib.request.urlopen(req, timeout=10) as resp:
                lca = json.loads(resp.read().decode("utf-8"))
            plan = classify_plan(lca) or plan
            proj = lca.get("cloudaicompanionProject")
            if isinstance(proj, str) and proj.strip():
                project = proj.strip()
            elif isinstance(proj, dict) and proj.get("id"):
                project = str(proj["id"]).strip()
        except urllib.error.HTTPError as he:
            last_err = f"HTTP {he.code} em loadCodeAssist"
            continue
        except Exception as e:
            last_err = str(e)
            continue

        try:
            body = {"project": project} if project else {}
            req2 = urllib.request.Request(
                f"https://{host}/v1internal:fetchAvailableModels",
                data=json.dumps(body).encode("utf-8"),
                method="POST",
                headers=headers,
            )
            with urllib.request.urlopen(req2, timeout=10) as resp2:
                mdata = json.loads(resp2.read().decode("utf-8"))
            models_map = mdata.get("models") if isinstance(mdata, dict) else None
            if not isinstance(models_map, dict) or not models_map:
                continue
            grouped = {
                "claude": {"name": "Claude and GPT models", "models": [], "rem": None, "reset_ms": None, "bid": "3p-5h"},
                "gemini": {"name": "Gemini Models", "models": [], "rem": None, "reset_ms": None, "bid": "gemini-5h"},
                "argon": {"name": "Gemini 4 Argon", "models": [], "rem": None, "reset_ms": None, "bid": "argon-weekly"},
            }
            for mid, info in models_map.items():
                if not isinstance(info, dict):
                    continue
                dname = str(info.get("displayName") or mid)
                low = f"{mid} {dname}".lower()
                if any(tok in low for tok in ("claude", "opus", "sonnet", "haiku", "gpt", "oss")):
                    gkey = "claude"
                elif "argon" in low or "g1-pro" in low:
                    gkey = "argon"
                elif any(tok in low for tok in ("gemini", "neon", "carbon", "hydrogen", "flash")):
                    gkey = "gemini"
                else:
                    continue
                if dname not in grouped[gkey]["models"]:
                    grouped[gkey]["models"].append(dname)
                qi = info.get("quotaInfo")
                if isinstance(qi, dict):
                    rem = qi.get("remainingFraction")
                    rt = qi.get("resetTime")
                    if rem is None and rt:
                        rem = 0.0
                    if rem is not None:
                        rem_f = max(0.0, min(1.0, float(rem)))
                        if grouped[gkey]["rem"] is None or rem_f < grouped[gkey]["rem"]:
                            grouped[gkey]["rem"] = rem_f
                    rt_ms = parse_rfc3339_ms(rt)
                    if rt_ms and (grouped[gkey]["reset_ms"] is None or rt_ms < grouped[gkey]["reset_ms"]):
                        grouped[gkey]["reset_ms"] = rt_ms

            out_groups = []
            for gkey in ("claude", "gemini", "argon"):
                g = grouped[gkey]
                if g["rem"] is None:
                    continue
                clamped_rem = g["rem"]
                raw_used = (1.0 - clamped_rem) * 100.0
                used_pct = max(0.0, min(100.0, round(raw_used, 1)))
                rem_pct = max(0.0, min(100.0, round(clamped_rem * 100.0, 1)))
                win = "7d" if gkey == "argon" else "5h"
                out_groups.append({
                    "name": g["name"],
                    "models": g["models"][:12],
                    "available": clamped_rem > 1e-6 and used_pct < 100,
                    "buckets": [{
                        "id": g["bid"],
                        "window": win,
                        "label": BUCKET_LABELS.get(g["bid"], f"{g['name']} {win}"),
                        "usedPct": used_pct,
                        "remainingPct": rem_pct,
                        "hasUsage": raw_used > 1e-4,
                        "exhausted": clamped_rem <= 1e-6 or used_pct >= 100,
                        "resetsAtMs": g["reset_ms"],
                    }],
                })
            if out_groups:
                return out_groups, plan, "vps · cloudcode", None
        except urllib.error.HTTPError as he:
            last_err = f"HTTP {he.code} em fetchAvailableModels"
        except Exception as e:
            last_err = str(e)
    return None, plan, None, last_err or "Sem resposta da API de cota"

def fetch_quota_via_agy_cli(agy_cmd, cred_obj):
    if not agy_cmd or not isinstance(cred_obj, dict):
        return None, None, None
    if isinstance(cred_obj.get("token"), dict):
        tok_payload = cred_obj
    else:
        tok_payload = {
            "token": {
                "access_token": cred_obj.get("access_token") or cred_obj.get("accessToken") or "",
                "refresh_token": cred_obj.get("refresh_token") or cred_obj.get("refreshToken") or "",
                "token_type": cred_obj.get("token_type") or "Bearer",
                "expiry": cred_obj.get("expiry") or cred_obj.get("expires_at") or "",
            },
            "id_token": cred_obj.get("id_token") or cred_obj.get("idToken") or "",
        }
    tmp_dir = Path(tempfile.mkdtemp(prefix="ob-quota-"))
    try:
        tok_path = tmp_dir / "antigravity-cli" / "antigravity-oauth-token"
        tok_path.parent.mkdir(parents=True, exist_ok=True)
        tok_path.write_text(json.dumps(tok_payload), encoding="utf-8")
        os.chmod(tok_path, 0o600)
        r = subprocess.run(
            agy_cmd + [f"--gemini_dir={tmp_dir}", "-p", "/usage", "--output-format", "json"],
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=25,
        )
        if r.returncode == 0 and r.stdout.strip():
            for ln in reversed(r.stdout.strip().splitlines()):
                ln = ln.strip()
                if ln.startswith("{"):
                    try:
                        parsed = json.loads(ln)
                        if isinstance(parsed, dict) and str(parsed.get("status") or "").upper() != "ERROR":
                            groups = normalize_agy_groups(parsed)
                            if groups:
                                plan = None
                                try:
                                    fresh = json.loads(tok_path.read_text(encoding="utf-8"))
                                    ftok = fresh.get("token", {}).get("access_token") if isinstance(fresh, dict) else None
                                    if ftok:
                                        _, plan, _, _ = fetch_cloudcode_quota_direct(ftok)
                                except Exception:
                                    pass
                                return groups, plan, "vps · agy"
                    except ValueError:
                        pass
    except Exception:
        pass
    finally:
        shutil.rmtree(tmp_dir, ignore_errors=True)
    return None, None, None

def pick_first(d, keys, default=None):
    for k in keys:
        if k in d and d[k] not in (None, ""):
            return d[k]
    return default

def normalize_agent_dict(raw, source, fallback_id=None):
    if not isinstance(raw, dict):
        return None
    clean = redact(raw)
    agent_id = str(pick_first(clean, ["id", "agent_id", "agentId", "slug", "key", "uuid", "name"], fallback_id or "")).strip()
    name = str(pick_first(clean, ["name", "display_name", "displayName", "title", "label", "slug", "id"], fallback_id or "")).strip()
    if not name and not agent_id:
        return None
    name = name or agent_id
    agent_id = agent_id or name
    desc = pick_first(clean, ["description", "bio", "role", "summary", "purpose", "subtitle"], "")
    model = pick_first(clean, ["model", "model_id", "modelId", "default_model", "defaultModel", "llm", "active_model"], None)
    if isinstance(model, dict):
        model = pick_first(model, ["name", "id", "model"], None)
    provider = pick_first(clean, ["provider", "provider_id", "providerId", "backend", "engine", "runtime", "adapter", "cli"], None)
    if isinstance(provider, dict):
        provider = pick_first(provider, ["name", "id", "type"], None)
    workspace = pick_first(clean, ["workspacePath", "workspace_path", "workspace", "cwd", "workdir", "working_dir", "workingDir", "project_dir", "projectDir", "path", "dir", "repo"], None)
    schedule = pick_first(clean, ["schedule", "cron", "interval", "trigger", "triggers"], None)
    if isinstance(schedule, (dict, list)):
        schedule = json.dumps(schedule, ensure_ascii=False)[:140]
    raw_status = str(pick_first(clean, ["status", "state", "health"], "")).strip().lower()
    enabled_val = clean.get("enabled")
    disabled_val = clean.get("disabled")
    archived_val = clean.get("archived") or clean.get("is_archived")
    active_val = clean.get("active") if "active" in clean else clean.get("is_active")
    if disabled_val is True or disabled_val == 1 or archived_val is True or archived_val == 1:
        enabled = False
    elif enabled_val is False or enabled_val == 0 or active_val is False or active_val == 0:
        enabled = False
    elif raw_status in ("disabled", "paused", "stopped", "inactive", "archived", "off"):
        enabled = False
    else:
        enabled = True
    return {
        "id": agent_id,
        "name": name,
        "description": str(desc).strip()[:200] if desc else "",
        "model": str(model).strip() if model else None,
        "provider": str(provider).strip() if provider else None,
        "workspace": str(workspace).strip() if workspace else None,
        "schedule": str(schedule).strip() if schedule else None,
        "enabled": enabled,
        "status": raw_status or ("active" if enabled else "paused"),
        "source": source,
    }

def has_oauth_token_fields(d):
    if not isinstance(d, dict):
        return False
    if isinstance(d.get("token"), dict):
        t = d["token"]
        if t.get("access_token") or t.get("refresh_token") or t.get("accessToken") or t.get("refreshToken"):
            return True
    return bool(d.get("access_token") or d.get("refresh_token") or d.get("accessToken") or d.get("refreshToken"))

authoritative_agents = []
seen_auth_agent_ids = set()
has_authoritative_agents_table = False
fallback_agents = []
seen_fallback_agent_ids = set()
connected_accounts = {}
server_meta = {"name": None, "version": detect_version(), "owner": None, "configDir": str(CONFIG_DIR)}

def add_agent(item, authoritative=False):
    if not item:
        return
    dedup = str(item.get("id") or item.get("name") or "").strip().lower()
    if not dedup:
        return
    if authoritative:
        if dedup in seen_auth_agent_ids:
            return
        seen_auth_agent_ids.add(dedup)
        authoritative_agents.append(item)
    else:
        if dedup in seen_fallback_agent_ids:
            return
        seen_fallback_agent_ids.add(dedup)
        fallback_agents.append(item)

def register_connected_account(raw, source, provider_hint=None, account_id_hint=None):
    if not isinstance(raw, dict):
        return
    id_tok = raw.get("id_token") or raw.get("idToken")
    if not id_tok and isinstance(raw.get("token"), dict):
        id_tok = raw["token"].get("id_token") or raw["token"].get("idToken")
    claims = jwt_claims(id_tok) if isinstance(id_tok, str) else {}
    email = claims.get("email") or raw.get("email") or raw.get("id_token_email") or raw.get("account_email") or raw.get("userEmail")
    email = email.strip() if isinstance(email, str) and "@" in email else None
    clean = redact(raw)
    acc_id = str(pick_first(clean, ["id", "accountId", "account_id", "profileId", "slug", "name"], account_id_hint or "")).strip()
    prov = str(pick_first(clean, ["provider", "providerId", "backend", "runtime", "type"], provider_hint or "")).strip()
    low_src = f"{source} {prov}".lower()
    if not prov:
        if "antigravity" in low_src or "gemini" in low_src or has_oauth_token_fields(raw):
            prov = "Antigravity (Gemini)"
        elif "opencode" in low_src:
            prov = "OpenCode"
        elif "claude" in low_src:
            prov = "Claude"
        else:
            prov = "OpenBot"
    if not email and not acc_id:
        return
    is_default = bool(clean.get("isDefault") or clean.get("is_default") or acc_id.lower() in ("default", "primary") or "default" in source.lower())
    dedup_key = (email.lower() if email else acc_id.lower(), prov.lower())
    cred_obj = raw if has_oauth_token_fields(raw) else None
    if dedup_key in connected_accounts:
        if cred_obj and not connected_accounts[dedup_key]["cred"]:
            connected_accounts[dedup_key]["cred"] = cred_obj
        return
    connected_accounts[dedup_key] = {
        "pub": {
            "id": acc_id or email,
            "email": email,
            "provider": prov,
            "isDefault": is_default,
            "status": str(pick_first(clean, ["status", "state"], "connected")).strip(),
            "plan": None,
            "groups": [],
            "quotaSource": None,
            "quotaError": None,
            "source": source,
        },
        "cred": cred_obj,
    }

def inspect_sqlite(db_path, rel_path):
    global has_authoritative_agents_table
    try:
        conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True, timeout=3)
        conn.row_factory = sqlite3.Row
        cur = conn.cursor()
        tables = [r[0] for r in cur.execute("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").fetchall()]
        table_set = {t.lower(): t for t in tables}
        if "projection_agents" in table_set:
            has_authoritative_agents_table = True
            proj_tbl = table_set["projection_agents"]
            try:
                rows = cur.execute(f'SELECT * FROM "{proj_tbl}" ORDER BY sort_order ASC, agent_id ASC LIMIT 200').fetchall()
            except Exception:
                rows = cur.execute(f'SELECT * FROM "{proj_tbl}" LIMIT 200').fetchall()
            for idx, row in enumerate(rows):
                merged = dict(row)
                for col in ("agent_json", "config", "config_json", "data", "metadata", "settings", "payload"):
                    if isinstance(merged.get(col), str) and merged[col].strip().startswith("{"):
                        try:
                            extra = json.loads(merged[col])
                            if isinstance(extra, dict):
                                for ek, ev in extra.items():
                                    if ev not in (None, ""):
                                        merged[ek] = ev
                        except Exception:
                            pass
                add_agent(normalize_agent_dict(merged, f"{rel_path}:{proj_tbl}", f"agent-{idx+1}"), authoritative=True)
        for t in tables:
            t_low = t.lower()
            if t_low in ("agents", "agent", "bots", "assistants", "personas"):
                for idx, row in enumerate(cur.execute(f'SELECT * FROM "{t}" LIMIT 100').fetchall()):
                    add_agent(normalize_agent_dict(dict(row), f"{rel_path}:{t}", f"{t}-{idx+1}"))
        conn.close()
    except Exception:
        pass

search_roots = [p for p in (CONFIG_DIR, Path("/var/lib/openbot/.gemini"), Path("/var/lib/openbot/.local/share"), Path("/var/lib/openbot")) if p.exists()]
visited = set()
for root in search_roots:
    if not root.is_dir():
        continue
    root_depth = len(root.parts)
    for dirpath, dirnames, filenames in os.walk(root):
        cur_p = Path(dirpath)
        depth = len(cur_p.parts) - root_depth
        dirnames[:] = [d for d in dirnames if d not in ("node_modules", ".git", "cache", "logs", "tmp", "dist", "build", ".cache", "brain") and depth < 5]
        for fname in sorted(filenames):
            fpath = cur_p / fname
            if str(fpath) in visited:
                continue
            visited.add(str(fpath))
            try:
                rel = str(fpath.relative_to(root))
                size = fpath.stat().st_size
            except Exception:
                continue
            ext = fpath.suffix.lower()
            low_name = fname.lower()
            if ext in (".db", ".sqlite", ".sqlite3"):
                inspect_sqlite(fpath, rel)
            elif (ext == ".json" or low_name == "antigravity-oauth-token" or "oauth" in low_name) and size <= 2 * 1024 * 1024:
                try:
                    txt = fpath.read_text(encoding="utf-8", errors="ignore").strip()
                    if txt.startswith("{"):
                        data = json.loads(txt)
                        if isinstance(data, dict) and has_oauth_token_fields(data):
                            register_connected_account(data, rel, account_id_hint=fpath.parent.name)
                except Exception:
                    pass

agy_cmd = find_agy_binary() if FETCH_QUOTAS else None

def enrich_account_quota(entry):
    pub = entry["pub"]
    cred = entry["cred"]
    if not FETCH_QUOTAS or not cred:
        return pub
    if agy_cmd:
        groups, plan, src = fetch_quota_via_agy_cli(agy_cmd, cred)
        if groups:
            pub["groups"] = groups
            if plan:
                pub["plan"] = plan
            pub["quotaSource"] = src
            return pub
    access_token = refresh_google_token_in_memory(cred)
    groups, plan, src, err = fetch_cloudcode_quota_direct(access_token)
    if plan and not pub["plan"]:
        pub["plan"] = plan
    if groups:
        pub["groups"] = groups
        pub["quotaSource"] = src
    elif err and not pub["groups"]:
        pub["quotaError"] = err
    return pub

accounts_out = []
entries = list(connected_accounts.values())
if entries:
    with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
        for fut in concurrent.futures.as_completed([pool.submit(enrich_account_quota, e) for e in entries]):
            try:
                accounts_out.append(fut.result())
            except Exception:
                pass
    accounts_out.sort(key=lambda a: (0 if a.get("isDefault") else 1, (a.get("provider") or "").lower(), (a.get("email") or a.get("id") or "").lower()))

agents = authoritative_agents if has_authoritative_agents_table else fallback_agents

print(json.dumps({
    "ok": True,
    "service": read_service(),
    "host": read_host(),
    "server": server_meta,
    "agents": agents,
    "connectedAccounts": accounts_out,
    "agyBinaryFound": bool(agy_cmd),
}, ensure_ascii=False))
`;

export async function fetchOpenBotStateViaSsh(dataDir, cfgInput = {}, { fetchQuotas = true } = {}) {
  const cfg = sanitizeOpenBotConfig(cfgInput);
  const quotaFlag = fetchQuotas ? "1" : "0";
  const escapedCfgDir = cfg.configDir.replace(/'/g, "'\\''");
  const remoteCmd = `CFG_DIR='${escapedCfgDir}'; QFLAG='${quotaFlag}'; if sudo -n true </dev/null 2>/dev/null; then exec sudo -n python3 - "$CFG_DIR" "$QFLAG"; else exec python3 - "$CFG_DIR" "$QFLAG"; fi`;

  const script = [
    'KEY="$1"',
    'TARGET="$2"',
    'REMOTE_CMD="$3"',
    'case "$KEY" in "~/"*) KEY="$HOME/${KEY#"~/"}" ;; esac',
    "SSH_OPTS=(-o BatchMode=yes -o ConnectTimeout=8 -o StrictHostKeyChecking=accept-new)",
    'if [ -n "$KEY" ] && [ -f "$KEY" ]; then SSH_OPTS=(-i "$KEY" "${SSH_OPTS[@]}"); fi',
    'exec ssh "${SSH_OPTS[@]}" "$TARGET" "$REMOTE_CMD"',
  ].join("\n");

  const res = await runWslBash(
    dataDir,
    script,
    [cfg.sshKey, `${cfg.sshUser}@${cfg.sshHost}`, remoteCmd],
    { timeoutMs: fetchQuotas ? 50_000 : 25_000, stdinText: REMOTE_INSPECT_PY }
  );

  if (!res.ok) {
    return {
      ok: false,
      sshReachable: false,
      error:
        res.stderr ||
        res.stdout ||
        `Não foi possível conectar via SSH em ${cfg.sshUser}@${cfg.sshHost}.`,
      fetchedAtMs: Date.now(),
    };
  }

  try {
    const lines = res.stdout.split(/\r?\n/).filter(Boolean);
    const jsonLine = [...lines].reverse().find((ln) => ln.trim().startsWith("{"));
    if (!jsonLine) throw new Error("Saída JSON não encontrada no retorno SSH.");
    const parsed = JSON.parse(jsonLine);
    return {
      ok: true,
      sshReachable: true,
      error: null,
      fetchedAtMs: Date.now(),
      sshHost: cfg.sshHost,
      service: parsed.service || null,
      host: parsed.host || null,
      server: {
        ...(parsed.server || {}),
        name: parsed.server?.name || "VPS Azure OpenBot",
        panelUrl: cfg.panelUrl,
        configDir: cfg.configDir,
      },
      agents: Array.isArray(parsed.agents) ? parsed.agents : [],
      connectedAccounts: Array.isArray(parsed.connectedAccounts) ? parsed.connectedAccounts : [],
      agyBinaryFound: Boolean(parsed.agyBinaryFound),
    };
  } catch (err) {
    return {
      ok: false,
      sshReachable: true,
      error: `Falha ao interpretar resposta do OpenBot na VPS: ${err.message}`,
      fetchedAtMs: Date.now(),
    };
  }
}

export async function fetchOpenBotFullState(
  dataDir,
  cfgInput = {},
  { includeVm = true, fetchQuotas = true } = {}
) {
  const obCfg = sanitizeOpenBotConfig(cfgInput);
  const [vmRes, sshRes] = await Promise.all([
    includeVm ? getAzureVmStatus(dataDir, obCfg) : Promise.resolve(null),
    fetchOpenBotStateViaSsh(dataDir, obCfg, { fetchQuotas }),
  ]);

  return {
    ok: Boolean(sshRes.ok || vmRes?.ok),
    config: obCfg,
    vm: vmRes?.ok ? vmRes.vm : null,
    vmError: vmRes && !vmRes.ok ? vmRes.error : null,
    sshReachable: Boolean(sshRes.sshReachable),
    sshError: sshRes.ok ? null : sshRes.error,
    service: sshRes.ok ? sshRes.service : null,
    host: sshRes.ok ? sshRes.host : null,
    server: sshRes.ok
      ? sshRes.server
      : { name: "VPS Azure OpenBot", panelUrl: obCfg.panelUrl, configDir: obCfg.configDir },
    agents: sshRes.ok ? sshRes.agents : [],
    connectedAccounts: sshRes.ok ? sshRes.connectedAccounts : [],
    agyBinaryFound: sshRes.ok ? Boolean(sshRes.agyBinaryFound) : false,
    fetchedAtMs: Date.now(),
  };
}

export async function runOpenBotServiceAction(dataDir, action, cfgInput = {}) {
  const cfg = sanitizeOpenBotConfig(cfgInput);
  const allowed = new Set(["restart", "start", "stop"]);
  if (!allowed.has(action)) {
    return { ok: false, error: "Ação de serviço inválida (use start, stop ou restart)." };
  }
  const script = [
    'KEY="$1"',
    'TARGET="$2"',
    'ACT="$3"',
    'case "$KEY" in "~/"*) KEY="$HOME/${KEY#"~/"}" ;; esac',
    "SSH_OPTS=(-o BatchMode=yes -o ConnectTimeout=8 -o StrictHostKeyChecking=accept-new)",
    'if [ -n "$KEY" ] && [ -f "$KEY" ]; then SSH_OPTS=(-i "$KEY" "${SSH_OPTS[@]}"); fi',
    'exec ssh "${SSH_OPTS[@]}" "$TARGET" "sudo -n systemctl $ACT openbot && systemctl is-active openbot || true"',
  ].join("\n");

  const res = await runWslBash(
    dataDir,
    script,
    [cfg.sshKey, `${cfg.sshUser}@${cfg.sshHost}`, action],
    { timeoutMs: 25_000 }
  );

  if (!res.ok) {
    return {
      ok: false,
      error: res.stderr || res.stdout || `Falha ao executar systemctl ${action} openbot.`,
    };
  }
  return {
    ok: true,
    action,
    output: res.stdout,
    message: `Comando 'systemctl ${action} openbot' executado na VPS (${res.stdout || "ok"}).`,
  };
}

export async function fetchOpenBotLogs(dataDir, cfgInput = {}, lines = 80) {
  const cfg = sanitizeOpenBotConfig(cfgInput);
  const count = Math.max(10, Math.min(300, Number(lines) || 80));
  const script = [
    'KEY="$1"',
    'TARGET="$2"',
    'LINES="$3"',
    'case "$KEY" in "~/"*) KEY="$HOME/${KEY#"~/"}" ;; esac',
    "SSH_OPTS=(-o BatchMode=yes -o ConnectTimeout=8 -o StrictHostKeyChecking=accept-new)",
    'if [ -n "$KEY" ] && [ -f "$KEY" ]; then SSH_OPTS=(-i "$KEY" "${SSH_OPTS[@]}"); fi',
    'exec ssh "${SSH_OPTS[@]}" "$TARGET" "sudo -n journalctl -u openbot -n $LINES --no-pager"',
  ].join("\n");

  const res = await runWslBash(
    dataDir,
    script,
    [cfg.sshKey, `${cfg.sshUser}@${cfg.sshHost}`, String(count)],
    { timeoutMs: 20_000 }
  );

  if (!res.ok) {
    return {
      ok: false,
      error: res.stderr || res.stdout || "Não foi possível ler os logs do openbot.service.",
      logs: "",
    };
  }
  return {
    ok: true,
    error: null,
    logs: res.stdout,
    fetchedAtMs: Date.now(),
  };
}
