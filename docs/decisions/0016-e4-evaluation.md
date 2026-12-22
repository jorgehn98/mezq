---
status: accepted
date: 2026-12-18
decision-makers: [Propietario, orquestador]
revisit-if: QA del piloto fija los umbrales de rubric-v1 o cambia los valores de la recomendación; T25 elige otro modelo o necesita más de 16 384 tokens de salida; el coste real por evaluación se aleja de unos 0,40 USD con contexto lleno; aparece la necesidad de seudonimizar los embeddings.
---
# 0016. E4: evaluación con IA de un expediente enviado

## Context and problem statement
E4 evalúa la revisión enviada de un expediente de desviación (E3) con un modelo de lenguaje y produce hallazgos con citas que E5 revisa y firma. La evaluación debe apoyarse solo en texto que exista en una instantánea congelada (SC-11), abstenerse cuando no hay evidencia, ser repetible y auditable, no superar el presupuesto de IA de la organización (AI-D4) y no repetir sola una llamada cuyo resultado se desconoce (SC-12, AI-D5). Nunca cierra una desviación, aprueba nada ni libera un lote: propone, y QA decide.

## Considered options
* Una sola llamada de generación por evaluación, con recuperación determinista (consultas en plantillas de código), salida estructurada y verificación literal de cada cita en código.
* Varias llamadas por dimensión o un agente que decide qué buscar.
* Consultas o reranking escritos por un LLM.
* Validación de todo o nada de la salida, como el legacy: una cita mala rechaza la evaluación entera.

## Decision outcome
Elegida la primera. Una llamada es más barata, más fácil de reservar en el presupuesto y de reproducir que varias o un agente, y la recuperación determinista se versiona y se puede repetir byte a byte. La verificación por afirmación conserva lo que el modelo sí apoyó con texto real: una afirmación se degrada a «evidencia insuficiente» solo cuando no tiene ninguna cita válida, y una cita mala no tira la ejecución (ni su coste).

### Decisiones del propietario (2026-12-18)
- **Reevaluar.** Se puede reevaluar la misma revisión con motivo auditado. Todas las evaluaciones quedan visibles y el PDF de E5 las lista todas.
- **Recomendación de estado.** Cuatro valores, pendientes de confirmar con QA del piloto: `complete_for_qa_decision`, `needs_more_information`, `needs_reclassification` y `needs_investigation`. Ninguno cierra, aprueba ni libera.
- **Seudonimización.** Solo en la generación. Los embeddings (la indexación de E2 y las consultas de E4) van en claro al proveedor fijado, con ZDR y en la UE; la descripción de seguridad de E7 lo dice.
- **Contexto por evaluación.** Unos 150k tokens estimados (`CONTEXT_TOKEN_BUDGET`), con 16 384 de salida desde el 2026-12-23 (razonamiento y respuesta; antes 8 192, AI-D1). Con 50 USD al mes caben unas 125 evaluaciones con contexto lleno y 250–300 típicas; la reserva máxima es de unos 1,76 USD.

### Decisiones del orquestador (2026-12-18)
- **Rúbrica.** `rubric-v1` es provisional: el harness informa las métricas y no da veredicto hasta que QA/RA del piloto fije los umbrales. La elección del modelo queda en T25.
- **Sin release activa del corpus** la evaluación falla cerrada (`corpus_unavailable`) antes de cualquier llamada.
- **Corpus.** Solo entran elementos `current`; `draft`, `adopted_future` y `superseded` no llegan al contexto.
- **Lista de términos.** Vive en `ai` (nivel 4), junto al presupuesto.
- **Documentos del expediente.** Completos mientras quepan; si no, se busca dentro de ellos y se avisa (`context_truncated`).
- **Una llamada de generación por evaluación.** Sin agentes ni llamadas por dimensión; las consultas no las escribe un LLM.
- **Verificación por afirmación.** Una cita mala no rechaza la salida. Una afirmación sin ninguna cita verificada se degrada a «evidencia insuficiente».
- **Sin dependencias nuevas.**

### Restricciones heredadas
- Ruta fijada sin fallback por `eu.openrouter.ai` con ZDR (AI-D1, AI-D2); presupuesto de 50 USD al mes por organización, que bloquea antes de llamar (AI-D4); una lease vencida en `dispatched` da `outcome_unknown` sin reintento (AI-D5, decisión 0004); la misma orden con la misma clave no crea otra evaluación ni otra reserva; las SOP vigentes entran por `documents.currentSops` (decisión 0015).
- Sin clave de OpenRouter todo se construye y se prueba contra el falso; lo que necesita la clave va a T25.

### Core `evaluations` (nivel 7, decisión 0012)
- Dueño de las evaluaciones, sus instantáneas con los pasajes copiados, sus ejecuciones, hallazgos y citas, en el esquema `evaluations`. Usa `cases` (instantánea de la revisión, `beginEvaluation`, `endEvaluation`), `documents`, `knowledge`, `corpus`, `ai` y `audit` por sus canales, y publica para E5 la evaluación para revisión, la lista, el manifiesto y `verifyQuote`. El detalle está en [evaluations.md](evaluations.md) (`EVL-D*`).
- Contratos en `@mezq/contracts/evaluations`: estados, secciones, tipos y severidades de hallazgo, `support`, los valores de la recomendación, las vistas que lee la web, los códigos de error y el esquema de salida `mezq.evaluation.v1` en sus dos formas.
- Las funciones puras (salida, verificación, consultas, contexto y prompt) viven en `apps/server/src/cores/evaluations`; el seudonimizador, en `apps/server/src/cores/ai/pseudonymize.ts`.
- Reparto: T20 contratos, funciones puras y este ADR; T21 los canales de `ai`, `knowledge`, `corpus` y `cases`; T22 el core (migración, jobs, valla, conciliación y lecturas); T23 HTTP y web; T24 el harness `pnpm evals`; T25, bloqueada por la clave, la elección del modelo y la evaluación de humo real.

### Consequences
* Good: cada conclusión mostrada se apoya en una cita literal comprobada en código sobre texto congelado; lo que no se apoya se ve como «evidencia insuficiente», sin borrarse.
* Good: consultas, prompt, esquema y recuperación llevan versión y hash; un cambio de cualquiera es un cambio controlado (decisión 0006) que pasa por el harness.
* Bad: la verificación es literal, no semántica: comprueba que el texto citado existe, no que sea pertinente. La interfaz lo dice y E5 lo decide por hallazgo.
* Bad: una evaluación con contexto lleno reserva unos 1,76 USD y cuesta unos 0,40 más lo que razone el modelo (sin medir, T25); el último tramo del presupuesto mensual no admite otra evaluación.
* Bad: con la seudonimización activa se pierden las mayúsculas y las flexiones de los términos al restaurarlos.

## More information
Diseño de partida en `work/mezq-v1/architecture/stage-04.md` (sin versionar), con una segunda opinión independiente del 2026-12-18 que se adopta salvo en el tamaño del contexto (150k tokens) y los topes de la salida. Ventanas de contexto de los candidatos leídas el 2026-12-18 en `eu.openrouter.ai/api/v1/models/{id}/endpoints`: `anthropic/claude-sonnet-5.5` (Bedrock eu-west-1, 1 000 000), `openai/gpt-6.2-sol` (Azure UE, 1 050 000) y `mistralai/mistral-large-4-0` (Mistral UE, 524 288); 150k de entrada y 16 384 de salida caben en los tres con margen.