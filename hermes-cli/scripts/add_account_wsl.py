#!/usr/bin/env python3
"""Add an account to antigravity-swap.

Modes:
  current : runs `aswap add [--alias ...]` for the active agy login, then fetches its /usage.
  oauth   : starts `agy --gemini_dir=<tmp> -p /usage --output-format json`, emits the Google
            OAuth URL as JSON on stdout, reads the pasted authorization code from stdin,
            runs `aswap add --from-dir <tmp> [--alias ...]`, and saves the fetched usage.
"""

from __future__ import annotations

import base64
import contextlib
import fcntl
import json
import os
import pty
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path

URL_RE = re.compile(r"https://accounts\.google\.com/[^\s]+")
SLOT_RE = re.compile(r"(?:Added|Updated)\s+account\s+(\d+)\b", re.I)
MODELS_PREFIX = "models within this group:"
LOAD_CODE_ASSIST_HOSTS = ("daily-cloudcode-pa.googleapis.com", "cloudcode-pa.googleapis.com")
AGY_AUTH_TIMEOUT_S = 60
IS_MACOS = sys.platform == "darwin"
KEYRING_SERVICE = "gemini"
KEYRING_USER = "antigravity"
GO_KEYRING_PREFIX = "go-keyring-base64:"


def read_macos_keychain() -> str | None:
    if not IS_MACOS:
        return None
    r = subprocess.run(
        ["security", "find-generic-password", "-s", KEYRING_SERVICE, "-a", KEYRING_USER, "-w"],
        capture_output=True,
        text=True,
    )
    if r.returncode != 0 or not r.stdout.strip():
        return None
    val = r.stdout.strip()
    if val.startswith(GO_KEYRING_PREFIX):
        try:
            return base64.b64decode(val[len(GO_KEYRING_PREFIX):]).decode("utf-8")
        except Exception:
            return None
    return val


def write_macos_keychain(raw_json: str) -> bool:
    if not IS_MACOS or not raw_json:
        return False
    enc = GO_KEYRING_PREFIX + base64.b64encode(raw_json.encode("utf-8")).decode("ascii")
    r = subprocess.run(
        ["security", "add-generic-password", "-U", "-s", KEYRING_SERVICE, "-a", KEYRING_USER, "-w", enc],
        capture_output=True,
        text=True,
    )
    return r.returncode == 0


def delete_macos_keychain() -> None:
    if not IS_MACOS:
        return
    subprocess.run(
        ["security", "delete-generic-password", "-s", KEYRING_SERVICE, "-a", KEYRING_USER],
        capture_output=True,
        text=True,
    )


def normalize_auth_code(raw: str) -> str:
    from urllib.parse import parse_qs, unquote, urlparse

    text = (raw or "").strip().strip("\"'")
    if not text:
        return ""
    if "code=" in text:
        candidate = text
        if "://" in text:
            candidate = urlparse(text).query or text
        qs = parse_qs(candidate.lstrip("?#&"))
        if qs.get("code"):
            return qs["code"][0].strip()
        m = re.search(r"[?&#]?code=([^&\s]+)", text)
        if m:
            return unquote(m.group(1)).strip()
    text = re.sub(r"\s+", "", text)
    if "%2F" in text.upper():
        text = unquote(text)
    return text


def friendly_login_error(msg: str) -> str:
    low = (msg or "").lower()
    if "timed out" in low or "timeout" in low:
        return (
            "O agy só aceita o login por 60s após gerar o link. O código expirou ou o tempo acabou. "
            "Tente novamente e cole o código (ou a URL completa de retorno) rapidamente."
        )
    return msg


def emit(obj: dict) -> None:
    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def read_json(path: Path, default=None):
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return default


def write_json_atomic(path: Path, obj: dict, private: bool = True) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=path.parent, prefix=f".{path.name}.", suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as fh:
            fh.write(json.dumps(obj, indent=2) + "\n")
        if private:
            os.chmod(tmp, 0o600)
        os.replace(tmp, path)
    except BaseException:
        with contextlib.suppress(OSError):
            os.unlink(tmp)
        raise


