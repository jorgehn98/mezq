# Decisiones del core `cases`

Log del core `cases` (nivel 6, decisión 0012). Desarrolla la decisión [0015](0015-e3-cases-rules.md) y el diseño de la etapa E3. El código cita estas entradas por su número. T17 implementa los contratos (CAS-D2, CAS-D5) y las reglas (CAS-D6, CAS-D7); T18, el esquema, los comandos, las lecturas y los canales (CAS-D3, CAS-D4, CAS-D8, CAS-D9); T19, las rutas y las pantallas.

## CAS-D1. Qué es suyo y quién lo lee

- `cases` es dueño de los expedientes (`cases.cases`), sus revisiones (`cases.revisions`), los documentos vinculados a cada revisión (`cases.revision_documents`) y la ejecución de reglas de cada envío (`cases.rule_runs`). Todo con RLS por organización, con grants y políticas declarados en `owners.json`.
- **Quién**, como DOC-D7 (`CASE_READERS`, `CASE_WRITERS` en `@mezq/contracts/cases`): leen revisión, aprobación y auditoría; escriben revisión y aprobación, y de ellos solo el creador del expediente y el revisor asignado. La administración no accede: gestiona personas, no contenido GMP.
- Los ids de documentos, versiones y usuarios son de otros cores y se guardan sin clave foránea (0012).

## CAS-D2. Contenido v1

- Cada revisión guarda su contenido validado con `caseContentV1` (`content_schema_version` = 1): cabecera (referencia externa, título, idioma `es` o `en`), suceso (fechas de ocurrencia, detección y registro, método de detección, área o proceso, descripción, acciones inmediatas con su fecha, o por qué no procede ninguna), producto (nombre o código, lotes con su estado, si el producto está afectado y la valoración de una acción de mercado con su decisión), clasificación propuesta con justificación, impacto (calidad, paciente, autorización de comercialización, validación y otros lotes: sí, no o desconocido con un texto), investigación (método, categoría de causa raíz, enunciado, por qué se descartan causas sistémicas y fecha de cierre) y CAPA (acciones con tipo, descripción, función responsable, fecha límite, estado y fecha de realización; control de efectividad con criterio, método y fecha, o la justificación de no hacerlo; o por qué no procede ninguna CAPA).
- **Un borrador puede dejar cualquier campo en blanco**, salvo el idioma, también dentro de las filas de una lista (una acción inmediata, un lote, una acción CAPA a medio rellenar). Deciden qué falta para enviar las reglas `required_fields` y `capa_action_complete`, que exigen cada fila completa, no el esquema. Un texto vacío o de solo espacios se lee como `null`, así que «falta» tiene una sola forma. El esquema rechaza campos desconocidos y caracteres de control (los textos largos admiten saltos de línea y tabuladores).
- **Fechas como días de calendario** (`YYYY-MM-DD`): una desviación se registra por días, y un día no depende de zonas horarias. No hay números: el contenido siempre tiene una forma JSON canónica sin decimales para su hash (CAS-D4).
- **`caseContentV1` está congelado**: las revisiones guardadas se leen con él, así que cualquier cambio de campos, enums o límites es un `caseContentV2` nuevo a su lado, con `CASE_CONTENT_SCHEMA_VERSION` 2, y las revisiones v1 siguen leyéndose con v1. Un test fija el SHA-256 de su JSON Schema.
- **El responsable de una acción CAPA es una función** («Jefe de producción»), nunca el nombre de una persona. Los lotes, productos y textos son el original del cliente: la seudonimización la aplica E4 al llamar al modelo.

## CAS-D3. Estados, concurrencia y envío

