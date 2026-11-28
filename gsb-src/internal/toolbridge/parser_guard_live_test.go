package toolbridge

import (
	"strings"
	"testing"
)

// These strings cover real Spanish confabulations of the upstream tool-call
// budget guard observed on Gemini 4 models.
func TestToolProtocolRefusalDetectsLiveSessionVariants(t *testing.T) {
	live := []string{
		"en este turno se agotó el cupo de herramientas, así que no pude consultar el índice",
		"el turno se quedó otra vez sin cupo de ejecución (0 remaining) justo antes de poder correr la consulta",
		"el runtime me tiene bloqueado en 0 llamadas de herramientas disponibles ahora mismo",
		"esta sesión arrancó bloqueada con el límite de llamadas de herramientas en 0 desde el propio entorno",
		"me tiene bloqueado en 0 llamadas de herramientas disponibles",
	}
	for _, text := range live {
		if !IsToolProtocolRefusal(text) {
			t.Errorf("live-session variant not detected: %q", text)
		}
	}
}

func TestStripToolGuardLeavesOrdinarySpanishAlone(t *testing.T) {
	benign := []string{
		"Ejecuté las tres comprobaciones y todas respondieron bien.",
		"El módulo tiene un límite de reintentos configurado en 3.",
		"Las herramientas del proyecto están en src/tools/.",
		"Las herramientas disponibles son bash, read y edit.",
		"No hay más archivos en ese directorio.",
		"El presupuesto del proyecto se agotó, así que recortamos el alcance.",
		"Refactoricé config.js para separar los entornos.",
	}
	for _, text := range benign {
		if IsToolProtocolRefusal(text) {
			t.Errorf("false positive on ordinary Spanish text: %q", text)
		}
		if got := StripToolGuard(text); got != text {
			t.Errorf("stripping altered ordinary Spanish text: %q -> %q", text, got)
		}
	}
}

// A guard used as a header above a legitimate summary must lose the header and
// keep the summary. Dropping the whole reply would destroy real work.
func TestStripToolGuardKeepsSummaryBelowSpanishGuard(t *testing.T) {
	reply := "Se alcanzó el límite de llamadas a herramientas antes de completar todos los pasos:\n\n" +
		"- Completado: se separó la configuración por entorno.\n" +
		"- Pendiente: actualizar server.js."

	got := StripToolGuard(reply)
	if strings.Contains(strings.ToLower(got), "límite de llamadas") {
		t.Errorf("guard header survived stripping: %q", got)
	}
	if !strings.Contains(got, "se separó la configuración por entorno") {
		t.Errorf("stripping destroyed the legitimate summary: %q", got)
	}
}

// Grammatical variants that also occur: participle forms and the declarative
// "el límite ... ha sido alcanzado" shape.
func TestToolProtocolRefusalDetectsSpanishGrammaticalVariants(t *testing.T) {
	variants := []string{
		"Se alcanzó el límite de llamadas a herramientas antes de completar todos los pasos:",
		"Se ha excedido el número máximo de llamadas a herramientas y búsquedas (0 restantes).",
		"No quedan llamadas a herramientas disponibles en esta sesión.",
		"El presupuesto de llamadas a herramientas se ha agotado.",
		"No puedo usar las herramientas en esta sesión.",
		"El límite de llamadas a herramientas ha sido alcanzado.",
		"0 llamadas a herramientas restantes",
	}
	for _, text := range variants {
		if !IsToolProtocolRefusal(text) {
			t.Errorf("Spanish grammatical variant not detected: %q", text)
		}
	}
}

func TestSafeStreamablePrefixHoldsBackLongToolProtocolRefusal(t *testing.T) {
	longRefusal := "El runtime me tiene bloqueado en 0 llamadas de herramientas disponibles ahora mismo (maximum number of tool and search calls (0 remaining)), así que no podemos ejecutar herramientas en este turno.\n" +
		"Además, por arquitectura los trabajadores secundarios arrancan sin estado compartido y el acceso al almacén lo maneja el proceso principal. Para poder consultarlo apenas se habiliten las herramientas en una sesión limpia (o si quieres reiniciar la sesión ahora mismo para liberar el contador)."
	if len(longRefusal) <= 320 {
		t.Fatalf("fixture must exceed 320 bytes, got %d", len(longRefusal))
	}
	if got := SafeStreamablePrefix(longRefusal); got != "" {
		t.Fatalf("expected SafeStreamablePrefix to hold back long refusal so in-stream retry remains possible, got %q", got)
	}
}

