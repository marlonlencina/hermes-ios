#!/usr/bin/env python3
"""Refresh antigravity-swap usage caches via `agy -p /usage --output-format json`.

Fetches all model groups (Gemini Models, Claude and GPT models, Gemini 4 Argon, etc.)
in parallel without modifying stored credentials. Clears stale `quarantined` flags in
accounts.json when a slot's login is confirmed working (`status == "ok"`).
"""

from __future__ import annotations

import base64
import concurrent.futures
import contextlib
import fcntl
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
from datetime import datetime
from pathlib import Path
from urllib.parse import quote

MODELS_PREFIX = "models within this group:"
LOAD_CODE_ASSIST_HOSTS = ("daily-cloudcode-pa.googleapis.com", "cloudcode-pa.googleapis.com")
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
SIGNIN_RE = re.compile(
    r"Authentication required|Please visit the URL to log in|Please sign in|Login required"
    r"|invalid_grant|token has been expired or revoked|unauthenticated"
    r"|failed to refresh|cannot fetch token|\b401\s+Unauthorized\b",
    re.I,
)
VERIFY_RE = re.compile(r"Verify your account|not eligible for Antigravity|verify your age", re.I)
AGE_VERIFY_RE = re.compile(r"18 years old|verified your age|verify your age|age[- ]verif", re.I)
URL_RE = re.compile(r"https://[^\s\"'<>)\]]+", re.I)
ALLOWED_VERIFY_HOSTS = (
    "accounts.google.com",
    "myaccount.google.com",
    "support.google.com",
    "families.google.com",
    "antigravity.google",
)


def _unescape_json_url(raw: str) -> str:
    s = re.sub(r"\\u([0-9a-fA-F]{4})", lambda m: chr(int(m.group(1), 16)), raw)
    s = re.sub(r"%5[Cc]u0026", "&", s)
    s = s.replace("\\/", "/").rstrip(".,;:)")
    if s.lower().startswith("https://accounts.google.com/") and "?" in s:
        base, query = s.split("?", 1)
        frag = ""
        if "#" in query:
            query, frag = query.split("#", 1)
            frag = "#" + frag
        parts = [p for p in query.split("&") if p and p.lower() not in ("authuser", "authuser=")]
        s = f"{base}?{'&'.join(parts)}{frag}" if parts else f"{base}{frag}"
    return s


def extract_verification_url(blob: str, email: str | None) -> str:
    for raw in URL_RE.findall(blob or ""):
        clean = _unescape_json_url(raw)
        low = clean.lower()
        if any(f"https://{host}" in low for host in ALLOWED_VERIFY_HOSTS):
            return clean
    email_param = f"Email={quote(email.strip())}&" if isinstance(email, str) and email.strip() else ""
    if AGE_VERIFY_RE.search(blob or ""):
        return f"https://accounts.google.com/AccountChooser?{email_param}continue={quote('https://myaccount.google.com/age-verification', safe='')}"
    return f"https://accounts.google.com/AccountChooser?{email_param}continue={quote('https://myaccount.google.com/', safe='')}"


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


def parse_rfc3339(value) -> float:
    if not isinstance(value, str) or not value:
        return 0.0
    s = value.replace("Z", "+00:00")
    if "." in s:
        head, rest = s.split(".", 1)
        cut = len(rest)
        for i, ch in enumerate(rest):
            if not ch.isdigit():
                cut = i
                break
        s = head + "." + rest[: min(cut, 6)] + rest[cut:]
    try:
        return datetime.fromisoformat(s).timestamp()
    except ValueError:
        return 0.0


def jwt_claims(token) -> dict:
    if not isinstance(token, str) or token.count(".") < 2:
        return {}
    part = token.split(".")[1]
    part += "=" * (-len(part) % 4)
    try:
        return json.loads(base64.urlsafe_b64decode(part.encode()).decode("utf-8"))
    except (ValueError, UnicodeDecodeError):
        return {}


def cred_identity(data: dict) -> tuple[str | None, str | None]:
    claims = jwt_claims(data.get("id_token"))
    email = claims.get("email") or data.get("id_token_email") or None
    return email, claims.get("sub")


def identity_matches(ident: tuple[str | None, str | None], acct: dict) -> bool:
    email, sub = ident
    if sub and acct.get("sub"):
        return sub == acct["sub"]
    if email and acct.get("email"):
        return email.lower() == str(acct["email"]).lower()
    return False


def cred_expiry(data: dict) -> float:
    tok = data.get("token")
    if not isinstance(tok, dict):
        return 0.0
    return parse_rfc3339(tok.get("expiry"))


