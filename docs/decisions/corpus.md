# Decisiones del core `corpus`

Log del core `corpus` (nivel 5, decisión 0012). Desarrolla la decisión [0014](0014-e2-documents-knowledge-ai.md) y el diseño de la etapa E2 (T14). El código cita estas entradas por su número.

## CRP-D1. Qué es suyo y quién lo lee

- `corpus` es dueño del corpus regulatorio de la plataforma: fuentes, versiones con su PDF, releases con sus elementos y las ejecuciones de la regresión. El texto, los fragmentos y los vectores los guarda `knowledge` en sus tablas del corpus (KNW-D1), con `(corpus_version, id de la versión)` como fuente.
- **Lectura**: cualquier ámbito lee el esquema `corpus` (política SELECT `using (true)` en cada tabla), porque es texto regulatorio público y sus metadatos. Canales para todos los tenants: `activeRelease` y `searchActiveRelease`, en la transacción del llamante (E4 los usará dentro de `withTenant`). La búsqueda se limita a las versiones de la release activa y cada resultado lleva su fuente, edición, estado congelado, licencia y atribución.
- **Escritura**: solo el ámbito de plataforma (sin organización y, o bien sin usuario —los jobs—, o bien con el marcador de `withPlatform` —un comando del operador—). Nada se borra: una fuente o versión que ninguna release usa se queda; una release es historia.
- **Consola del operador** (`/api/ops/corpus`, ORG-D8): solo una sesión activa de un operador de plataforma. A diferencia de las organizaciones, las lecturas de la consola también van con `mezq_app` dentro de `withPlatform`: el corpus no es dato de cliente y `mezq_operator` no necesita grants nuevos.
- **Auditoría**: todo en el stream `platform`. Los comandos del operador con rol `operator`; los resultados del pipeline y las comprobaciones de fechas con rol `system`. Corregir fechas y activar una release exigen motivo.

## CRP-D2. Fuentes y licencias

- Una fuente tiene un código único (`eudralex-v4-ch1`), título, editor, licencia, atribución y perfil de anclas (`eurlex-articles`, `eudralex-numbered` o `ich-decimal`, KNW-D2). Es inmutable.
- **Licencias admitidas** (lista cerrada, con `CHECK` en la base): `eu-decision-2011-833` (EUR-Lex), `cc-by-4.0` (Comisión: EudraLex), `ema-reuse` (EMA) e `ich-reuse` (ICH). Cada editor tiene la suya y un `CHECK` exige el par. Todas permiten el uso comercial con atribución; la atribución se guarda con la fuente y viaja en cada resultado de búsqueda.
- **PIC/S queda fuera** (PI 041, PI 054 prohíben la reproducción comercial): no hay editor ni licencia para él, y la URL de una versión solo puede apuntar a los dominios oficiales de la lista (`eur-lex.europa.eu`, `health.ec.europa.eu`, `ec.europa.eu`, `commission.europa.eu`, `www.ema.europa.eu`, `database.ich.org`, `www.ich.org`). Un test lo comprueba contra la base.

## CRP-D3. Versiones y su PDF

- Una versión es una edición en un idioma (`en`, o `es` solo cuando la UE la publica), con la URL oficial de la que el operador la descargó, y sus fechas: un borrador (`draft`) nunca aplica; una versión final aplica desde `effective_from` hasta `effective_to` si se conoce. Fuente, edición, idioma y URL no cambian; el PDF, su hash y su texto se escriben una vez (trigger, también para el dueño de la tabla). Las fechas se pueden corregir (CRP-D5).
- **Solo PDF en V1.** El operador sube el PDF desde la consola: un `PUT` `application/octet-stream` (excepción CSRF de esa ruta, decisión 0014) de hasta 50 MiB que el servidor cuenta, resume (SHA-256) y comprueba por sus primeros bytes. **El servidor nunca descarga nada**: la descarga desde la fuente oficial la hace el operador, y ningún job sale a internet.
- **El mismo pipeline que la biblioteca**: bucket `corpus-quarantine` → job `corpus.scan` (vuelve a calcular el hash, clamd, la comprobación estructural del kernel de DOC-D8, promoción de esos mismos bytes al bucket `corpus`) → `corpus.extract` (`knowledge.extractText` en el proceso hijo de KNW-D3, con el perfil de anclas de la fuente; texto y fragmentos en las tablas del corpus en la misma transacción que el estado) → `corpus.index` (vectores con `ai.embed` sobre el presupuesto de la plataforma, `consumer: corpus.index`). Estados: `awaiting_file`, `scanning`, `rejected`, `extracting`, `requires_ocr`, `indexing`, `indexed` y `failed` (con etapa y código); «Reintentar» auditado para los fallos que un reintento puede arreglar, como DOC-D3.
- Un segundo `PUT` sobre la misma versión responde `conflict`: el primero la saca de `awaiting_file` en la transacción que guarda el PDF en cuarentena y encola el análisis.
- El presupuesto de la plataforma (AI-D4) lo fija el operador en la misma consola, con motivo, en el stream `platform` (`ai.budget.changed`).
- **Sin clave de OpenRouter** (o sin presupuesto de plataforma) la indexación falla de forma visible (`indexing_unavailable`, `ai_budget_exhausted`) y ninguna release con esas versiones se puede activar (CRP-D6). No hay modo «solo texto»: una release activa tiene todos sus fragmentos con vector.

