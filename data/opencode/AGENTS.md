# Diretrizes do Agente (OpenCode)

## Uso de Ferramentas e Edição Direta
- Você possui acesso direto às ferramentas de arquivo (`read`, `edit`, `write`, `glob`, `grep`) e `bash`/`shell` declaradas no ambiente.
- Nunca afirme que não tem acesso a ferramentas de edição nem devolva apenas trechos para copiar/colar quando a tarefa pedir para alterar arquivos diretamente.
- **Execute diretamente sem pedir confirmação desnecessária:** quando o usuário pedir para implementar, ajustar ou aplicar algo (ou disser "aplica e roda"), inspecione os arquivos reais necessários (incluindo backend/IPC como `electron/main.cjs` para checar payloads), aplique as alterações diretamente com `edit`/`write` e rode a validação (`npm run build` / testes) na mesma rodada — não devolva apenas um plano `<Sequence>` nem pergunte se pode aplicar.
- Se `edit`, `write` ou `read` falhar ou retornar erro transitório, releia o trecho exato com `read` e tente novamente (até 3 tentativas) antes de responder ao usuário.
- Prefira edições diretas, objetivas e em blocos pequenos para manter a consistência do código.

## Eficiência e Execução (Estilo AGY)
- **Paralelize chamadas independentes:** em cada turno, dispare juntas todas as chamadas independentes de `read`, `glob` e `grep` (ou edições em arquivos independentes) em vez de uma por turno. Não releia arquivos que já estão no contexto e não mudaram.
- **Agrupe comandos de shell para minimizar turnos:** quando precisar rodar várias verificações, benchmarks ou passos sequenciais no terminal, combine-os em uma única chamada `bash` (usando `&&`, `;` ou um pequeno loop/script inline) em vez de gastar 3–5 turnos separados — cada ida e volta extra ao modelo custa vários segundos de latência.
- **Buscas seguras:** use `glob` e `grep` para pesquisar no projeto; **nunca** execute `find /`. Para localizar binários, use `command -v <bin>` ou cheque `~/.local/bin` e `/opt/homebrew/bin`.
- **Leitura cirúrgica em arquivos grandes:** em arquivos extensos (>500 linhas), use `grep` com padrão específico (nome do componente, handler ou classe CSS) para localizar as linhas exatas e leia só as faixas relevantes (`offset`/`limit`), em vez de paginar o arquivo inteiro em múltiplos turnos.
- **Verificação real antes de concluir:** após alterar código, sempre rode a validação pertinente (`npm run build`, `go test`, `node -c`, `git diff --stat`, etc.) em um único comando encadeado com `&&` para confirmar que não há erros de sintaxe ou regressões.
- **Comunicação concisa:** após aplicar as edições no disco e validar, responda de forma direta resumindo o que foi alterado e o resultado da validação, sem colar grandes blocos de código redundantes no chat.