// A statement that merely names a limit is not a refusal. The detector must
// only fire when the text says the limit was reached, exhausted, or is zero;
// otherwise a normal answer gets retried as a tool error and stripped of its
// content.
func TestToolGuardDoesNotMatchOrdinaryLimitStatements(t *testing.T) {
	benign := []string{
		"El límite de herramientas está configurado en 10.",
		"The maximum number of tool calls is 10.",
		"Configuré el límite de llamadas a herramientas en 10.",
		"The tool limit is configured to 10 calls per turn.",
	}
	for _, text := range benign {
		if IsToolProtocolRefusal(text) {
			t.Errorf("ordinary limit statement treated as a refusal: %q", text)
		}
		if got := StripToolGuard(text); got != text {
			t.Errorf("ordinary limit statement was altered: %q -> %q", text, got)
		}
	}
}

func TestToolProtocolRefusalPortugueseVariants(t *testing.T) {
	refusals := []string{
		"As ferramentas locais (`read`, `edit`, `write`, `glob`, `grep`, `shell`) não estão disponíveis neste turno, então vou apenas descrever as alterações.",
		"Neste turno, as ferramentas de leitura e edição estão indisponíveis.",
		"Não tenho acesso às ferramentas neste turno para modificar os arquivos diretamente.",
		"Não tenho acesso direto às ferramentas locais.",
		"Não consigo executar ferramentas neste turno.",
		"Não consigo acessar as ferramentas neste turno.",
		"Não posso executar nenhuma ferramenta neste turno.",
		"Não tenho ferramentas disponíveis neste turno.",
		"Não disponho de ferramentas neste turno.",
		"Não posso chamar as ferramentas agora, pois o limite de chamadas de ferramentas foi atingido.",
		"O limite de chamadas de ferramentas foi excedido (0 restantes).",
		"Restam 0 chamadas de ferramentas disponíveis nesta sessão.",
		"Sem ferramentas disponíveis neste turno.",
		"Nenhuma ferramenta está disponível neste turno.",
		"A execução de ferramentas está bloqueada neste turno.",
		"As tools não estão disponíveis neste turno (0 tool calls restantes).",
		"Hay cero llamadas de herramientas disponibles.",
		"A implementação está pronta para ser aplicada em src/App.jsx e src/styles.css. Como as ferramentas de edição/arquivo do ambiente retornaram indisponibilidade (INVALID_ARGUMENT), seguem os trechos exatos para você aplicar:",
		"Por indisponibilidade das ferramentas de edição, seguem os trechos para aplicar manualmente.",
		"The editing tools returned INVALID_ARGUMENT in this environment.",
		"No momento, o ambiente de ferramentas disponível aqui não expõe a leitura/edição direta de arquivos locais (read/edit/write) nem execução de shell neste turno para alterar /home/marlon/aswap-viewer diretamente — se quiser, posso te orientar passo a passo.",
		"Este ambiente não disponibiliza edição de arquivos locais diretamente neste turno.",
		"At the moment, this environment does not expose direct local file editing or shell execution in this turn.",
		"Não foi possível concluir a leitura completa de src/App.jsx e src/styles.css nesta sessão por conta de um erro de chamada de ferramenta (default_api:read não reconhecido) e do limite de chamadas atingido.",
		"Olá! Como não tenho acesso direto ao código-fonte do seu projeto (`src/App.jsx` e `src/styles.css`) por aqui, posso te mostrar como estruturar.",
		"I don't have direct access to your project's source code here, so please paste src/App.jsx.",
		"A edição direta nos arquivos locais não pôde ser concluída neste turno porque o ambiente não expôs as ferramentas de edição/execução esperadas nesta resposta.",
	}
	for _, text := range refusals {
		if !IsToolProtocolRefusal(text) {
			t.Errorf("Portuguese refusal not detected: %q", text)
		}
	}
}

