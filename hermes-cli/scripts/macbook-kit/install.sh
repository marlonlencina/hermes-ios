#!/usr/bin/env bash
# install.sh — Instala o Hermes CLI, aswap, GSB (Gemini Stealth Bridge) e configs
# base no macOS (Apple Silicon / Intel) ou Linux, pronto para adicionar suas próprias contas.
set -euo pipefail

BUNDLE_DIR="$(cd "$(dirname "$0")" && pwd)"
OS="$(uname -s)"
ARCH_RAW="$(uname -m)"
case "$ARCH_RAW" in
  arm64|aarch64) ARCH="arm64" ;;
  x86_64|amd64)  ARCH="amd64" ;;
  *)             ARCH="$ARCH_RAW" ;;
esac

INSTALL_DEPS=0
RUN_TESTS=1
RUN_AFTER=0
for arg in "$@"; do
  case "$arg" in
    --install-deps) INSTALL_DEPS=1 ;;
    --no-test)      RUN_TESTS=0 ;;
    --run)          RUN_AFTER=1 ;;
    -h|--help)
      cat <<EOF
Uso: ./install.sh [opções]

Opções:
  --install-deps   Instala node, python3 e azure-cli via Homebrew (se faltar no macOS)
  --no-test        Pula a execução automática de ./test.sh ao final
  --run            Abre o Hermes CLI interativo ao concluir a instalação
EOF
      exit 0
      ;;
  esac
done

export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"

log()  { printf "\033[1;35m[hermes-install]\033[0m %s\n" "$*"; }
ok()   { printf "\033[1;32m  ✔\033[0m %s\n" "$*"; }
warn() { printf "\033[1;33m  ⚠\033[0m %s\n" "$*"; }
err()  { printf "\033[1;31m  ✖\033[0m %s\n" "$*" >&2; }

log "Detectado: $OS ($ARCH)"

# 1. Dependências básicas (Node.js 18+, Python 3)
if [ "$INSTALL_DEPS" = "1" ] && [ "$OS" = "Darwin" ]; then
  if command -v brew >/dev/null 2>&1; then
    for pkg in node python azure-cli; do
      if ! brew list "$pkg" >/dev/null 2>&1; then
        log "Instalando $pkg via Homebrew..."
        brew install "$pkg" || warn "Não foi possível instalar $pkg via brew."
      fi
    done
  else
    warn "Homebrew não encontrado. Instale em https://brew.sh ou instale Node 18+ e Python 3 manualmente."
  fi
fi

if ! command -v node >/dev/null 2>&1; then
  err "Node.js 18+ não encontrado no PATH. No macOS, rode: brew install node (ou ./install.sh --install-deps)"
  exit 1
fi
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
if [ "$NODE_MAJOR" -lt 18 ]; then
  err "Node.js v$NODE_MAJOR detectado; é necessário Node.js 18+."
  exit 1
fi
ok "Node.js $(node -v)"

if ! command -v python3 >/dev/null 2>&1; then
  err "python3 não encontrado no PATH. No macOS, rode: brew install python"
  exit 1
fi
ok "Python $(python3 --version 2>&1)"

# 2. Preparar ~/.local/bin e PATH nos perfis de shell
mkdir -p "$HOME/.local/bin"

ensure_path_line() {
  local rc_file="$1"
  local line='export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH" # hermes-cli PATH'
  touch "$rc_file"
  if ! grep -q '# hermes-cli PATH' "$rc_file" 2>/dev/null; then
    printf '\n%s\n' "$line" >> "$rc_file"
    ok "PATH atualizado em $rc_file"
  fi
}

if [ "$OS" = "Darwin" ]; then
  ensure_path_line "$HOME/.zshrc"
  ensure_path_line "$HOME/.zprofile"
else
  ensure_path_line "$HOME/.bashrc"
fi

# 3. Instalar Hermes CLI em ~/code/hermes-cli
log "Instalando Hermes CLI em $HOME/code/hermes-cli..."
mkdir -p "$HOME/code"
rm -rf "$HOME/code/hermes-cli"
cp -R "$BUNDLE_DIR/hermes-cli" "$HOME/code/hermes-cli"
chmod +x "$HOME/code/hermes-cli/bin/hermes.js"
chmod +x "$HOME/code/hermes-cli/scripts/"*.py 2>/dev/null || true
ln -sf "$HOME/code/hermes-cli/bin/hermes.js" "$HOME/.local/bin/hermes"
ok "Comando 'hermes' ativado em $HOME/.local/bin/hermes"

