#!/usr/bin/env bash
# run.sh — Executa o Hermes CLI (e opcionalmente inicia o GSB em segundo plano).
set -euo pipefail

export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"

WITH_GSB=0
PASS_ARGS=()
for arg in "$@"; do
  if [ "$arg" = "--with-gsb" ]; then
    WITH_GSB=1
  else
    PASS_ARGS+=("$arg")
  fi
done

if [ "$WITH_GSB" = "1" ]; then
  if ! curl -fsS --max-time 2 http://127.0.0.1:20133/v1/quota >/dev/null 2>&1; then
    if [ -x "$HOME/gemini-stealth-bridge/start.sh" ]; then
      echo "[hermes] Iniciando GSB em background (log: /tmp/hermes-gsb.log)..."
      nohup "$HOME/gemini-stealth-bridge/start.sh" >/tmp/hermes-gsb.log 2>&1 &
      sleep 1.5
    else
      echo "[hermes] Aviso: ~/gemini-stealth-bridge/start.sh não encontrado." >&2
    fi
  fi
fi

if [ -x "$HOME/.local/bin/hermes" ]; then
  exec "$HOME/.local/bin/hermes" ${PASS_ARGS[@]+"${PASS_ARGS[@]}"}
elif [ -f "$HOME/code/hermes-cli/bin/hermes.js" ]; then
  exec node "$HOME/code/hermes-cli/bin/hermes.js" ${PASS_ARGS[@]+"${PASS_ARGS[@]}"}
else
  echo "Hermes CLI não instalado ainda. Rode ./install.sh primeiro." >&2
  exit 1
fi