def find_bin(name: str, configured: str = "") -> list[str]:
    if configured:
        if Path(configured).suffix == ".py":
            return [sys.executable, configured]
        return [configured]
    found = shutil.which(name)
    if found:
        return [found]
    local = Path.home() / ".local" / "bin" / name
    if local.is_file():
        return [str(local)]
    raise FileNotFoundError(f"{name} não encontrado no PATH")


def parse_models(description: str | None) -> list[str]:
    if not description:
        return []
    low = description.lower()
    idx = low.find(MODELS_PREFIX)
    if idx < 0:
        return []
    tail = description[idx + len(MODELS_PREFIX):].split("\n", 1)[0]
    return [m.strip().rstrip(".") for m in tail.split(",") if m.strip().rstrip(".")]


def parse_response_fractions(resp: dict) -> dict[tuple[str, str], float]:
    out: dict[tuple[str, str], float] = {}
    text = resp.get("response")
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


def normalize_groups(resp: dict) -> list[dict]:
    raw_groups = resp.get("groups")
    if raw_groups is None and isinstance(resp.get("command"), dict):
        raw_groups = resp.get("command", {}).get("data", {}).get("groups")
    resp_fractions = parse_response_fractions(resp)
    groups = []
    for g in raw_groups or []:
        g_name = g.get("displayName") or g.get("name") or ""
        buckets = []
        for b in g.get("buckets") or []:
            if b.get("disabled"):
                continue
            rem = (
                b.get("remainingFraction")
                if b.get("remainingFraction") is not None
                else b.get("remaining_fraction")
            )
            b_id = b.get("bucketId") or b.get("id") or ""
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
            bucket = {
                "bucket_id": b_id,
                "window": b_win,
                "remaining_fraction": max(0.0, min(1.0, float(rem))),
                "reset_time": b_reset,
            }
            if b_name:
                bucket["name"] = b_name
            if b.get("description"):
                bucket["description"] = b["description"]
            buckets.append(bucket)
        if buckets:
            group = {"display_name": g_name, "buckets": buckets}
            desc = g.get("description") or ""
            if desc:
                group["description"] = desc
                group["models"] = parse_models(desc)
            groups.append(group)
    return groups


def classify_plan(resp: dict) -> dict | None:
    if not isinstance(resp, dict):
        return None
    paid = resp.get("paidTier") if isinstance(resp.get("paidTier"), dict) else None
    curr = resp.get("currentTier") if isinstance(resp.get("currentTier"), dict) else None
    if paid and (paid.get("id") or paid.get("name")):
        pid = str(paid.get("id") or "")
        pname = str(paid.get("name") or pid)
        low = f"{pid} {pname}".lower()
        if "ultra" in low:
            return {"kind": "ultra", "id": pid, "name": pname, "label": "Ultra"}
        if "pro" in low:
            return {"kind": "pro", "id": pid, "name": pname, "label": "Pro"}
        return {"kind": "paid", "id": pid, "name": pname, "label": pname}
    if curr and (curr.get("id") or curr.get("name")):
        cid = str(curr.get("id") or "")
        cname = str(curr.get("name") or cid)
        low = f"{cid} {cname}".lower()
        if "ultra" in low:
            return {"kind": "ultra", "id": cid, "name": cname, "label": "Ultra"}
        if "pro" in low:
            return {"kind": "pro", "id": cid, "name": cname, "label": "Pro"}
        if "free" in low or cid == "free-tier":
            return {"kind": "free", "id": cid, "name": cname, "label": "Sem plano"}
        return {"kind": "paid", "id": cid, "name": cname, "label": cname}
    if "allowedTiers" in resp or "ineligibleTiers" in resp:
        return {"kind": "free", "id": "free-tier", "name": "Free", "label": "Sem plano"}
    return None