# 4. Instalar biblioteca antigravity-swap (aswap) offline
log "Instalando aswap (antigravity-swap)..."
ASWAP_LIB_DIR="$HOME/.local/share/hermes-aswap-lib"
rm -rf "$ASWAP_LIB_DIR"
mkdir -p "$ASWAP_LIB_DIR"
cp -R "$BUNDLE_DIR/aswap-pkg/antigravity_swap" "$ASWAP_LIB_DIR/"
if [ -d "$BUNDLE_DIR/aswap-pkg/antigravity_swap-0.3.1.dist-info" ]; then
  cp -R "$BUNDLE_DIR/aswap-pkg/antigravity_swap-0.3.1.dist-info" "$ASWAP_LIB_DIR/"
fi

cat > "$HOME/.local/bin/aswap" <<'EOF'
#!/usr/bin/env bash
export PYTHONPATH="$HOME/.local/share/hermes-aswap-lib${PYTHONPATH:+:$PYTHONPATH}"
exec python3 -m antigravity_swap "$@"
EOF
chmod +x "$HOME/.local/bin/aswap"
ln -sf "$HOME/.local/bin/aswap" "$HOME/.local/bin/antigravity-swap"
ok "Comando 'aswap' instalado ($(aswap --version 2>/dev/null || echo ok))"

# 5. Preparar pasta e configs do antigravity-swap (AGY)
if [ "$OS" = "Darwin" ]; then
  ASWAP_DATA_DIR="$HOME/Library/Application Support/antigravity-swap"
else
  ASWAP_DATA_DIR="${XDG_DATA_HOME:-$HOME/.local/share}/antigravity-swap"
fi
log "Configurando antigravity-swap em: $ASWAP_DATA_DIR"
mkdir -p "$ASWAP_DATA_DIR/credentials" "$ASWAP_DATA_DIR/usage"
chmod 700 "$ASWAP_DATA_DIR/credentials"

if [ -f "$BUNDLE_DIR/data/antigravity-swap/settings.json" ]; then
  cp "$BUNDLE_DIR/data/antigravity-swap/settings.json" "$ASWAP_DATA_DIR/settings.json"
  chmod 600 "$ASWAP_DATA_DIR/settings.json"
fi

# Só restaura accounts/credentials/usage se o pacote foi gerado com --include-accounts;
# no pacote limpo, preserva contas já cadastradas nesta máquina ou cria accounts.json vazio.
if [ -f "$BUNDLE_DIR/data/antigravity-swap/accounts.json" ]; then
  cp "$BUNDLE_DIR/data/antigravity-swap/accounts.json" "$ASWAP_DATA_DIR/accounts.json"
  chmod 600 "$ASWAP_DATA_DIR/accounts.json"
  if [ -d "$BUNDLE_DIR/data/antigravity-swap/credentials" ]; then
    cp -R "$BUNDLE_DIR/data/antigravity-swap/credentials/." "$ASWAP_DATA_DIR/credentials/" 2>/dev/null || true
    chmod 600 "$ASWAP_DATA_DIR/credentials/"*.json 2>/dev/null || true
  fi
  if [ -d "$BUNDLE_DIR/data/antigravity-swap/usage" ]; then
    cp -R "$BUNDLE_DIR/data/antigravity-swap/usage/." "$ASWAP_DATA_DIR/usage/" 2>/dev/null || true
  fi
  ok "Contas e credenciais AGY restauradas do pacote"
else
  if [ ! -f "$ASWAP_DATA_DIR/accounts.json" ]; then
    printf '{"accounts": []}\n' > "$ASWAP_DATA_DIR/accounts.json"
    chmod 600 "$ASWAP_DATA_DIR/accounts.json"
  fi
  ok "Pool AGY limpa inicializada (pronta para adicionar suas contas no Mac)"
fi

# 6. Restaurar configurações base do ~/.gemini/antigravity-cli (modelo padrão)
if [ -d "$BUNDLE_DIR/data/gemini-cli" ]; then
  mkdir -p "$HOME/.gemini/antigravity-cli"
  if [ -f "$BUNDLE_DIR/data/gemini-cli/settings.json" ]; then
    cp "$BUNDLE_DIR/data/gemini-cli/settings.json" "$HOME/.gemini/antigravity-cli/settings.json"
  fi
  if [ -f "$BUNDLE_DIR/data/gemini-cli/antigravity-oauth-token" ]; then
    cp "$BUNDLE_DIR/data/gemini-cli/antigravity-oauth-token" "$HOME/.gemini/antigravity-cli/antigravity-oauth-token"
    chmod 600 "$HOME/.gemini/antigravity-cli/antigravity-oauth-token"
  fi
  ok "Configurações base do agy (~/.gemini/antigravity-cli) aplicadas"
