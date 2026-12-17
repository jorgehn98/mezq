---
status: accepted
date: 2026-12-17
decision-makers: [Propietario]
revisit-if: OpenRouter cambia la elegibilidad ZDR de los proveedores elegidos; el benchmark de evals indica otro modelo; aparece un contrato directo con un proveedor UE.
---
# 0006. IA por OpenRouter UE con guardrails, modelo fijado y gobierno de cambios

## Context and problem statement
Prompts y salidas contienen datos reales. El borrador de Annex 22 exige uso previsto, revisión humana de cada salida y control de cambios; no se admite fallback silencioso.

## Considered options
* OpenRouter Business por `eu.openrouter.ai` con guardrails.
* Contrato directo con Bedrock, Azure OpenAI o Mistral.

## Decision outcome
Elegida por el propietario: "OpenRouter Business UE", porque da acceso a modelos de varios proveedores en la UE con un solo contrato y guardrails de organización.

- Endpoint `https://eu.openrouter.ai/api/v1`, plan Business (8 % sobre créditos).
- Guardrail en la clave del despliegue: `allowed_data_regions=europe`, ZDR obligatorio sin "safety retention", allowlist de proveedores (Amazon Bedrock, Azure, Mistral; revisable tras el incidente de noviembre de 2026), allowlist de modelos y presupuesto mensual.
- Cada petición: `provider.only` con el proveedor fijado, `allow_fallbacks=false`, `data_collection=deny`, `zdr=true`, `require_parameters=true`.
- Un modelo de generación y uno de embeddings por despliegue, elegidos por benchmark (candidatos: Claude Sonnet 5.5 vía Bedrock, GPT-6.x vía Azure, Mistral Large 4; embeddings multilingües ES/EN).
- Cambiar modelo, prompt o recuperación exige pasar el harness de evals y queda registrado como cambio controlado.
- Cada llamada guarda proveedor y modelo devueltos, versión de prompt, hash de entrada, parámetros, tokens y coste; nunca el contenido en logs.
- Seudonimización opcional: términos marcados por la organización o el caso se sustituyen por marcadores antes del envío y se restauran en la salida.
- El contenido generado por IA se marca en la interfaz y como metadato en el PDF y el JSON (AI Act, Art. 50).

### Consequences
* Good: residencia UE de prompts y salidas, sin fallback, trazabilidad por hallazgo.
* Bad: cuenta, facturación y registros operativos de OpenRouter pueden procesarse en EE. UU.; dependencia de la elegibilidad ZDR que fija OpenRouter.

## More information
Verificado 2026-12-17: openrouter.ai/business/eu, openrouter.ai/docs/guides/features/guardrails, …/in-region-routing, …/routing/provider-selection, eu.openrouter.ai/api/v1/models y /embeddings/models. Incidente ZDR de noviembre de 2026 confirmado solo por fuentes secundarias. `[NEED: legal review]` del DPA de OpenRouter.

## Precisiones de 0014 (2026-12-17)
- Perfiles como código (`cores/ai/profiles.ts`), espejados con su hash en `ai.profiles`. Cada perfil fija modelo, proveedor, parámetros, precios máximos y la lista de ids de modelo aceptados en la respuesta, porque la respuesta de embeddings puede devolver el modelo sin calificar.
- Una respuesta de un proveedor o un modelo no aceptado queda `rejected_route`: se registra su coste y no se usa el resultado.
- Embeddings de 1024 dimensiones. Candidatos con ZDR en `eu.openrouter.ai` sin *safety retention*: `cohere/embed-v4`, `cohere/embed-multilingual-v3.0`, `amazon/titan-embed-text-v2` (Bedrock eu-west-1), `openai/text-embedding-3-large` y `-small` (Azure UE) y `mistralai/mistral-embed-2312`. Gemini queda fuera.
- Presupuesto por organización en micro-USD enteros: se reserva el peor caso antes de enviar y se liquida con el coste real. En embeddings, un error después del envío se reintenta y queda registrado; en generación da `outcome_unknown`.