- Estados: `draft`, `ready_for_evaluation` y `withdrawn`; E4 y E5 los amplían a través de canales de `cases`.
- Guardar y enviar exigen `expectedHeadRevisionId` bajo un `for update` del expediente; si no coincide, 409 `stale`.
- Enviar fija `submitted_revision_id` y guarda la ejecución de reglas; un resultado bloqueante fallido deja el expediente en `draft` (SC-10).
- Editar tras un envío, o tras devolverse el expediente, exige motivo, crea una revisión nueva y vuelve a `draft`. Mientras hay una evaluación en curso no se edita (`beginEvaluation`, para E4).
- **Reabrir** devuelve a `draft` un expediente enviado, con motivo y sin revisión nueva. **Retirar** (desde `draft` o `ready_for_evaluation`, con motivo) es definitivo: ningún comando actúa después sobre el expediente, que se conserva y sale de las listas de trabajo. Ni se reabre, ni se retira, ni se reenvía un expediente en evaluación.
- `ready_for_evaluation` equivale a tener `submitted_revision_id` y `submitted_at`, y la revisión enviada es siempre la cabeza (CHECK): guardar, reabrir o retirar los vacían. La historia de envíos queda en `rule_runs` y en la auditoría.

## CAS-D4. Revisiones inmutables

- Cada guardado inserta una revisión numerada (`unique (case_id, number)`), con su contenido, `parent_revision_id`, `change_reason` y autor. Solo admite INSERT, con un trigger de inmutabilidad también para el dueño de la tabla. No hay guardado automático.
- `content_sha256` es el SHA-256 de la forma RFC 8785 (`kernel/hash.ts`) del contenido y de sus vínculos a documentos, así que el hash de una revisión cubre también qué versiones usa.

## CAS-D5. Documentos por rol

- Roles (`CASE_DOCUMENT_ROLES`): `deviation_report`, `investigation_report`, `capa_plan`, `evidence` y `sop`. Una revisión tiene como mucho uno de los tres primeros y cualquier número de `evidence` y `sop`; para enviar hace falta exactamente un `deviation_report` (regla `deviation_report`). La misma versión no se vincula dos veces, ni con roles distintos (`caseDocumentLinks`).
- Solo `evidence` lleva un tipo (`EVIDENCE_KINDS`: registro de lote, resultado de laboratorio, datos de monitorización, registro de equipo, registro de formación u otro), que ayuda a E4 a saber qué evidencia hay. Es una lista cerrada propuesta en T17 y pendiente de confirmar con el piloto.
- Cada vínculo apunta a una versión concreta, con su SHA-256: un documento que cambia después no cambia la revisión.
- **SOP** (decisión del propietario, 0015): el tipo `sop` u `other` es de `documents`. El expediente puede vincular SOP concretas; E4 busca además en todas las SOP vigentes de la organización. Las reglas solo miran las SOP vinculadas.

## CAS-D6. Reglas deterministas

