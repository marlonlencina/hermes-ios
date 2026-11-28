# Hermes CLI — Kit Portátil para macOS

Central interativa de terminal (**Hermes CLI**) com os três módulos — **AGY (`antigravity-swap`)**, **Gemini Web (`GSB`)** e **Agentes (`OpenBot VPS`)** — pronta para instalar no MacBook (Apple Silicon `arm64` e Intel `x86_64`) com pool de contas limpa.

## O que vem incluído

- **`hermes-cli/`**: TUI interativa e subcomandos CLI em Node.js puro (zero dependências npm).
- **`aswap-pkg/`**: biblioteca Python pura `antigravity-swap 0.3.1` (funciona offline sem `pip`/`uv`).
- **`gsb-src/` + `gsb-bin/`**: código-fonte e binários nativos macOS pré-compilados (`darwin/arm64` e `darwin/amd64`, sem precisar instalar Go).
- **`data/`**: apenas configurações base (`settings.json`, `config.env`, utilitário `openbot-vm`) — **sem contas, tokens OAuth, cookies ou chaves SSH privadas**.
- **Scripts executáveis:** `install.sh`, `run.sh` e `test.sh`.

## Como instalar no MacBook

```bash
git clone git@github.com:marlonlencina/hermes-ios.git
cd hermes-ios
./install.sh              # ou ./install.sh --install-deps (instala node/python/az via Homebrew)
```

## Como rodar e testar

```bash
./test.sh                 # valida toda a instalação
./run.sh                  # abre o Hermes CLI (TUI interativa)
./run.sh --with-gsb       # sobe o GSB em segundo plano e abre o Hermes
```

Após abrir um novo terminal (ou `source ~/.zshrc`), o comando `hermes` funciona de qualquer pasta.

## Adicionando suas contas no Mac

1. Instale o binário macOS do `agy` (necessário para `hermes refresh` e login OAuth).
2. Abra o Hermes (`./run.sh --with-gsb`):
   - **Aba `[1]` AGY:** pressione **`a`** → Login Google isolado (OAuth).
   - **Aba `[2]` GSB:** pressione **`a`** → `browser-login` (ou importar cookies).
3. **Aba `[3]` Agentes (VPS OpenBot):** copie sua chave SSH privada manualmente para `~/.ssh/id_ed25519` (`chmod 600`) fora do Git, e opcionalmente rode `brew install azure-cli && az login`.
