# Decisiones del core `ai`

Log del core `ai` (nivel 4, decisión 0012). Desarrolla la decisión [0006](0006-ai-openrouter-eu-guardrails.md) y el diseño de la etapa E2. El código cita estas entradas por su número.

## AI-D1. Perfiles como código

- Cada perfil (`cores/ai/profiles.ts`) fija el modelo, el endpoint al que se ancla la petición (`provider.only`), los parámetros, los precios máximos y las listas de proveedores y modelos que la respuesta puede declarar.
- Todos sus números son enteros, porque el perfil se resume con JCS (AUD-D1): precios en micro-USD enteros por millón de tokens y temperatura en milésimas.
- La primera llamada con un perfil lo registra en `ai.profiles` con el SHA-256 de su JCS; cada fila de `ai.calls` apunta a `(profile_id, profile_hash)` con una clave foránea. Si el código cambia un perfil sin cambiarle el id, la llamada se niega con `profile_mismatch`: un cambio de modelo, parámetros o precios es un cambio controlado (decisión 0006) y sale con un id nuevo. `mezq_app` no puede actualizar `ai.profiles`.
- Perfiles iniciales: `embedding-titan-v2-1024` (`amazon/titan-embed-text-v2` en `amazon-bedrock/eu-west-1`, 1024 dimensiones) y `completion-sonnet-5-5` (`anthropic/claude-sonnet-5.5` en Amazon Bedrock UE). Son los candidatos de partida; el benchmark de E4 elige los definitivos.

## AI-D2. Ruta fijada y verificada

- La URL base es la constante `https://eu.openrouter.ai/api/v1`. No hay variable ni opción que la cambie; los tests sustituyen el `fetch` que lleva la petición, nunca la URL. Las redirecciones se rechazan (`redirect: 'error'`), porque llevarían la petición y la clave a otra URL.
- Cada petición lleva `provider` con `only: [endpoint del perfil]`, `allow_fallbacks: false`, `zdr: true`, `data_collection: 'deny'`, `require_parameters: true` y `max_price` con los precios del perfil. Con `require_parameters`, un proveedor que no admite `dimensions`, `input_type` o el esquema JSON queda fuera de la ruta y la petición falla, en lugar de recibir la petición sin ese parámetro.
- **Verificación de la ruta.** Ni la respuesta de `/embeddings` ni la de `/chat/completions` declaran el proveedor (OpenAPI de OpenRouter, leída el 2026-12-17: `id`, `model`, `usage`; en chat el proveedor solo aparece en `openrouter_metadata`, que es opcional). Por eso, tras cada respuesta, el core consulta `GET /generation?id=` en la misma URL base, que devuelve `provider_name`, `model` y `data_region` también para embeddings (`api_type: embeddings`). La respuesta solo se usa si el modelo de la respuesta y el del registro están en `acceptedModels`, el proveedor en `acceptedProviders` y la región es `europe`.
- Si algo no cuadra, o el registro no aparece tras varios intentos, el intento queda `rejected_route` con el motivo (`provider_not_accepted`, `model_not_accepted`, `region_not_accepted`, `route_unverified`) y con su coste, el resultado se descarta y no se reintenta.
- **Pendiente de `pnpm ai:smoke`:** el ejemplo de la documentación da a las respuestas de embeddings un id `embd-…`, y `/generation` solo acepta ids `gen-…`. Si en vivo un id de embeddings no se resuelve, todos los embeddings quedarán `route_unverified` (falla cerrado) y habrá que decidir otra forma de verificar el proveedor. Fijar el proveedor sí está documentado para embeddings (`provider`, mismo esquema que en chat).

## AI-D3. Registro de llamadas

- Una fila de `ai.calls` por intento HTTP, con el `request_id` de la llamada lógica y su número de intento. Guarda el SHA-256 y la longitud del cuerpo exacto enviado, el número de textos o mensajes, el consumidor (`documents.index`), la versión de prompt, la reserva y el coste, la ruta que informa OpenRouter (id de generación, proveedor, modelo y región), los tokens, el SHA-256 de la salida, la latencia y el estado.
- Nunca guarda textos, mensajes, salidas ni vectores, y el core no escribe logs. Los errores (`AiError`) llevan códigos y el id de la fila, nunca contenido ni respuestas de OpenRouter.
- Estados: `dispatched` (reservado y enviado), `succeeded`, `rejected_route`, `failed` (no llegó a un proveedor, OpenRouter lo rechazó o la salida no era válida) y `outcome_unknown`. Una fila liquidada no se reescribe.

## AI-D4. Presupuesto

