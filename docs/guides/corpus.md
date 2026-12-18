# Cargar el corpus regulatorio

> La carga real de las fuentes de V1 y el conjunto completo de preguntas de regresión son una tarea aparte (CRP-D7); esta guía es su punto de partida.

Procedimiento de la operación de plataforma para cargar las fuentes de V1 (y cualquier fuente nueva) en el corpus, construir una release y activarla. Las reglas están en [docs/decisions/corpus.md](../decisions/corpus.md) (CRP-D1 a CRP-D7).

## Antes de empezar

- Una cuenta de operador de plataforma (`pnpm ops:grant-operator`, IDN-D16) con su sesión activa.
- El despliegue con Storage y clamd (los buckets `corpus-quarantine` y `corpus` creados como declara `supabase/config.jsonc`, igual que los de la biblioteca: [deploy.md](deploy.md)).
- `OPENROUTER_API_KEY` en el servidor y un **presupuesto de IA de la plataforma** (AI-D4), que se fija en la propia consola del corpus («Presupuesto de IA de la plataforma», con motivo). Sin clave la indexación falla con `indexing_unavailable`; sin presupuesto, con `ai_budget_exhausted`. En ambos casos «Reintentar» la completa cuando se resuelve. Cargar las fuentes de V1 cuesta céntimos: unos pocos miles de fragmentos.
- El manifiesto de V1: [`apps/server/src/cores/corpus/v1-sources.ts`](../../apps/server/src/cores/corpus/v1-sources.ts). Para cada fuente da el código, el título, el editor (que fija la licencia), la atribución, el perfil de anclas, la edición, el idioma, la página oficial y el estado esperado. **Comprueba cada dato en la página oficial antes de cargarlo**: la investigación es del 2026-12-17.

## Nunca

- No cargues nada de PIC/S (PI 041, PI 054): su licencia prohíbe la reproducción comercial. La base lo rechaza.
- No cargues traducciones que no sean texto oficial de la UE (la ES de los capítulos GMP es de la AEMPS, no de la UE).
- El servidor no descarga nada: la descarga la haces tú desde la página oficial.

## Pasos por fuente

1. **Descarga** el PDF desde la página oficial del manifiesto, en la edición indicada (ICH: la edición EU Step 5 que publica la EMA, porque fija la paginación; EMA Q&A: guarda la fecha del día como edición, es una instantánea). Anota la URL exacta del PDF.
2. En la consola (**Corpus regulatorio**), **Nueva fuente**: código, título, editor, atribución y perfil de anclas del manifiesto. La licencia la fija el editor.
3. **Añadir versión**: edición, idioma, URL exacta del PDF y fechas, leídas en el propio texto o en su página:
   - Un borrador en consulta: marca «Borrador»; nunca aplica.
   - Una versión final: «Aplica desde» es la fecha de aplicación, no la de publicación; «Aplica hasta», la de su derogación si ya se conoce (2001/83/CE: 2028-12-24).
4. **Subir PDF**. La versión pasa por cuarentena, antimalware, comprobación estructural, extracción con el perfil de anclas e indexación. Espera a **Indexado**. Si queda **Requiere OCR**, el PDF no tiene capa de texto: busca otra edición con texto (no hay OCR en V1). Si queda con páginas sin texto, revisa si faltan partes que importan.
5. Repite con las versiones de la misma fuente que hagan falta (por ejemplo, el borrador de 2025 de un capítulo junto a su revisión vigente).
6. El texto de una versión no se sustituye nunca. Para volver a extraer la misma edición (por ejemplo, tras un cambio del pipeline de extracción), añade una versión con «Nueva revisión» y sube de nuevo el PDF.

La consola recibe un PDF a la vez: si otra subida está en curso, espera a que termine. **Una subida que se cae (se cierra el navegador, se corta la red) deja su versión reservada y bloquea las subidas del corpus durante 15 minutos**: la consola muestra «Subida en curso» con la hora a la que caduca la reserva y, pasada esa hora, «Volver a subir» en esa versión.

## Preguntas de regresión

Cada fuente de una release necesita al menos una pregunta en [`regression.ts`](../../apps/server/src/cores/corpus/regression.ts) (CRP-D6). Hay cuatro escritas por la estructura de los textos (2001/83/CE art. 51, EudraLex cap. 1 §1.4, ICH Q9(R1) §4.3, ICH Q10 §3.2.2), pendientes de confirmar contra el texto cargado.

Para cada fuente sin pregunta, y para confirmar las cuatro:

1. Busca en el PDF un pasaje que una persona de QA consultaría y anota su ancla tal como sale en el texto: `Article 46` (EUR-Lex), el número de párrafo `5.21` (EudraLex) o la sección `4.4` (ICH).
2. Escribe la pregunta con tus palabras, no copiando el pasaje (si coincide literalmente, la regresión solo mide el texto completo).
3. Añádela a `V1_REGRESSION` en un cambio revisado como el resto del código. Cada ejecución guarda el hash del conjunto, así que una regresión de un conjunto anterior no permite activar.

Si una pregunta no encuentra su ancla, mira en la consola de la release en qué posición queda o si falta: suele ser un perfil de anclas que no reconoce los títulos de ese PDF (KNW-D2), y se corrige en el perfil, no en la pregunta.

## Release

1. **Crear release**: elige las versiones (solo aparecen las que tienen texto) y el día de los estados (vacío: hoy). Cada versión entra con el estado que le dan sus fechas ese día, y queda congelado. No puede haber dos versiones de una fuente en el mismo estado.
2. Abre la release y **Ejecutar regresión**. Debe quedar «Superada», sin fuentes sin preguntas.
3. Comprueba que no quedan bloqueos (vectores pendientes, estados que ya no valen hoy) y **Activar release** con un motivo. Queda en el registro de auditoría de la plataforma; la release anterior pasa a retirada.

## Cambios de fecha

- Si una fecha cambia (una aplicación se adelanta, se conoce una derogación), corrige la versión con **Corregir fechas** y un motivo. La release activa no cambia: se registra un aviso y se crea una release en borrador con los estados de hoy. Revísala, pasa la regresión y actívala.
- Lo mismo ocurre solo cuando llega una fecha (medianoche de Bruselas) que cambia un estado de la release activa: el job `corpus.date_check` crea la release en borrador ese día. La consola lo avisa arriba y marca la release activa como «Desfasada», con enlace a la release en borrador o, si no se pudo crear (dos versiones de una fuente en el mismo estado, pipelines distintos), qué corregir.

## Detectar actualizaciones

Revisa periódicamente (carry-over de E2): EUR-Lex («Latest consolidated version» y RSS de búsquedas guardadas), la página de EudraLex Vol. 4 («Latest updates» y consultas), el historial de cada página de la EMA e ICH («Guidelines in Process» y su Step). Lo nuevo entra como versión nueva (`draft` o con su fecha de aplicación futura) y se activa solo tras revisión y regresión.

## Pendiente

- Ajustar los perfiles de anclas con los PDF reales y confirmar las preguntas de regresión tras la primera carga.