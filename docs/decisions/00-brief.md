---
status: accepted
date: 2026-12-17
decision-makers: [Jorge Hernández (producto y técnica)]
---
# 00. Brief de Mezq V1

> Este documento describe el objetivo de V1, no lo que existe. A 2026-12-26 Mezq es un prototipo sin desplegar, sin usuarios y sin validar. En las demás decisiones, «el piloto» es ese primer uso previsto, que no ha empezado.

## Propósito

Mezq ayuda a los equipos de QA farmacéutico de la UE a revisar desviaciones, investigaciones y CAPA ya redactadas: detecta omisiones, contradicciones y evidencias ausentes con reglas deterministas, recuperación sobre normativa UE y SOP del cliente, y una evaluación asistida por IA con citas verificables. La decisión y la firma son siempre humanas.

- Tipo: SaaS B2B multi-organización con cuentas (todas las fases aplican).
- Vida útil: producto de largo recorrido; V1 es la primera versión utilizable con datos reales.
- Uso comercial: sí. V1 se factura a mano; no hay cobro integrado.

## Usuarios, escala y dispositivos

- Usuarios de una organización: QA officers (revisores), QA managers (aprobadores), auditores de solo lectura y un administrador de organización. Además, un operador de plataforma (Mezq) que da de alta organizaciones y gestiona el corpus regulatorio.
- Primer uso real previsto: una primera organización farmacéutica de la UE, con datos reales.
- Escala a 12–18 meses: 1–10 organizaciones, menos de 200 usuarios, del orden de cientos de expedientes al mes. `[NEED: confirmar con el propietario]`
- Dispositivos: escritorio corporativo (Windows, Edge/Chrome), red corporativa con proxy y posibles bloqueos de dominios desconocidos. Móvil no prioritario, pero responsive.

## Datos y sensibilidad

- Expedientes GMP confidenciales: registros de desviación, investigaciones, evidencias, CAPA propuestas, SOP y especificaciones. Secreto comercial y posibles datos personales (nombres de operarios, firmas) y, excepcionalmente, datos de salud (reclamaciones o reacciones adversas).
- Corpus regulatorio público UE (Directiva 2001/83/CE, EudraLex Vol. 4, ICH Q9(R1)/Q10…), versionado por fuente y fecha efectiva.
- Resultados: hallazgos de IA, decisiones de revisión, firmas electrónicas, auditoría e informes PDF exportados.
- Escriben los usuarios de la organización y los workers del sistema; leen solo los miembros de esa organización. El operador de plataforma no lee expedientes de clientes salvo soporte temporal, explícito y auditado.
- Retención: la decide cada cliente según su sistema de calidad; V1 necesita controles de retención y borrado por organización. `[NEED: política por defecto con la primera organización]`

## Funciones que condicionan la arquitectura

- Aislamiento estricto entre organizaciones y roles con segregación revisor/aprobador.
- Subida y procesamiento de documentos (PDF y DOCX con capa de texto): antimalware, extracción, troceado y embeddings.
- Búsqueda híbrida (texto completo + vectorial) con citas a documento, versión, sección y página.
- Evaluación LLM larga (minutos), asíncrona e idempotente, con trazabilidad de modelo, prompt, entradas y coste.
- Auditoría inmutable y firma electrónica con reautenticación.
- Exportación de informe PDF controlado.
- Interfaz en español e inglés.

## Restricciones

- Datos reales desde V1: todo procesamiento de documentos, prompts y salidas en la UE. IA vía OpenRouter Business, endpoint UE (`eu.openrouter.ai`) con guardrails (ZDR, proveedores permitidos), sin fallback de modelo, proveedor ni región.
- Plataforma elegida por el propietario el 2026-12-17: Supabase UE (Postgres, Auth, Storage) y un único servicio Node en Railway UE. Ningún dato regulado pasa por Vercel.
- Sin Stripe en V1.
- Presupuesto mensual: `[NEED: máximo mensual aceptable]`. Orientación: planes Pro de Supabase y Railway, PITR y consumo de IA.
- Tolerancia al lock-in: media. La lógica de dominio vive en TypeScript y SQL portables; Supabase se usa como Postgres, Auth y Storage gestionados, no como plataforma de lógica.

## Equipo y mantenimiento

Un desarrollador (el propietario) con agentes de IA. TypeScript en todo el stack. Contenido público (landing y ayuda) editado por el propietario. El mantenimiento debe ser asumible por una persona: un runtime, pocos servicios y despliegues reproducibles.

## Activos existentes

- Legacy: una versión anterior del propietario, en un repositorio aparte y privado. Referencia de dominio y de lo que funcionó (RLS por membresía, colas idempotentes en SQL, evidencia congelada, búsqueda híbrida con RRF, validación de citas, evals). No se reutiliza código por defecto.
- Marca: se conservan el nombre Mezq y su logo; el resto de la identidad visual es nuevo.
- Cuentas que el propietario ya usa: Railway, GitHub, Supabase, Vercel y OpenRouter.

## Desconocidos y responsables

| Desconocido | Responsable |
|---|---|
| Presupuesto mensual máximo | Propietario |
| Dominio definitivo (correo de Auth, landing, cookies) | Propietario |
| DPA firmados con Supabase, Railway, OpenRouter y el proveedor de correo | Propietario |
| Contrato y DPA con la primera organización (Mezq como encargado) | Propietario `[NEED: legal review]` |
| Política de retención por defecto y formato de exportación que espera la primera organización | Propietario con esa organización |
| Uso previsto: solo asesor fuera de GxP o dentro de un proceso validado | Propietario con la primera organización |

## Triage de fases

Todas las fases aplican: es un SaaS con cuentas y datos sensibles. Ninguna se omite. La fase 6 incluye la landing pública, que se revisará también con `landing-launch` y `web-performance`.

## Mapa de datos (fase legal)

- Audiencia y jurisdicción: empresas farmacéuticas UE (B2B). Mezq actúa como encargado del tratamiento (art. 28 RGPD) para los datos del cliente.
- Datos personales: sí, de usuarios (nombre, correo, IP en la auditoría) y de terceros dentro de los documentos (operarios).
- Categorías especiales: posibles y excepcionales (salud) dentro de los documentos.
- Ventas: sí, B2B con factura manual en V1.
- Subencargados previstos: Supabase (UE), Railway (UE), OpenRouter y proveedores de modelo UE, proveedor de correo transaccional UE.
- `[NEED: legal review]` para todo lo anterior.