- `ai.budgets` guarda el límite mensual de cada organización (y el de la plataforma, `organization_id` nulo) en micro-USD enteros. Sin fila no hay presupuesto y toda llamada se niega. El mes es el natural en UTC, como en los presupuestos de los Guardrails de OpenRouter.
- **Reserva antes de enviar.** En una transacción que se confirma antes de enviar nada, el core bloquea la fila del presupuesto (`for update`), suma el uso del mes y, si cabe el peor caso de la llamada, escribe el intento como `dispatched` con esa reserva; si no cabe, `budget_exhausted` y no se envía nada. El bloqueo hace que las reservas de una organización se tomen de una en una, así que su suma no supera el límite bajo concurrencia (test con diez llamadas a la vez y sitio para tres).
- **Uso del mes.** Cuenta el coste de cada intento liquidado y la reserva de los que siguen en vuelo o cuyo resultado se desconoce.
- **Peor caso.** Cada byte del cuerpo enviado cuenta como un token de entrada, más 16 tokens por texto o mensaje, más `max_tokens` de salida, a los precios máximos del perfil, que OpenRouter también aplica como `max_price`. Los tokenizadores de los proveedores UE (BPE por bytes, SentencePiece) emiten como mucho un token por byte.
- **Liquidación.** Con `usage.cost` de la respuesta (USD) redondeado hacia arriba a micro-USD tras quitar el ruido binario; si falta, `total_cost` del registro de generación, y si también falta, la reserva. Una respuesta descartada también se cobra.
- `setMonthlyBudget(trx, cambio)` fija el límite dentro de la transacción del llamante (`withTenant` de la organización, o fuera de toda organización para la plataforma) y registra `ai.budget.changed` con el límite anterior y el nuevo en el stream que corresponde (AUD-D2). Sus consumidores serán los ajustes de la organización y el operador; hoy, los tests y `pnpm ai:smoke`.

## AI-D5. Reintentos sin fallback y resultado desconocido

- Hasta 3 intentos por llamada, con espera exponencial. Nunca se cambia de proveedor ni de modelo: el reintento repite la misma petición.
- Se reintenta lo que no llegó a ejecutarse: una conexión que no se abrió (`ECONNREFUSED`, DNS…) y un 429.
- Otro 4xx (sin ruta, sin crédito, parámetro no admitido) se niega sin reintentar (`refused`).
- Después del envío (tiempo agotado, 5xx, cuerpo cortado o que no es JSON, un 200 con error):
  - En generación el intento queda `outcome_unknown`, su reserva sigue contando y no se repite: pudo ejecutarse y cobrarse, y E4 decide qué hacer.
  - En embeddings, que son idempotentes y baratos, el intento queda registrado igual y se reintenta.
- Una generación cortada por `max_tokens` (`finish_reason` distinto de `stop`), que no es JSON o que no pasa el validador del llamante se niega como `invalid_output`. El esquema se envía con `strict: true`, pero no todos los proveedores lo garantizan, así que `complete()` exige siempre un `parse` del llamante.

## AI-D6. Ámbitos

- Las llamadas de una organización corren en su `withTenant` (sin usuario: actúa el sistema) y las de la plataforma (el corpus regulatorio), fuera de todo ámbito de organización.
- Las políticas de `ai.calls` y `ai.budgets` dejan ver y escribir las filas de la organización en ámbito, o las de la plataforma solo sin organización en ámbito. `ai.profiles` pertenece al despliegue: todos los ámbitos lo leen y registran perfiles, nadie los cambia.

## AI-D7. Guardrail y comprobaciones manuales

- La especificación del Guardrail de OpenRouter que gobierna la clave del despliegue vive en `cores/ai/guardrail.json`: región `europe`, proveedores permitidos (Amazon Bedrock, Azure, Mistral), los modelos de los perfiles, ZDR obligatorio en todos los grupos sin *safety retention*, sin proveedores provisionales y reinicio mensual. Un test exige que admita todos los perfiles.
- `pnpm ai:guardrail:verify` compara el Guardrail vivo con la especificación (cada campo exacto, las listas como conjuntos, el límite mensual positivo) y comprueba que la clave del despliegue está asignada. Es manual: lo ejecuta el propietario con la clave de gestión. Solo imprime nombres de campos.
- `pnpm ai:smoke` hace una llamada real por perfil con textos sintéticos, sobre el stack local y con un presupuesto de plataforma de 0,10 USD, y con `--record` graba las respuestas como fixture del falso. Es manual, gasta crédito real y solo se ejecuta con la autorización del propietario.
- Los tests usan un falso de OpenRouter (Hono, en proceso, detrás del `fetch` del core) que copia las formas del fixture y rechaza cualquier URL fuera de la base UE. Hasta que corra `ai:smoke --record`, el fixture sale de la referencia de la API.

## AI-D8. Seudonimización

- `complete()` acepta un `Pseudonymizer` (`forward` sobre cada mensaje antes de enviarlo y `reverse` sobre la respuesta antes de analizarla). La única implementación es la identidad; las listas de términos de la organización y del expediente llegan con E4.