- Viven en `cores/cases/rules/rules.ts`; qué bloquea, la severidad y el tipo de cada regla viven una vez en `RULE_META` de `@mezq/contracts/cases`, y el contrato rechaza un resultado que no coincida: funciones puras del contenido, de las versiones vinculadas (rol, estado y la última versión con texto de su documento, que da `documents`) y del instante del envío. No leen la base ni el reloj del sistema.
- **Versión y hash.** `RULESET_VERSION` (`1.0.0`) y el SHA-256 de la forma RFC 8785 de la versión, la del esquema del contenido, los parámetros y, por regla, su id, si bloquea, su severidad y su tipo. Cambiar lo que decide cualquier regla exige cambiar la versión: el hash solo cubre esos metadatos, no el código. Lo vigila una guardia en `fixtures.test.ts`: `RESULTS_BY_VERSION` fija, por versión, el SHA-256 de los resultados de todos los expedientes sintéticos, y el test falla si los resultados de la versión vigente no coinciden. Cambiar un resultado obliga a subir `RULESET_VERSION` y añadir su entrada; las entradas anteriores no se editan, porque una ejecución guardada nombra su versión y esa versión tiene que seguir significando lo mismo.
- **Ejecución** (`runRules`): cada regla da un resultado `passed` o `not_applicable`, o uno `failed` por cada cosa que encuentra, en el orden de `RULE_IDS`; las versiones vinculadas se toman por id, así que el orden en que llegan no cambia nada. Devuelve la versión y el hash del ruleset, el SHA-256 de su entrada (contenido, vínculos e instante del envío), los resultados y `passed` (ningún bloqueante fallido): exactamente la fila de `cases.rule_runs`. Solo se guarda la ejecución del envío.
- **Bloqueantes** (severidad `high`):
  - `required_fields` (`gap`): título, descripción, las tres fechas, la clasificación propuesta y al menos una acción inmediata, o la justificación de que no procede ninguna (`event.immediateActionsNotApplicable`); además, cada acción inmediata con su descripción y su fecha, y cada lote con su número y su estado. Un resultado por campo.
  - `deviation_report` (`missing_evidence`): no hay registro de desviación.
  - `documents_ready` (`missing_evidence`): una versión vinculada no está `indexed` ni `extracted_with_gaps` (E4 no podría leerla).
  - `date_order` (`contradiction`): ocurrencia, detección, registro y envío no van en ese orden. Cada fecha conocida se compara con la anterior conocida, así que una fecha que falta no esconde un desorden a su alrededor. Además, la fecha de cada acción inmediata, la del cierre de la investigación y la de realización de cada acción CAPA no pueden ser anteriores a la detección ni posteriores al envío: responden a un suceso ya detectado (una acción tomada tras la ocurrencia pero antes de detectarla no es inmediata respecto a esta desviación). Si la detección falta, se comparan con la ocurrencia.
  - `capa_action_complete` (`gap`): una acción CAPA sin tipo, descripción, función responsable, estado o fecha: la de realización (`completedOn`) si está `completed`, la límite si no. Un resultado por campo.
- **No bloqueantes**:
  - `capa_effectiveness` (`gap`, `medium`): hay acciones correctivas o preventivas sin control de efectividad completo (criterio, método y fecha) ni justificación. Las correcciones solas no lo necesitan.
  - `capa_present` (`gap`, `high`): clasificación mayor o crítica sin acciones correctivas o preventivas (las correcciones solas no previenen la recurrencia) ni `capa_plan` vinculado, salvo que el expediente justifique que no procede (`capa.notApplicable`).
  - `human_root_cause` (`gap`, `medium`): causa raíz humana sin método (o con «ninguno»), sin enunciado o sin justificar por qué se descartan causas sistémicas (`investigation.systemicCausesExcluded`; EU GMP cap. 1, 1.4(xiv): el error humano solo es causa raíz cuando se han descartado procedimiento, formación, carga de trabajo o diseño). Un resultado por campo.
  - `classification_justified` (`gap`, `medium`): una clasificación propuesta sin justificación.
  - `minor_with_impact` (`contradiction`, `high`): clasificación menor con impacto «sí» en calidad, paciente o autorización de comercialización, o con un lote distribuido de un producto afectado «sí».
  - `market_action` (`gap`, `high`): producto afectado «sí», «desconocido» o aún sin valorar (en blanco) con lotes liberados o distribuidos: hay que valorar una acción de mercado (EU GMP cap. 8). Un resultado por lote, con su estado. Pasa si el expediente recoge la valoración y su decisión (`product.marketActionAssessment`).
  - `investigation_present` (`missing_evidence`, `high`): clasificación mayor o crítica sin enunciado de causa raíz ni informe de investigación vinculado.
  - `investigation_duration` (`gap`, `low`): más de 30 días (parámetro `investigationMaxDays`) desde la detección hasta el cierre de la investigación o, si sigue abierta, hasta el envío. No aplica sin detección ni con fechas incoherentes (cierre antes de la detección, detección o cierre después del envío), que ya bloquea `date_order`.
  - `latest_versions` (`gap`, `medium`): una versión vinculada, SOP o no, tiene otra más reciente con texto en su documento.