## CRP-D4. Releases

- Una release es un conjunto de versiones con el estado regulatorio de cada una en una fecha (`as_of`): `current`, `draft`, `adopted_future` o `superseded`, calculado por sus fechas (borrador siempre `draft`; antes del inicio `adopted_future`; desde el fin `superseded`; entre ambos `current`). El estado se **congela** en sus elementos, que nunca se actualizan ni se borran.
- **Manifiesto**: por elemento, la fuente (código, título, editor, licencia, atribución, perfil), la versión (id, edición, idioma, URL, fechas, SHA-256 del PDF, SHA-256 del texto canónico, número de fragmentos) y el estado congelado; además `as_of`, el perfil de embeddings y la versión del pipeline. Se ordena por código de fuente e id de versión y se guarda con el SHA-256 de su serialización RFC 8785 (JCS, `kernel/hash.ts`). Con el hash del texto y la versión del pipeline, los ids de los fragmentos son deterministas (KNW-D4): una evaluación que guarde el id de la release y su hash sabe exactamente qué textos y en qué estados usó.
- Solo entran versiones con texto (`indexing`, `indexed` o fallidas al indexar); como mucho una versión por fuente y estado (nunca dos textos `current` de la misma fuente).
- Ciclo: `draft` → `active` → `retired`. Como mucho una activa (índice único). Un trigger impide cualquier otro cambio de la fila, también al dueño de la tabla, y `mezq_app` solo puede actualizar las columnas de estado.

## CRP-D5. Cambios de fecha

- Ni el paso del tiempo ni una corrección de fechas cambian una release: su estado está congelado.
- Al activar una release se encola `corpus.date_check` para el primer día en que alguno de sus estados cambiaría. Ese job, y cada corrección de fechas del operador, comparan los estados congelados de la release activa con los que dan hoy las fechas vigentes. Si alguno difiere, se registra `corpus.release.outdated` en el stream `platform` y se crea **una** release en borrador con las mismas versiones en los estados de hoy (`origin: date_change`, sin autor: la crea el sistema), que el operador revisa, pasa por la regresión y activa. Una segunda comprobación el mismo día no repite ni la release ni el aviso. Si los estados de hoy dejan dos versiones de una fuente en el mismo estado, el aviso lo dice (`conflict: duplicate_state`) y no se crea release.
- La consola muestra en cada release el estado congelado junto al de hoy.

## CRP-D6. Regresión de recuperación y activación

- La regresión es código revisado (`cores/corpus/regression.ts`): preguntas con la fuente y el ancla donde debe estar la respuesta (`Article 51`, `4.3`, `1.4`). Se ejecuta sobre una release: las preguntas de sus fuentes se incrustan en una llamada (`purpose: query`, presupuesto de plataforma) y se buscan en sus versiones con la búsqueda híbrida; cada una debe encontrar su ancla —en la ruta de títulos del fragmento o al principio de uno de sus bloques— entre los 5 primeros resultados. Además, **cada fuente de la release necesita al menos una pregunta**: una fuente cuyo texto salió mal (sin títulos, páginas desordenadas) falla aquí y no en una evaluación. Cada ejecución se guarda con el hash del conjunto de preguntas y el resultado de cada una.
- **Activar** exige motivo y que no haya bloqueos: la última ejecución es del conjunto vigente y pasó; ningún fragmento de sus versiones carece de vector bajo su perfil; y sus estados congelados siguen valiendo hoy. Retira la activa en la misma transacción, encola la comprobación de fechas y registra `corpus.release.activated` con los ids y hashes anterior y nuevo.

## CRP-D7. Fuentes de V1

- El manifiesto de las fuentes de V1 vive en `cores/corpus/v1-sources.ts` (código, título, editor, licencia, atribución, perfil, edición, idioma, página oficial y estado esperado), sacado de la investigación de E2 (2026-12-17). Un test comprueba que la consola aceptaría cada entrada y que ninguna es de PIC/S.
- Hay preguntas de regresión para cuatro de ellas (2001/83/CE art. 51, EudraLex cap. 1 §1.4, ICH Q9(R1) §4.3, ICH Q10 §3.2.2), escritas por la estructura de cada texto y pendientes de confirmar contra el texto cargado. Las demás necesitan las suyas antes de entrar en una release activa. El procedimiento está en [docs/guides/corpus.md](../guides/corpus.md).
- **Pendiente:** durante el desarrollo no se descargó ninguna fuente real; la regresión con las fuentes de V1 queda para su carga. Los perfiles de anclas se ajustan entonces con los PDF reales (KNW-D2).