fi

# 7. Instalar GSB (gemini-stealth-bridge) + binário nativo + config.env
log "Instalando Gemini Stealth Bridge (GSB) em $HOME/gemini-stealth-bridge..."
mkdir -p "$HOME/gemini-stealth-bridge"
cp -R "$BUNDLE_DIR/gsb-src/." "$HOME/gemini-stealth-bridge/"
chmod +x "$HOME/gemini-stealth-bridge/start.sh"

GSB_PREBUILT=""
if [ "$OS" = "Darwin" ] && [ -f "$BUNDLE_DIR/gsb-bin/gsb-darwin-$ARCH" ]; then
  GSB_PREBUILT="$BUNDLE_DIR/gsb-bin/gsb-darwin-$ARCH"
elif [ "$OS" = "Linux" ] && [ -f "$BUNDLE_DIR/gsb-bin/gsb-linux-$ARCH" ]; then
  GSB_PREBUILT="$BUNDLE_DIR/gsb-bin/gsb-linux-$ARCH"
fi

if [ -n "$GSB_PREBUILT" ]; then
  cp "$GSB_PREBUILT" "$HOME/gemini-stealth-bridge/gsb"
  chmod +x "$HOME/gemini-stealth-bridge/gsb"
  if [ "$OS" = "Darwin" ]; then
    xattr -d com.apple.quarantine "$HOME/gemini-stealth-bridge/gsb" 2>/dev/null || true
  fi
  touch "$HOME/gemini-stealth-bridge/gsb"
  ok "Binário nativo GSB instalado ($OS/$ARCH)"
elif command -v go >/dev/null 2>&1; then
  log "Compilando GSB localmente com Go..."
  (cd "$HOME/gemini-stealth-bridge" && go build -o gsb ./cmd/gsb)
  ok "GSB compilado com Go"
else
  warn "Binário pré-compilado do GSB não disponível para $OS/$ARCH e Go não encontrado."
fi

mkdir -p "$HOME/.gemini-stealth-bridge/accounts"
chmod 700 "$HOME/.gemini-stealth-bridge" "$HOME/.gemini-stealth-bridge/accounts"
if [ -f "$BUNDLE_DIR/data/gemini-stealth-bridge/config.env" ]; then
  cp "$BUNDLE_DIR/data/gemini-stealth-bridge/config.env" "$HOME/.gemini-stealth-bridge/config.env"
  chmod 600 "$HOME/.gemini-stealth-bridge/config.env"
fi
if [ -d "$BUNDLE_DIR/data/gemini-stealth-bridge/accounts" ] && [ -n "$(ls -A "$BUNDLE_DIR/data/gemini-stealth-bridge/accounts" 2>/dev/null)" ]; then
  cp -R "$BUNDLE_DIR/data/gemini-stealth-bridge/accounts/." "$HOME/.gemini-stealth-bridge/accounts/"
  chmod 600 "$HOME/.gemini-stealth-bridge/accounts/"*.json 2>/dev/null || true
  ok "Contas e config.env do GSB restaurados em ~/.gemini-stealth-bridge"
else
  ok "GSB configurado (pool limpa em ~/.gemini-stealth-bridge/accounts)"
fi