def fetch_plan_from_token_file(tok_path: Path) -> dict | None:
    cred = read_json(tok_path, None)
    if not isinstance(cred, dict) or not isinstance(cred.get("token"), dict):
        return None
    token = cred["token"].get("access_token")
    if not token:
        return None
    body = json.dumps({"metadata": {"ideType": "ANTIGRAVITY"}}).encode("utf-8")
    for host in LOAD_CODE_ASSIST_HOSTS:
        req = urllib.request.Request(
            f"https://{host}/v1internal:loadCodeAssist",
            data=body,
            method="POST",
            headers={
                "Authorization": f"Bearer {token}",
                "Content-Type": "application/json",
                "User-Agent": "antigravity/1.5.14",
            },
        )
        try:
            with urllib.request.urlopen(req, timeout=12) as resp:
                data = json.loads(resp.read().decode("utf-8"))
            plan = classify_plan(data)
            if plan is not None:
                return plan
        except (urllib.error.URLError, urllib.error.HTTPError, TimeoutError, OSError, ValueError):
            continue
    return None


def read_cred_email(tok_path: Path) -> str | None:
    cred = read_json(tok_path, None)
    if not isinstance(cred, dict):
        return None
    id_tok = cred.get("id_token")
    if isinstance(id_tok, str) and id_tok.count(".") >= 2:
        import base64

        part = id_tok.split(".")[1]
        part += "=" * (-len(part) % 4)
        try:
            claims = json.loads(base64.urlsafe_b64decode(part.encode()).decode("utf-8"))
            if isinstance(claims, dict) and claims.get("email"):
                return str(claims["email"])
        except (ValueError, UnicodeDecodeError):
            pass
    email = cred.get("id_token_email")
    return str(email) if email else None


def save_usage_locked(
    aswap_dir: Path,
    slot: int,
    groups: list[dict],
    plan: dict | None = None,
    credential_email: str | None = None,
) -> None:
    if not groups:
        return
    lock_path = aswap_dir / ".lock"
    lock_path.parent.mkdir(parents=True, exist_ok=True)
    usage_file = aswap_dir / "usage" / f"{slot}.json"
    now = time.time()
    with open(lock_path, "a+b") as lfh:
        fcntl.flock(lfh, fcntl.LOCK_EX)
        try:
            prev = read_json(usage_file, {}) or {}
            prev_reading = prev.get("reading") if isinstance(prev.get("reading"), dict) else None
            proj = prev_reading.get("project") if prev_reading else None
            rec = {
                "status": "ok",
                "error": None,
                "checked_at": now,
                "reading": {"ts": now, "project": proj, "host": "agy", "groups": groups},
            }
            if credential_email:
                rec["credential_email"] = credential_email
            final_plan = plan if plan is not None else prev.get("plan")
            if final_plan is not None:
                rec["plan"] = final_plan
            write_json_atomic(usage_file, rec, private=True)
        finally:
            fcntl.flock(lfh, fcntl.LOCK_UN)


def extract_json_object(text: str) -> dict | None:
    text = (text or "").strip()
    if not text:
        return None
    for line in reversed(text.splitlines()):
        line = line.strip()
        if line.startswith("{"):
            try:
                obj = json.loads(line)
                if isinstance(obj, dict):
                    return obj
            except ValueError:
                pass
    try:
        obj = json.loads(text)
        return obj if isinstance(obj, dict) else None
    except ValueError:
        return None


def fetch_slot_usage(aswap_dir: Path, agy_cmd: list[str], slot: int) -> None:
    cred_file = aswap_dir / "credentials" / f"{slot}.json"
    if not cred_file.is_file():
        return
    tmp_dir = Path(tempfile.mkdtemp(prefix=f"hermes-usage-{slot}-"))
    try:
        tok = tmp_dir / "antigravity-cli" / "antigravity-oauth-token"
        tok.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(cred_file, tok)
        os.chmod(tok, 0o600)
        r = subprocess.run(
            agy_cmd + [f"--gemini_dir={tmp_dir}", "-p", "/usage", "--output-format", "json"],
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=45,
        )
        if r.returncode == 0:
            obj = extract_json_object(r.stdout)
            if obj:
                plan = fetch_plan_from_token_file(tok)
                save_usage_locked(
                    aswap_dir,
                    slot,
                    normalize_groups(obj),
                    plan=plan,
                    credential_email=read_cred_email(tok),
                )
    except Exception:
        pass
    finally:
        shutil.rmtree(tmp_dir, ignore_errors=True)