- **Salida** (`ruleResult`): `{ruleId, outcome, blocking, severity, findingType, target, messageKey, params}`. `target` es la ruta de un campo (`event.detectedOn`, `capa.actions[1].dueOn`), una versión (`document:<id>`) o `null` para todo el expediente. `messageKey` es `cases.rules.<regla>.<resultado>` y el texto sale de los catálogos de i18n. Los `params` solo llevan identificadores, fechas, rutas de campos, códigos y enteros: el contrato rechaza cualquier valor con espacios, y un test comprueba con todos los expedientes sintéticos que ningún texto del caso llega a los resultados.
- **E4** copia los resultados fallidos como hallazgos con `origin: 'rule'` y se los pasa al modelo como huecos ya conocidos.
- **Pruebas**: tests por tabla de cada regla (`rules.test.ts`), seis expedientes sintéticos en español e inglés y dos adaptados del dataset dorado del legacy (`mezq-golden-v2.6`): `critical-gap` queda bloqueado y `valid-package`, completado con lo que dice su resumen y con su registro de desviación, pasa sin hallazgos (`fixtures.ts`).

- **Envío** (T18):
  - Las reglas se ejecutan con el instante de la transacción según el reloj de la base, truncado a milisegundos (`date_trunc`), que es lo que guarda `timestamptz(3)` y lo que tiene `Date`: volver a ejecutarlas con la fila guardada da el mismo `input_sha256` y los mismos resultados (test).
  - La ejecución conserva lo que las reglas vieron de cada versión vinculada (rol, documento, versión, estado y `latestVersionId`, que da `documents.versionsForCase`), no solo su hash: esos datos cambian después en `documents` y sin ellos no se podría explicar ni repetir el resultado.
  - Se guarda la ejecución de cada envío, también la de uno bloqueado, que así cita su evento `submission_blocked`. La comprobación del panel de preparación (`readiness`) ejecuta las mismas reglas sin guardar nada.

- **Para T19** (interfaz):
  - El editor hace que el usuario fije el `status` de cada acción CAPA: el contenido no le da valor por defecto, y una acción sin estado bloquea el envío (`capa_action_complete`).
  - Los textos de `market_action` en los catálogos de i18n dicen «valorar una acción de mercado» («assess a market action»), nunca «retirada» ni «recall»: la regla pide la valoración y su decisión, no presupone la retirada.

## CAS-D7. Fechas y reloj de las reglas

- «Ahora» es `submitted_at`, nunca la hora del sistema.
- **Dos días del envío, cada uno para lo suyo** (parámetros del ruleset, cubiertos por su hash):
  - `date_order`, que bloquea, compara con el último día de calendario de la Tierra en ese instante (UTC+14, `dateOrderUtcOffsetHours`). Una fecha que el usuario escribió como «hoy», esté donde esté, nunca queda después, así que no bloquea una fecha verdadera. El precio es tolerar hasta un día de más en una fecha futura equivocada. `investigation_duration` usa ese mismo día solo para decidir si sus fechas son coherentes.
  - `investigation_duration`, un aviso, cuenta una investigación abierta hasta el día del envío en Bruselas (`Europe/Brussels`, CET/CEST, `investigationDayTimeZone`), como los días del corpus (CRP-D5): enviar a las 23:59:59 de Bruselas del día 30 no avisa y un segundo después sí. Con UTC+14 contaría un día de más durante buena parte del día.
- Las duraciones son diferencias de días de calendario: del 14 de agosto al 13 de septiembre van 30 días.

## CAS-D8. Asignación, «Mi trabajo» y auditoría

