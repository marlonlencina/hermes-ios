# Hermes CLI

Central interativa de terminal (TUI + subcomandos CLI) **sem dependências externas** em Node.js puro para monitorar e controlar os três módulos do Hermes:

1. **AGY (`antigravity-swap`)**: uso global combinado (`5h` e `7d`), conta ativa, modelo em uso no `agy` (leitura e troca), lista/detalhes das contas, refresh via `agy /usage`, adicionar conta (atual ou OAuth isolado), remover, verificar e editor de `aswap config`.
2. **Gemini Web (GSB)**: cotas e contas via API local (`127.0.0.1:20133`), iniciar/reiniciar/parar `~/gemini-stealth-bridge/start.sh` com terminal de logs embutido, trocar estratégia e adicionar/remover contas.
3. **Agentes / OpenBot (VPS Azure)**: status da VM Azure (`az vm show`), ligar/desalocar VM, controle de `openbot.service` via SSH, contas conectadas com cotas, agentes configurados e visualizador de logs (`journalctl`).

## Como rodar

Requer **Node.js 18.17+** (nenhum `npm install` é necessário).

```bash
cd ~/code/hermes-cli
node ./bin/hermes.js
```

Para instalar o comando `hermes` globalmente no PATH (opcional):

```bash
cd ~/code/hermes-cli
npm link
hermes
```

## Atalhos na interface interativa (TUI)

| Tecla | Ação |
| --- | --- |
| `1` `2` `3` `4` ou `Tab` | Alterna entre **AGY**, **GSB**, **Agentes (VPS)** e **Configs** |
| `↑` / `↓` ou `j` / `k` | Navega nas listas ou rola logs |
| `m` | Alterna exibição entre **Usado %** e **Restante %** |
| `?` | Abre tela de ajuda |
| `q` ou `Ctrl+C` | Sai encerrando processos iniciados pela sessão |

### Aba `[1]` AGY (`antigravity-swap`)
- `r` — Atualiza cota do slot selecionado (`agy /usage`)
- `R` — Atualiza todas as contas em paralelo
- `l` — Recarrega os arquivos JSON do disco
- `M` — Altera o modelo do `agy` (sessão atual + padrão do `aswap`)
- `a` — Adiciona conta (login Google OAuth isolado ou conta já logada)
- `d` — Remove conta selecionada (com confirmação)
- `v` — Verifica conta selecionada
- `w` / `b` / `f` / `/` — Alterna janela (`all`/`5h`/`7d`), breakdown por conta, filtro (`all`/`available`/`used`) e busca

### Aba `[2]` Gemini Web (GSB)
- `r` — Atualiza cotas/contas da API do GSB
- `s` / `x` — Inicia/reinicia ou para o `start.sh` do GSB
- `t` / `c` — Abre/fecha painel de logs do GSB / limpa logs
- `a` / `d` / `e` — Adiciona conta (`browser-login` ou cookie), remove conta ou troca estratégia

### Aba `[3]` Agentes (OpenBot VPS)
- `r` — Atualiza estado da VM Azure + SSH + agentes + cotas
- `S` / `X` — Liga (`az vm start`) ou desaloca (`az vm deallocate`) a VM Azure
- `u` / `p` / `k` — `systemctl restart` / `start` / `stop` do `openbot.service`
- `g` / `L` — Abre/fecha visualizador de logs (`journalctl`) / recarrega logs

### Aba `[4]` Configs
- `Enter` — Edita configuração local do Hermes CLI ou chave do `aswap config`
- `u` — Restaura chave do `aswap config` para o padrão (`unset`)
- `r` — Recarrega `aswap config --json`

## Subcomandos diretos (CLI)

```bash
node ./bin/hermes.js status [--json]
node ./bin/hermes.js refresh [slot] [--json]
node ./bin/hermes.js model [set <slug> --scope both|current|aswap_default]
node ./bin/hermes.js add [--alias <nome>]
node ./bin/hermes.js remove <slot>
node ./bin/hermes.js config [list|set <chave> <valor>|unset <chave>]
node ./bin/hermes.js gsb [status|strategy <nome>|remove <id>] [--json]
node ./bin/hermes.js agents [status|logs [N]|vm start|vm stop|service start|stop|restart] [--json]
```

## Testes

```bash
node --test test/*.test.js
```