def run_aswap_add(aswap_dir: Path, aswap_cmd: list[str], from_dir: Path | None, alias: str) -> tuple[bool, str, int | None]:
    env = dict(os.environ)
    env["ASWAP_HOME"] = str(aswap_dir)
    cmd = list(aswap_cmd) + ["add"]
    if from_dir is not None:
        cmd += ["--from-dir", str(from_dir)]
    if alias:
        cmd += ["--alias", alias]
    r = subprocess.run(
        cmd,
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        env=env,
        timeout=30,
    )
    out = (r.stdout or "").strip()
    err = (r.stderr or "").strip()
    first_line = next((ln.strip() for ln in out.splitlines() if ln.strip()), "")
    if r.returncode != 0:
        return False, err or first_line or f"aswap add falhou (código {r.returncode})", None
    m = SLOT_RE.search(out)
    slot = int(m.group(1)) if m else None
    return True, first_line or "Conta adicionada com sucesso.", slot


def run_current(aswap_dir: Path, aswap_cmd: list[str], agy_cmd: list[str], alias: str) -> int:
    ok, msg, slot = run_aswap_add(aswap_dir, aswap_cmd, None, alias)
    if not ok:
        emit({"event": "done", "ok": False, "error": msg})
        return 1
    if slot is not None:
        fetch_slot_usage(aswap_dir, agy_cmd, slot)
    emit({"event": "done", "ok": True, "message": msg, "slot": slot})
    return 0


