# Hermes CLI — Pacote Portátil Limpo para MacBook

Este pacote instala o **Hermes CLI** completo no macOS (Apple Silicon `arm64` e Intel `x86_64`) **sem copiar contas ou tokens do WSL**, deixando tudo pronto para você cadastrar uma pool exclusiva de contas no Mac (sem conflito de cotas ou cookies):

- **Hermes CLI** (`~/code/hermes-cli`) com TUI interativa e subcomandos (`hermes`).
- **aswap** (`antigravity-swap 0.3.1`, biblioteca Python pura sem dependências) + `settings.json` base (`accounts.json` limpo).
- **GSB (`gemini-stealth-bridge`)** com código-fonte, **binários nativos macOS pré-compilados** (`arm64` e `amd64`, sem precisar instalar Go) + `config.env` base (pasta `accounts/` limpa).
- **OpenBot VPS / Azure:** configuração da VPS, chave SSH (`~/.ssh/id_ed25519` ou `id_ed25519_openbot` caso já exista outra chave) e utilitário `openbot-vm`.

## Como instalar no MacBook

```bash
tar -xzf hermes-macbook-bundle.tar.gz
cd hermes-macbook-bundle
./install.sh
```

> Se o Mac ainda não tiver Node.js 18+ ou Azure CLI e você usar Homebrew:
> ```bash
> ./install.sh --install-deps
> ```

## Como adicionar suas contas novas no Mac

1. Instale o binário macOS do `agy` (se ainda não estiver instalado).
2. Abra o Hermes com GSB ativo:
   ```bash
   ./run.sh --with-gsb
   ```
3. **Contas AGY (`aswap`):** na aba `[1]`, pressione **`a`** e escolha **Login Google isolado (OAuth)** para adicionar suas contas.
4. **Contas GSB (Gemini Web):** na aba `[2]`, pressione **`a`** e escolha **`browser-login`** (ou importar cookies) para adicionar suas contas.

## Comandos úteis

```bash
./test.sh                # valida toda a instalação
./run.sh                 # abre o Hermes CLI (TUI interativa)
./run.sh --with-gsb      # inicia o GSB em segundo plano e abre o Hermes
hermes status            # resumo AGY (após abrir novo terminal ou `source ~/.zshrc`)
```

> **Segurança:** apague o arquivo `hermes-macbook-bundle.tar.gz` após instalar, pois ele contém a chave SSH da VPS OpenBot.