# 8. Restaurar chave SSH do OpenBot (sem sobrescrever chave já existente diferente) + openbot-vm
SSH_KEY_CFG="~/.ssh/id_ed25519"
if [ -f "$BUNDLE_DIR/data/ssh/id_ed25519" ]; then
  mkdir -p "$HOME/.ssh"
  chmod 700 "$HOME/.ssh"
  if [ ! -f "$HOME/.ssh/id_ed25519" ] || cmp -s "$BUNDLE_DIR/data/ssh/id_ed25519" "$HOME/.ssh/id_ed25519"; then
    cp "$BUNDLE_DIR/data/ssh/id_ed25519" "$HOME/.ssh/id_ed25519"
    chmod 600 "$HOME/.ssh/id_ed25519"
    if [ -f "$BUNDLE_DIR/data/ssh/id_ed25519.pub" ]; then
      cp "$BUNDLE_DIR/data/ssh/id_ed25519.pub" "$HOME/.ssh/id_ed25519.pub"
      chmod 644 "$HOME/.ssh/id_ed25519.pub"
    fi
    ok "Chave SSH restaurada em ~/.ssh/id_ed25519"
  else
    cp "$BUNDLE_DIR/data/ssh/id_ed25519" "$HOME/.ssh/id_ed25519_openbot"
    chmod 600 "$HOME/.ssh/id_ed25519_openbot"
    if [ -f "$BUNDLE_DIR/data/ssh/id_ed25519.pub" ]; then
      cp "$BUNDLE_DIR/data/ssh/id_ed25519.pub" "$HOME/.ssh/id_ed25519_openbot.pub"
      chmod 644 "$HOME/.ssh/id_ed25519_openbot.pub"
    fi
    SSH_KEY_CFG="~/.ssh/id_ed25519_openbot"
    warn "Já existia outra ~/.ssh/id_ed25519; chave da VPS salva em ~/.ssh/id_ed25519_openbot"
  fi
fi

if [ -f "$BUNDLE_DIR/data/bin/openbot-vm" ]; then
  cp "$BUNDLE_DIR/data/bin/openbot-vm" "$HOME/.local/bin/openbot-vm"
  chmod +x "$HOME/.local/bin/openbot-vm"
  ok "Utilitário 'openbot-vm' instalado em ~/.local/bin/openbot-vm"
fi

# 8b. Restaurar configurações do OpenCode (~/.config/opencode)
if [ -d "$BUNDLE_DIR/data/opencode" ]; then
  mkdir -p "$HOME/.config/opencode"
  for f in opencode.json AGENTS.md; do
    if [ -f "$BUNDLE_DIR/data/opencode/$f" ]; then
      cp "$BUNDLE_DIR/data/opencode/$f" "$HOME/.config/opencode/$f"
    fi
  done
  ok "Configurações do OpenCode restauradas em ~/.config/opencode"
fi

# 9. Gravar configuração do Hermes CLI adaptada para este sistema
mkdir -p "$HOME/.config/hermes-cli"
node -e '
const fs = require("node:fs");
const [outPath, dataDir, sshKey] = process.argv.slice(1);
let base = {};
try { base = JSON.parse(fs.readFileSync(outPath, "utf8")); } catch {}
const cfg = {
  dataDir,
  autoReloadSeconds: typeof base.autoReloadSeconds === "number" ? base.autoReloadSeconds : 30,
  gsb: {
    baseUrl: "http://127.0.0.1:20133",
    token: "public",
    scriptPath: "~/gemini-stealth-bridge/start.sh",
    ...(base.gsb || {}),
  },
  openbot: {
    resourceGroup: "rg-openbot",
    vmName: "vm-openbot",
    sshUser: "marlon",
    sshHost: "23.100.81.61",
    sshKey,
    configDir: "/var/lib/openbot/.config/OpenBot",
    panelUrl: "https://openbot.run/app",
    ...(base.openbot || {}),
    sshKey,
  },
};
fs.writeFileSync(outPath, JSON.stringify(cfg, null, 2) + "\n", "utf8");
' "$HOME/.config/hermes-cli/config.json" "$ASWAP_DATA_DIR" "$SSH_KEY_CFG"
ok "Configuração do Hermes CLI gravada em ~/.config/hermes-cli/config.json"

# 10. Avisos finais sobre binários nativos opcionais
echo ""
if ! command -v agy >/dev/null 2>&1; then
  warn "Binário 'agy' não encontrado no PATH. Instale a versão macOS do agy para adicionar contas OAuth, atualizar cotas e rodar sessões."
fi
if ! command -v az >/dev/null 2>&1; then
  warn "Azure CLI ('az') não encontrada. Para ligar/desalocar a VM Azure: brew install azure-cli && az login"
fi

if [ "$RUN_TESTS" = "1" ] && [ -x "$BUNDLE_DIR/test.sh" ]; then
  echo ""
  "$BUNDLE_DIR/test.sh"
fi

echo ""
log "Instalação concluída!"
echo "  Para abrir o Hermes agora:  ./run.sh   (ou abra um novo terminal e digite: hermes)"
echo "  Para abrir já com GSB:      ./run.sh --with-gsb"
echo "  Para cadastrar contas:      tecla 'a' na aba [1] AGY e tecla 'a' na aba [2] GSB"

if [ "$RUN_AFTER" = "1" ]; then
  exec "$BUNDLE_DIR/run.sh"
fi