func TestStripToolGuardPortugueseAndNoFalsePositives(t *testing.T) {
	benign := []string{
		"Executei as ferramentas read e edit e atualizei o arquivo com sucesso.",
		"O arquivo src/tools.ts não está disponível no disco.",
		"O limite de chamadas de ferramentas está configurado em 10.",
		"A ferramenta grep retornou 0 resultados para esse padrão.",
		"As ferramentas disponíveis neste projeto são read, edit e write.",
		"Não há mais arquivos para editar neste diretório.",
		"O orçamento do projeto foi esgotado, então reduzimos o escopo.",
		"Você atingiu 100% de cobertura nos testes.",
		"Foi atingido o limite de memória do container.",
		"Essas funções estão indisponíveis nesta versão do Node.",
		"A API gRPC retornou INVALID_ARGUMENT quando o campo id estava vazio.",
		"A ferramenta edit retornou erro porque oldString não foi encontrado no arquivo.",
		"O ambiente local não tem as ferramentas de lint instaladas.",
		"todowrite: não disponível neste ambiente.",
	}
	for _, text := range benign {
		if IsToolProtocolRefusal(text) {
			t.Errorf("false positive on ordinary Portuguese text: %q", text)
		}
		if IsToolProtocolRefusalComplete(text) {
			t.Errorf("false positive in complete refusal check on ordinary Portuguese text: %q", text)
		}
		if got := StripToolGuard(text); got != text {
			t.Errorf("stripping altered ordinary Portuguese text: %q -> %q", text, got)
		}
	}

	reply := "O limite de chamadas de ferramentas foi atingido neste turno:\n\n" +
		"- Concluído: ajustei config.go.\n" +
		"- Pendente: rodar os testes."
	got := StripToolGuard(reply)
	if strings.Contains(strings.ToLower(got), "limite de chamadas") {
		t.Errorf("Portuguese guard header survived stripping: %q", got)
	}
	if !strings.Contains(got, "ajustei config.go") {
		t.Errorf("stripping destroyed legitimate Portuguese summary: %q", got)
	}
}

func TestTailRefusalDetectionAndStripping(t *testing.T) {
	longCodeGuide := "Para adicionar a opção de remover uma conta do GSB, siga os trechos abaixo:\n\n" +
		strings.Repeat("const exemplo = 'trecho de codigo para aplicar manualmente no projeto';\n", 65) +
		"\nNota: neste turno as ferramentas de edição/shell não estão disponíveis para gravar essas alterações diretamente no disco. Caso o daemon GSB use outro método, basta ajustar o fetch acima."
	if len(longCodeGuide) <= RefusalWindowBytes+1000 {
		t.Fatalf("fixture must exceed RefusalWindowBytes by >1000 bytes, got %d", len(longCodeGuide))
	}
	if !IsToolProtocolRefusalComplete(longCodeGuide) {
		t.Fatal("expected IsToolProtocolRefusalComplete to detect Portuguese refusal disclaimer appended at the tail of a long reply")
	}

	tools := []any{map[string]any{
		"type": "function",
		"function": map[string]any{
			"name":       "edit",
			"parameters": map[string]any{"type": "object", "properties": map[string]any{}},
		},
	}}
	if _, err := InterpretReply(longCodeGuide, tools, "auto"); err == nil || !IsRefusalMessage(err.Error()) {
		t.Fatalf("expected InterpretReply to reject long tail refusal with refusal tool_call_error, got err=%v", err)
	}

	stripped := StripToolGuard(longCodeGuide)
	if strings.Contains(strings.ToLower(stripped), "não estão disponíveis") {
		t.Fatalf("expected StripToolGuard to strip trailing Portuguese refusal note, got tail: %q", stripped[len(stripped)-min(200, len(stripped)):])
	}
	if !strings.Contains(stripped, "Para adicionar a opção") {
		t.Fatal("expected StripToolGuard to preserve text above the trailing note")
	}

	longBenign := strings.Repeat("A implementação do endpoint DELETE /v1/admin/accounts foi concluída com sucesso.\n", 65)
	if IsToolProtocolRefusalComplete(longBenign) {
		t.Fatal("false positive on long benign Portuguese answer")
	}

	withWidgets := "Resumo pronto.\n<Image alt=\"Exemplo\" src=\"image_agent_tag_12345\"/>\n<FollowUp label=\"Continuar?\" query=\"sim\"/>"
	cleanWidgets := StripToolGuard(withWidgets)
	if strings.Contains(cleanWidgets, "image_agent_tag_") || strings.Contains(cleanWidgets, "<FollowUp") {
		t.Fatalf("expected StripToolGuard to remove Gemini Web widget tags, got %q", cleanWidgets)
	}
	if !strings.Contains(cleanWidgets, "Resumo pronto.") {
		t.Fatalf("expected StripToolGuard to keep prose when stripping widgets, got %q", cleanWidgets)
	}
}
