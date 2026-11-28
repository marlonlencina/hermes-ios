#!/usr/bin/env bash
# export-macbook-bundle.sh — Gera ~/hermes-macbook-bundle.tar.gz com:
#   - Hermes CLI + scripts install.sh / run.sh / test.sh
#   - aswap (antigravity-swap 0.3.1 pure Python) + settings.json
#   - GSB source + binários nativos macOS (darwin/arm64 e darwin/amd64) + config.env
#   - Chave SSH da VPS OpenBot + utilitário openbot-vm
#
# Por padrão NÃO inclui contas, tokens OAuth nem cookies do WSL (pool limpa para o Mac).
# Passe --include-accounts se quiser levar também as contas/credenciais desta máquina.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
KIT_DIR="$SCRIPT_DIR/macbook-kit"
HERMES_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

OUT_ARCHIVE="$HOME/hermes-macbook-bundle.tar.gz"
INCLUDE_ACCOUNTS=0
for arg in "$@"; do
  case "$arg" in
    --include-accounts) INCLUDE_ACCOUNTS=1 ;;
    -h|--help)
      echo "Uso: $0 [caminho-saida.tar.gz] [--include-accounts]"
      exit 0
      ;;
    *) OUT_ARCHIVE="$arg" ;;
  esac
done

STAGE="/tmp/hermes-macbook-bundle"
GO_BIN="${GO_BIN:-$(command -v go 2>/dev/null || echo "$HOME/.local/go/bin/go")}"

echo "[export] Preparando bundle limpo em $STAGE (include_accounts=$INCLUDE_ACCOUNTS)..."
rm -rf "$STAGE"
mkdir -p "$STAGE/hermes-cli" "$STAGE/aswap-pkg" "$STAGE/gsb-src" "$STAGE/gsb-bin" \
  "$STAGE/data/antigravity-swap" "$STAGE/data/gemini-cli" \
  "$STAGE/data/gemini-stealth-bridge/accounts" "$STAGE/data/ssh" "$STAGE/data/bin"

# 0. Scripts executáveis do kit MacBook
cp "$KIT_DIR/install.sh" "$KIT_DIR/run.sh" "$KIT_DIR/test.sh" "$KIT_DIR/README-MAC.md" "$STAGE/"
chmod +x "$STAGE/install.sh" "$STAGE/run.sh" "$STAGE/test.sh"

# 1. Hermes CLI
rm -rf "$STAGE/hermes-cli"
cp -R "$HERMES_ROOT" "$STAGE/hermes-cli"
rm -rf "$STAGE/hermes-cli/.git" "$STAGE/hermes-cli/node_modules"

# 2. Biblioteca Python antigravity_swap (sem __pycache__)
ASWAP_SITE="$(find "$HOME/.local/share/uv/tools/antigravity-swap/lib" -maxdepth 3 -type d -name antigravity_swap | head -n 1)"
if [ -n "$ASWAP_SITE" ]; then
  rm -rf "$STAGE/aswap-pkg"
  mkdir -p "$STAGE/aswap-pkg"
  cp -R "$ASWAP_SITE" "$STAGE/aswap-pkg/"
  DIST_INFO="$(dirname "$ASWAP_SITE")/antigravity_swap-"*.dist-info
  cp -R $DIST_INFO "$STAGE/aswap-pkg/" 2>/dev/null || true
  find "$STAGE/aswap-pkg" -name "__pycache__" -type d -exec rm -rf {} + 2>/dev/null || true
fi