def find_agy(aswap_dir: Path) -> list[str]:
    settings = read_json(aswap_dir / "settings.json", {}) or {}
    cand = os.environ.get("ASWAP_AGY", "") or str(settings.get("agy.path") or "")
    if cand:
        if Path(cand).suffix == ".py":
            return [sys.executable, cand]
        return [cand]
    found = shutil.which("agy")
    if found:
        return [found]
    local = Path.home() / ".local" / "bin" / "agy"
    if local.is_file():
        return [str(local)]
    raise FileNotFoundError("agy não encontrado no PATH")


def resolve_slot_credential(
    aswap_dir: Path,
    gemini_dir: Path,
    acct: dict,
    email_to_slot: dict[str, int],
) -> tuple[str | None, str | None, str | None, str | None]:
    slot = acct["slot"]
    expected_email = acct.get("email") or f"conta #{slot}"
    cred_file = aswap_dir / "credentials" / f"{slot}.json"

    stored_raw = None
    stored_exp = -1.0
    stored_email = None
    stored_corrupted = False
    if cred_file.exists():
        try:
            raw = cred_file.read_text(encoding="utf-8")
            data = json.loads(raw)
        except (OSError, ValueError):
            stored_corrupted = True
            data = None
        if isinstance(data, dict) and isinstance(data.get("token"), dict):
            c_email, c_sub = cred_identity(data)
            if (c_email or c_sub) and not identity_matches((c_email, c_sub), acct):
                actual = c_email or c_sub or "outra conta"
                dup_slot = email_to_slot.get(c_email.lower()) if c_email else None
                if dup_slot and dup_slot != slot:
                    msg = (
                        f"Token salvo pertence a {actual} (mesmo login da conta #{dup_slot}), "
                        f"não a {expected_email}. Reautentique esta conta."
                    )
                else:
                    msg = (
                        f"Token salvo pertence a {actual}, não a {expected_email}. "
                        f"Reautentique esta conta."
                    )
                return None, "credential_mismatch", msg, c_email
            stored_raw = raw
            stored_exp = cred_expiry(data)
            stored_email = c_email
        elif not stored_corrupted:
            stored_corrupted = True

    candidates = [
        aswap_dir / "sessions" / str(slot) / "antigravity-cli" / "antigravity-oauth-token",
        gemini_dir / "antigravity-cli" / "antigravity-oauth-token",
    ]
    best_raw = stored_raw
    best_exp = stored_exp
    best_email = stored_email
    for p in candidates:
        try:
            raw = p.read_text(encoding="utf-8")
            data = json.loads(raw)
        except (OSError, ValueError):
            continue
        if not isinstance(data, dict) or not isinstance(data.get("token"), dict):
            continue
        ident = cred_identity(data)
        if not identity_matches(ident, acct):
            continue
        exp = cred_expiry(data)
        if best_raw is None or exp > best_exp:
            best_raw = raw
            best_exp = exp
            best_email = ident[0] or best_email

    if best_raw is not None:
        return best_raw, None, None, best_email

    if stored_corrupted:
        return None, "no_login", "Arquivo de credencial corrompido ou sem token válido.", None
    return None, "no_login", "Sem credencial salva para esta conta.", None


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