- **Quién escribe.** El core lo comprueba en la transacción con `organizations.activeMemberRoles`: crear, guardar, enviar, reabrir y retirar son de miembros activos con un rol de `CASE_WRITERS`, y salvo crear, solo del creador del expediente o de su revisor asignado (`forbidden`). La administración y el auditor no escriben nada. Las lecturas las autorizan las rutas con `CASE_READERS` (T19), como DOC-D7.
- El revisor por defecto es quien crea el expediente; lo reasigna un aprobador (cualquier miembro activo con `qa_approver`) o el propio revisor, con motivo. El nuevo revisor tiene que ser miembro activo con un rol de `CASE_WRITERS` y el aprobador, con `qa_approver`; solo se validan los que cambian. El aprobador se puede indicar en E3 y es obligatorio en E5; un `CHECK` impide que revisor y aprobador sean la misma persona. Los miembros se validan con `organizations.activeMemberRoles`.
- «Mi trabajo» muestra los expedientes en `draft` y `ready_for_evaluation` del revisor; si el asignado está desactivado, aparece «sin asignar».
- Eventos (objeto `case`): `created`, `revision.saved` (hashes, claves de los campos cambiados y cambios de vínculos, sin contenido), `submitted`, `submission_blocked`, `reopened`, `assignment.changed` y `withdrawn`. El motivo es obligatorio al reabrir, reasignar, retirar y en cualquier guardado posterior a un envío.

## CAS-D9. Persistencia, lecturas y canales (T18)

- **Tablas** (`cases`, todas con `organization_id` y la política de organización): `cases` (estado, cabeza, envío, marca de evaluación y asignación), `revisions`, `revision_documents` y `rule_runs`. `mezq_app` solo inserta y lee las tres últimas, y del expediente solo actualiza título, estado, cabeza, envío, marca de evaluación, asignación y `updated_at` (grants por columna en `owners.json`). Nada se borra (E7).
- **Revisiones inalterables.** Un trigger rechaza `update`, `delete` y `truncate` de revisiones, vínculos y ejecuciones, también al dueño de las tablas. Un vínculo solo entra en la transacción que creó su revisión (`created_txid`, como las versiones del corpus, CRP-D4), así que el hash de la revisión cubre todos los vínculos que tendrá. Las lecturas recalculan el hash con el contenido y los vínculos guardados y rechazan una revisión que no coincide (`CaseIntegrityError`).
- **Guardar** inserta la revisión `n + 1` con su padre bajo el `for update` del expediente. Unos contenido y vínculos iguales a los de la cabeza no guardan nada (`unchanged`). Cada vínculo tiene que ser una versión de la organización cuyos bytes ya llegaron (con hash); otra da `document_not_found` o `document_not_ready`.
- **Referencia.** `DEV-0001`, `DEV-0002`…: un número por organización, dado bajo un bloqueo consultivo de la organización, del que la base deriva la referencia. La referencia del cliente vive en el contenido (`header.externalReference`). El título del expediente es el de su cabeza, para las listas; ni el título ni el contenido van a la auditoría.
- **Lecturas** para T19, todas en `withTenant` y con el expediente de otra organización como inexistente: `listCases` (más nuevos primero, con total y cursor sobre `created_at` e `id`; por estado, o `mine`: «Mi trabajo», los expedientes del revisor en `draft` y `ready_for_evaluation`), `caseDetail` (cabeza con sus vínculos y cómo están ahora en `documents`, y la última ejecución guardada de la cabeza), `readRevision` (una revisión entera, para comparar), `listRevisions` (más nuevas primero, con las rutas de los campos cambiados y los vínculos añadidos y quitados respecto a su padre, sin contenido) y `readiness`. Un revisor o aprobador que ya no es miembro activo con su rol, o cuya cuenta está desactivada, se muestra como `null` («sin asignar»). La pista de auditoría del expediente es la de `audit` filtrada por objeto `case` y su id.
- **Canales para E4 y E5**, dentro de la transacción de quien llama:
  - `revisionSnapshot(trx, orgId, revisionId)`: contenido, `content_sha256` verificado, vínculos con el hash de cada versión, y la última ejecución aprobada de esa revisión, con la versión y el hash del ruleset.
  - `beginEvaluation(trx, orgId, caseId, revisionId)`: bloquea el expediente, exige `ready_for_evaluation` con esa revisión enviada (`stale` si no) y sin otra evaluación, marca `evaluation_started_at` y devuelve la instantánea. Mientras está marcada no se guarda, reabre, reenvía ni retira. El canal que la termina, y los estados que añada, los define E4.