def run_oauth(aswap_dir: Path, aswap_cmd: list[str], agy_cmd: list[str], alias: str) -> int:
    tmp_dir = Path(tempfile.mkdtemp(prefix="hermes-add-oauth-"))
    proc: subprocess.Popen | None = None
    master_fd = -1
    prev_keychain = read_macos_keychain() if IS_MACOS else None
    keychain_cleared = False

    def restore_keychain() -> None:
        if IS_MACOS and keychain_cleared and prev_keychain is not None:
            write_macos_keychain(prev_keychain)

    def cleanup_and_exit(_sig, _frame):
        if proc is not None and proc.poll() is None:
            with contextlib.suppress(OSError):
                proc.kill()
        restore_keychain()
        shutil.rmtree(tmp_dir, ignore_errors=True)
        sys.exit(130)

    signal.signal(signal.SIGTERM, cleanup_and_exit)
    signal.signal(signal.SIGINT, cleanup_and_exit)

    try:
        # On macOS, agy stores OAuth credentials globally in the system Keychain
        # (ignoring --gemini_dir). Temporarily clear it so agy prompts for a new
        # Google login, then capture the new Keychain blob and restore the previous one.
        if IS_MACOS and prev_keychain is not None:
            delete_macos_keychain()
            keychain_cleared = True

        master_fd, slave_fd = pty.openpty()
        proc = subprocess.Popen(
            agy_cmd + [f"--gemini_dir={tmp_dir}", "-p", "/usage", "--output-format", "json"],
            stdin=slave_fd,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            errors="replace",
            bufsize=1,
            close_fds=True,
        )
        os.close(slave_fd)

        url_sent = threading.Event()
        out_lines: list[str] = []
        err_lines: list[str] = []

        def pump(stream, buf):
            for line in stream:
                buf.append(line)
                if not url_sent.is_set():
                    m = URL_RE.search(line)
                    if m:
                        url_sent.set()
                        emit({"event": "auth_url", "url": m.group(0), "timeout_s": AGY_AUTH_TIMEOUT_S})

        t_out = threading.Thread(target=pump, args=(proc.stdout, out_lines), daemon=True)
        t_err = threading.Thread(target=pump, args=(proc.stderr, err_lines), daemon=True)
        t_out.start()
        t_err.start()

        def forward_code():
            sent = False
            for raw in sys.stdin:
                code = normalize_auth_code(raw)
                if not code:
                    continue
                if proc.poll() is None:
                    sent = True
                    emit({"event": "status", "text": "Validando código de autorização no agy..."})
                    with contextlib.suppress(OSError, ValueError):
                        os.write(master_fd, (code + "\r").encode("utf-8"))
                    break
            if not sent and proc.poll() is None:
                with contextlib.suppress(OSError):
                    proc.kill()

        t_in = threading.Thread(target=forward_code, daemon=True)
        t_in.start()

        try:
            rc = proc.wait(timeout=150)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait(5)
            emit({"event": "done", "ok": False, "error": "Tempo esgotado aguardando autenticação."})
            return 1

        t_out.join(3)
        t_err.join(3)

        tok_file = tmp_dir / "antigravity-cli" / "antigravity-oauth-token"
        if not tok_file.is_file() and IS_MACOS:
            kc_raw = read_macos_keychain()
            if kc_raw:
                tok_file.parent.mkdir(parents=True, exist_ok=True)
                tok_file.write_text(kc_raw, encoding="utf-8")
                os.chmod(tok_file, 0o600)

        if not tok_file.is_file():
            err_text = "".join(err_lines).strip()
            last_err = next(
                (
                    ln.strip()
                    for ln in reversed(err_text.splitlines())
                    if ln.strip() and "https://accounts.google.com" not in ln
                ),
                f"Login não concluído (código {rc}).",
            )
            if "invalid_grant" in err_text:
                last_err = (
                    "O Google recusou o código (invalid_grant): ele é de uso único e expira rápido. "
                    "Gere um novo link e cole o novo código."
                )
            emit({"event": "done", "ok": False, "error": friendly_login_error(last_err)[:400]})
            return 1

        emit({"event": "status", "text": "Salvando conta via `aswap add`..."})
        ok, msg, slot = run_aswap_add(aswap_dir, aswap_cmd, tmp_dir, alias)
        if not ok:
            emit({"event": "done", "ok": False, "error": msg})
            return 1

        saved_usage = False
        if slot is not None:
            obj = extract_json_object("".join(out_lines))
            if obj:
                groups = normalize_groups(obj)
                if groups:
                    plan = fetch_plan_from_token_file(tok_file)
                    save_usage_locked(
                        aswap_dir,
                        slot,
                        groups,
                        plan=plan,
                        credential_email=read_cred_email(tok_file),
                    )
                    saved_usage = True
            if not saved_usage:
                emit({"event": "status", "text": "Buscando cotas da nova conta..."})
                fetch_slot_usage(aswap_dir, agy_cmd, slot)

        emit({"event": "done", "ok": True, "message": msg, "slot": slot})
        return 0
    finally:
        if proc is not None and proc.poll() is None:
            with contextlib.suppress(OSError):
                proc.kill()
        if master_fd >= 0:
            with contextlib.suppress(OSError):
                os.close(master_fd)
        restore_keychain()
        shutil.rmtree(tmp_dir, ignore_errors=True)


def default_aswap_dir() -> Path:
    if os.environ.get("ASWAP_HOME"):
        return Path(os.environ["ASWAP_HOME"]).expanduser()
    if sys.platform == "darwin":
        return Path.home() / "Library" / "Application Support" / "antigravity-swap"
    return Path(os.environ.get("XDG_DATA_HOME") or Path.home() / ".local" / "share") / "antigravity-swap"


def main() -> int:
    mode = sys.argv[1] if len(sys.argv) > 1 else "current"
    aswap_dir = (
        Path(sys.argv[2]).expanduser()
        if len(sys.argv) > 2 and sys.argv[2]
        else default_aswap_dir()
    )
    alias = (sys.argv[3] if len(sys.argv) > 3 else "").strip()

    settings = read_json(aswap_dir / "settings.json", {}) or {}
    try:
        aswap_cmd = find_bin("aswap")
        agy_cmd = find_bin("agy", os.environ.get("ASWAP_AGY", "") or str(settings.get("agy.path") or ""))
    except FileNotFoundError as e:
        emit({"event": "done", "ok": False, "error": str(e)})
        return 1

    if mode == "oauth":
        return run_oauth(aswap_dir, aswap_cmd, agy_cmd, alias)
    return run_current(aswap_dir, aswap_cmd, agy_cmd, alias)


if __name__ == "__main__":
    sys.exit(main())