# 3. GSB source (sem .git nem binário ELF Linux) + cross-compile darwin/arm64 e darwin/amd64
if [ -d "$HOME/gemini-stealth-bridge" ]; then
  rm -rf "$STAGE/gsb-src"
  mkdir -p "$STAGE/gsb-src"
  for item in cmd internal scripts docs go.mod go.sum start.sh README.md LICENSE; do
    if [ -e "$HOME/gemini-stealth-bridge/$item" ]; then
      cp -R "$HOME/gemini-stealth-bridge/$item" "$STAGE/gsb-src/"
    fi
  done
  if [ -x "$GO_BIN" ]; then
    echo "[export] Cross-compilando GSB para macOS arm64 (Apple Silicon)..."
    (cd "$HOME/gemini-stealth-bridge" && CGO_ENABLED=0 GOOS=darwin GOARCH=arm64 "$GO_BIN" build -trimpath -ldflags="-s -w" -o "$STAGE/gsb-bin/gsb-darwin-arm64" ./cmd/gsb)
    echo "[export] Cross-compilando GSB para macOS amd64 (Intel)..."
    (cd "$HOME/gemini-stealth-bridge" && CGO_ENABLED=0 GOOS=darwin GOARCH=amd64 "$GO_BIN" build -trimpath -ldflags="-s -w" -o "$STAGE/gsb-bin/gsb-darwin-amd64" ./cmd/gsb)
  fi
fi

# 4. Configs base (e contas apenas se --include-accounts for passado)
ASWAP_DIR="$HOME/.local/share/antigravity-swap"
[ -f "$ASWAP_DIR/settings.json" ] && cp "$ASWAP_DIR/settings.json" "$STAGE/data/antigravity-swap/settings.json"
[ -f "$HOME/.gemini/antigravity-cli/settings.json" ] && cp "$HOME/.gemini/antigravity-cli/settings.json" "$STAGE/data/gemini-cli/settings.json"
[ -f "$HOME/.gemini-stealth-bridge/config.env" ] && cp "$HOME/.gemini-stealth-bridge/config.env" "$STAGE/data/gemini-stealth-bridge/config.env"

if [ "$INCLUDE_ACCOUNTS" = "1" ]; then
  echo "[export] Incluindo contas, credenciais AGY e cookies GSB (--include-accounts)..."
  mkdir -p "$STAGE/data/antigravity-swap/credentials" "$STAGE/data/antigravity-swap/usage"
  for f in accounts.json autoswitch_state.json; do
    [ -f "$ASWAP_DIR/$f" ] && cp "$ASWAP_DIR/$f" "$STAGE/data/antigravity-swap/$f"
  done
  [ -d "$ASWAP_DIR/credentials" ] && cp -R "$ASWAP_DIR/credentials/." "$STAGE/data/antigravity-swap/credentials/"
  [ -d "$ASWAP_DIR/usage" ] && cp -R "$ASWAP_DIR/usage/." "$STAGE/data/antigravity-swap/usage/"
  [ -f "$HOME/.gemini/antigravity-cli/antigravity-oauth-token" ] && cp "$HOME/.gemini/antigravity-cli/antigravity-oauth-token" "$STAGE/data/gemini-cli/"
  [ -d "$HOME/.gemini-stealth-bridge/accounts" ] && cp -R "$HOME/.gemini-stealth-bridge/accounts/." "$STAGE/data/gemini-stealth-bridge/accounts/"
fi

# 5. Chave SSH da VPS OpenBot + utilitário openbot-vm
[ -f "$HOME/.ssh/id_ed25519" ] && cp "$HOME/.ssh/id_ed25519" "$STAGE/data/ssh/"
[ -f "$HOME/.ssh/id_ed25519.pub" ] && cp "$HOME/.ssh/id_ed25519.pub" "$STAGE/data/ssh/"
[ -f "$HOME/.local/bin/openbot-vm" ] && cp "$HOME/.local/bin/openbot-vm" "$STAGE/data/bin/"

chmod +x "$STAGE/gsb-src/start.sh" 2>/dev/null || true

# Valida sintaxe dos scripts bash
bash -n "$STAGE/install.sh" "$STAGE/run.sh" "$STAGE/test.sh"

# Empacota em .tar.gz com permissão restrita
rm -f "$OUT_ARCHIVE"
tar -C /tmp -czf "$OUT_ARCHIVE" hermes-macbook-bundle
chmod 600 "$OUT_ARCHIVE"

echo "[export] Bundle gerado com sucesso:"
ls -lh "$OUT_ARCHIVE"