def fetch_plan(access_token: str | None) -> dict | None:
    if not access_token:
        return None
    body = json.dumps({"metadata": {"ideType": "ANTIGRAVITY"}}).encode("utf-8")
    for host in LOAD_CODE_ASSIST_HOSTS:
        req = urllib.request.Request(
            f"https://{host}/v1internal:loadCodeAssist",
            data=body,
            method="POST",
            headers={
                "Authorization": f"Bearer {access_token}",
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


def save_usage_locked(
    aswap_dir: Path,
    slot: int,
    status: str,
    err: str | None,
    groups: list[dict] | None,
    plan: dict | None = None,
    credential_email: str | None = None,
    clear_reading: bool = False,
    verification_url: str | None = None,
    needs_verification: bool = False,
) -> None:
    lock_path = aswap_dir / ".lock"
    lock_path.parent.mkdir(parents=True, exist_ok=True)
    accounts_file = aswap_dir / "accounts.json"
    usage_file = aswap_dir / "usage" / f"{slot}.json"
    now = time.time()
    with open(lock_path, "a+b") as lfh:
        fcntl.flock(lfh, fcntl.LOCK_EX)
        try:
            reg = read_json(accounts_file, None)
            target_acct = None
            if isinstance(reg, dict) and isinstance(reg.get("accounts"), list):
                target_acct = next((a for a in reg["accounts"] if a.get("slot") == slot), None)
                if target_acct is None:
                    return
            prev = read_json(usage_file, {}) or {}
            prev_reading = prev.get("reading") if isinstance(prev.get("reading"), dict) else None
            if clear_reading:
                reading = None
            elif groups:
                proj = prev_reading.get("project") if prev_reading else None
                reading = {"ts": now, "project": proj, "host": "agy", "groups": groups}
            else:
                reading = prev_reading
            rec = {
                "status": status,
                "error": err,
                "checked_at": now,
                "reading": reading,
            }
            if credential_email:
                rec["credential_email"] = credential_email
            if status != "ok" and needs_verification:
                rec["needs_verification"] = True
            if status != "ok" and verification_url:
                rec["verification_url"] = verification_url
            if not clear_reading:
                final_plan = plan if plan is not None else prev.get("plan")
                if final_plan is not None:
                    rec["plan"] = final_plan
            write_json_atomic(usage_file, rec, private=True)
            if (
                status == "ok"
                and target_acct is not None
                and (target_acct.get("quarantined") or target_acct.get("quarantine_reason"))
            ):
                target_acct["quarantined"] = False
                target_acct["quarantine_reason"] = None
                write_json_atomic(accounts_file, reg, private=True)
        finally:
            fcntl.flock(lfh, fcntl.LOCK_UN)


def refresh_one(
    aswap_dir: Path,
    gemini_dir: Path,
    agy_cmd: list[str],
    acct: dict,
    email_to_slot: dict[str, int],
) -> dict:
    slot = acct["slot"]
    cred_raw, cred_err_status, cred_err_msg, cred_email = resolve_slot_credential(
        aswap_dir, gemini_dir, acct, email_to_slot
    )
    if not cred_raw:
        status = cred_err_status or "no_login"
        msg = cred_err_msg or "sem login salvo"
        save_usage_locked(
            aswap_dir,
            slot,
            status,
            msg,
            None,
            credential_email=cred_email,
            clear_reading=True,
        )
        return {"slot": slot, "ok": False, "error": msg}

    tmp_dir = Path(tempfile.mkdtemp(prefix=f"hermes-cli-{slot}-"))
    try:
        tok_path = tmp_dir / "antigravity-cli" / "antigravity-oauth-token"
        tok_path.parent.mkdir(parents=True, exist_ok=True)
        tok_path.write_text(cred_raw, encoding="utf-8")
        os.chmod(tok_path, 0o600)
        if IS_MACOS:
            write_macos_keychain(cred_raw)

        cmd = agy_cmd + [f"--gemini_dir={tmp_dir}", "-p", "/usage", "--output-format", "json"]
        try:
            r = subprocess.run(
                cmd,
                stdin=subprocess.DEVNULL,
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=45,
            )
        except subprocess.TimeoutExpired:
            save_usage_locked(aswap_dir, slot, "unavailable", "Tempo esgotado ao consultar agy /usage.", None)
            return {"slot": slot, "ok": False, "error": "timeout"}

        out = (r.stdout or "").strip()
        blob = out + "\n" + (r.stderr or "")
        if r.returncode == 0 and out:
            try:
                data = json.loads(out)
                if isinstance(data, dict) and str(data.get("status") or "").upper() == "ERROR":
                    groups = []
                else:
                    groups = normalize_groups(data) if isinstance(data, dict) else []
            except ValueError:
                groups = []
            if groups:
                fresh_tok = None
                fresh_email = cred_email
                fresh_cred = read_json(tok_path, None)
                if IS_MACOS:
                    kc_raw = read_macos_keychain()
                    if kc_raw:
                        try:
                            fresh_cred = json.loads(kc_raw)
                        except ValueError:
                            pass
                if isinstance(fresh_cred, dict):
                    f_ident = cred_identity(fresh_cred)
                    if (f_ident[0] or f_ident[1]) and not identity_matches(f_ident, acct):
                        actual = f_ident[0] or f_ident[1] or "outra conta"
                        expected = acct.get("email") or f"conta #{slot}"
                        msg = f"Token renovado pertence a {actual}, não a {expected}."
                        save_usage_locked(
                            aswap_dir,
                            slot,
                            "credential_mismatch",
                            msg,
                            None,
                            credential_email=f_ident[0],
                            clear_reading=True,
                        )
                        return {"slot": slot, "ok": False, "error": msg}
                    if f_ident[0]:
                        fresh_email = f_ident[0]
                    if isinstance(fresh_cred.get("token"), dict):
                        fresh_tok = fresh_cred["token"].get("access_token")
                plan = fetch_plan(fresh_tok)
                save_usage_locked(
                    aswap_dir,
                    slot,
                    "ok",
                    None,
                    groups,
                    plan=plan,
                    credential_email=fresh_email,
                )
                return {"slot": slot, "ok": True, "groups": len(groups), "plan": plan["label"] if plan else None}

        if VERIFY_RE.search(blob):
            v_url = extract_verification_url(blob, cred_email or acct.get("email"))
            msg = (
                "Conta precisa de verificação de idade (18+) no Google."
                if AGE_VERIFY_RE.search(blob)
                else "Conta precisa de verificação no Google."
            )
            save_usage_locked(
                aswap_dir,
                slot,
                "dead_login",
                msg,
                None,
                credential_email=cred_email,
                verification_url=v_url,
                needs_verification=True,
            )
            return {"slot": slot, "ok": False, "error": "conta precisa de verificação", "verification_url": v_url}
        if SIGNIN_RE.search(blob):
            msg = "Token expirado ou revogado pelo Google. Faça login novamente."
            save_usage_locked(aswap_dir, slot, "dead_login", msg, None, credential_email=cred_email)
            return {"slot": slot, "ok": False, "error": "login expirado/revogado"}

        msg = next((ln.strip() for ln in blob.splitlines() if ln.strip()), f"exit {r.returncode}")
        save_usage_locked(aswap_dir, slot, "unavailable", msg[:160], None, credential_email=cred_email)
        return {"slot": slot, "ok": False, "error": msg[:160]}
    finally:
        shutil.rmtree(tmp_dir, ignore_errors=True)


def default_aswap_dir() -> Path:
    if os.environ.get("ASWAP_HOME"):
        return Path(os.environ["ASWAP_HOME"]).expanduser()
    if sys.platform == "darwin":
        return Path.home() / "Library" / "Application Support" / "antigravity-swap"
    return Path(os.environ.get("XDG_DATA_HOME") or Path.home() / ".local" / "share") / "antigravity-swap"


def main() -> int:
    aswap_dir = Path(sys.argv[1]).expanduser() if len(sys.argv) > 1 and sys.argv[1] else default_aswap_dir()
    only_slot = sys.argv[2].strip() if len(sys.argv) > 2 and sys.argv[2] else ""
    gemini_dir = Path(os.environ.get("ASWAP_GEMINI_DIR") or Path.home() / ".gemini").expanduser()

    reg = read_json(aswap_dir / "accounts.json", None)
    if not reg or not isinstance(reg.get("accounts"), list):
        print(json.dumps({"ok": False, "error": f"accounts.json não encontrado em {aswap_dir}"}))
        return 1

    try:
        agy_cmd = find_agy(aswap_dir)
    except FileNotFoundError as e:
        print(json.dumps({"ok": False, "error": str(e)}))
        return 1

    ordered = sorted(reg["accounts"], key=lambda x: x.get("slot", 0))
    email_to_slot = {
        str(a["email"]).strip().lower(): a["slot"]
        for a in ordered
        if isinstance(a.get("email"), str) and a["email"].strip()
    }
    if only_slot:
        targets = [a for a in ordered if str(a.get("slot")) == only_slot]
    else:
        targets = [a for a in ordered if not a.get("disabled")]
    if not targets:
        print(json.dumps({"ok": True, "updated": 0, "failed": 0, "total": 0, "errors": []}))
        return 0

    results = []
    if IS_MACOS:
        # On macOS, agy reads credentials from the global Keychain, so refresh sequentially
        # and always restore the original active Keychain login afterwards.
        prev_kc = read_macos_keychain()
        try:
            for a in targets:
                results.append(refresh_one(aswap_dir, gemini_dir, agy_cmd, a, email_to_slot))
        finally:
            if prev_kc is not None:
                write_macos_keychain(prev_kc)
            else:
                delete_macos_keychain()
    else:
        with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
            futs = [
                pool.submit(refresh_one, aswap_dir, gemini_dir, agy_cmd, a, email_to_slot)
                for a in targets
            ]
            for fut in concurrent.futures.as_completed(futs):
                results.append(fut.result())

    results.sort(key=lambda r: r["slot"])
    updated = sum(1 for r in results if r["ok"])
    failed = [r for r in results if not r["ok"]]
    print(
        json.dumps(
            {
                "ok": updated > 0 or len(failed) == 0,
                "updated": updated,
                "failed": len(failed),
                "total": len(results),
                "errors": [f"#{r['slot']}: {r['error']}" for r in failed],
            }
        )
    )
    return 0 if updated > 0 or len(failed) == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
