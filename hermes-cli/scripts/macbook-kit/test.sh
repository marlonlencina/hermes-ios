#!/usr/bin/env bash
# test.sh — Valida a instalação do Hermes CLI, aswap, GSB, configs e pré-requisitos.
set -euo pipefail

export PATH="$HOME/.local/bin:$HOME/.opencode/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"

PASS=0
WARN=0
FAIL=0

ok()   { printf "\033[1;32m  [PASS]\033[0m %s\n" "$*"; PASS=$((PASS + 1)); }
warn() { printf "\033[1;33m  [WARN]\033[0m %s\n" "$*"; WARN=$((WARN + 1)); }
fail() { printf "\033[1;31m  [FAIL]\033[0m %s\n" "$*"; FAIL=$((FAIL + 1)); }

echo "=== VERIFICAÇÃO HERMES CLI ==="

if command -v node >/dev/null 2>&1; then
  ok "Node.js: $(node -v)"
else
  fail "Node.js não encontrado"
fi

if command -v python3 >/dev/null 2>&1; then
  ok "Python3: $(python3 --version 2>&1)"
else
  fail "python3 não encontrado"
fi

if [ -f "$HOME/code/hermes-cli/test/hermes.test.js" ]; then
  if node --test "$HOME/code/hermes-cli/test/hermes.test.js" >/dev/null 2>&1; then
    ok "Testes unitários do Hermes CLI (node --test)"
  else
    fail "Testes unitários do Hermes CLI falharam"
  fi
else
  fail "Pasta ~/code/hermes-cli não encontrada"
fi

if command -v aswap >/dev/null 2>&1; then
  ok "aswap instalado: $(aswap --version 2>&1)"
  if aswap config --json >/dev/null 2>&1; then
    ok "aswap config --json respondeu normalmente"
  else
    warn "aswap config --json retornou erro"
  fi
else
  fail "Comando aswap não encontrado"
fi

if command -v hermes >/dev/null 2>&1; then
  STATUS_OUT="$(hermes status 2>&1 || true)"
  if echo "$STATUS_OUT" | grep -q "HERMES — STATUS AGY"; then
    SUMMARY="$(echo "$STATUS_OUT" | sed -n '2p')"
    ok "hermes status OK ($SUMMARY)"
  else
    fail "hermes status falhou: $(echo "$STATUS_OUT" | head -n 1)"
  fi
else
  fail "Comando hermes não encontrado no PATH"
fi

if [ -x "$HOME/gemini-stealth-bridge/gsb" ]; then
  GSB_ACC_COUNT="$(find "$HOME/.gemini-stealth-bridge/accounts" -maxdepth 1 -name '*.json' 2>/dev/null | wc -l | tr -d ' ')"
  ok "Binário GSB presente em ~/gemini-stealth-bridge/gsb ($GSB_ACC_COUNT conta(s) cadastrada(s))"
  if curl -fsS --max-time 2 http://127.0.0.1:20133/v1/quota >/dev/null 2>&1; then
    ok "API GSB já está respondendo em http://127.0.0.1:20133"
  else
    warn "GSB ainda não está rodando (inicie pela aba [2] com tecla 's' ou via ./run.sh --with-gsb)"
  fi
else
  warn "Binário ~/gemini-stealth-bridge/gsb não encontrado"
fi

if command -v agy >/dev/null 2>&1; then
  ok "Binário agy encontrado: $(command -v agy)"
else
  warn "Binário agy não encontrado (instale o agy para macOS para adicionar contas e rodar 'hermes refresh')"
fi

if command -v az >/dev/null 2>&1; then
  ok "Azure CLI (az) encontrada: $(command -v az)"
else
  warn "Azure CLI (az) não encontrada (opcional — para ligar/desalocar VM na aba [3])"
fi

if command -v opencode >/dev/null 2>&1; then
  ok "OpenCode encontrado: $(opencode --version 2>&1 | head -n 1)"
else
  warn "OpenCode não encontrado (instale via: curl -fsSL https://opencode.ai/install | bash)"
fi

if [ -f "$HOME/.config/opencode/opencode.json" ]; then
  ok "Config OpenCode presente em ~/.config/opencode/opencode.json"
else
  warn "Config ~/.config/opencode/opencode.json não encontrada"
fi

if [ -f "$HOME/.ssh/id_ed25519" ] || [ -f "$HOME/.ssh/id_ed25519_openbot" ]; then
  ok "Chave SSH da VPS OpenBot presente"
else
  warn "Chave SSH da VPS OpenBot não encontrada em ~/.ssh"
fi

echo ""
echo "Resumo: $PASS PASS · $WARN WARN · $FAIL FAIL"
[ "$FAIL" -eq 0 ]
