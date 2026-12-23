---
status: accepted
date: 2026-12-17
decision-makers: [Propietario]
revisit-if: hacen falta cron con prioridades o fan-out en más de tres tipos de trabajo.
---
# 0004. Trabajos en segundo plano con una tabla propia y SKIP LOCKED

## Context and problem statement
Antimalware, extracción, indexación, evaluación LLM (minutos) y exportación PDF son asíncronos. Las llamadas al LLM cuestan dinero y no admiten reintento ciego.

## Considered options
* Tabla `jobs` propia con `FOR UPDATE SKIP LOCKED`.
* pg-boss o graphile-worker.
* Supabase Queues (pgmq).

## Decision outcome
Elegida: "tabla propia", porque el estado de negocio vive en las tablas de cada core, la cola solo entrega trabajo y se encola en la misma transacción que el cambio de dominio.

- Campos: tipo, organización, sujeto, clave de idempotencia única, estado, intentos, `run_after`, lease, token de reclamación (nuevo en cada `claim`; toda escritura del worker lo exige) y código de error seguro.
- Un handler que escribe su estado de dominio después de esperar algo largo (un modelo, la red) comprueba antes, en esa misma transacción, que su claim sigue siendo el vigente (`holdsClaim`: token, job `running` y lease viva); la fila del job queda bloqueada hasta el commit, así que no cambia de dueño en medio. Si ya no lo es, no escribe nada y falla reintentable, un no-op porque el kernel exige el token (EVL-D8).
- **Invariante:** una transacción bajo `holdsClaim` dura bastante menos que la lease. Mientras retiene la fila del job bloquea el latido de su propio handler (que podría perder la lease esperando) y el paso de `claim()` que marca `dead` las últimas leases vencidas de ese tipo, en cualquier worker que lo reclame. Nada lento (una llamada externa) va dentro.
- **Ámbito de un claim** (`ClaimScope`, opcional en `claim`, `reconcileFailures` y el worker): `organizationId` limita el claim, el paso que marca `dead` y la reconciliación de fallos a los jobs de esa organización, y `subjectId` a los de un sujeto (los de una cuenta, como su ban de Auth, no tienen organización). Lo usan los tests, que comparten la cola: un job ajeno nunca se toma, completa ni marca como tratado. Los workers del servidor no lo llevan.
- **Jobs aparcados (solo tests, `kernel/testing/jobs.ts`).** Un job encolado con `run_after` en `PARKED_UNTIL` (9999) nunca está vencido para un claim normal; quien lo encoló lo reclama por id (`claimParkedJob`) con la lease también en `PARKED_UNTIL`, que ningún claim normal recupera. Así el harness de evals (EVL-D10) separa sus jobs de forma persistente, también si se interrumpe. `removeParkedJobs` borra los que dejó una ejecución interrumpida: solo de los tipos que se le pasan, en cola o reclamados con la fecha centinela exacta, y sin tocar desde la fecha dada.
- El worker corre en el mismo servicio Node; el trabajo pesado de CPU va en `worker_threads` o, si lee contenido subido, en un proceso hijo: un heap agotado en un hilo aborta el servidor entero (EVL-D2).
- Llamada LLM: registrar `dispatched` y reservar presupuesto antes de enviar; liquidar con el coste real. Si la lease caduca con la llamada `dispatched`, quien encuentra después la ejecución así (el claim vigente del job, o `onFailure` cuando el job terminó) la pasa a `outcome_unknown`, sin llamar de nuevo ni reintentar; la UI ofrece una reejecución explícita y auditada. **Excepción:** el handler que despachó escribe su resultado válido aunque su lease haya vencido, mientras la ejecución siga `dispatched` con su token de despacho; el token garantiza que se escribe una vez y nada terminal se sobrescribe, y descartar una respuesta ya pagada solo obligaría a pagar otra (EVL-D8).

### Operación de la cola (2026-12-23)
- **Una consulta por vuelta.** El worker pregunta primero, en una sentencia, qué tipos tienen algo pendiente (`dueKinds`: un job vencido, una lease caducada o un fallo por entregar) y solo reclama y concilia esos. Una vuelta sin trabajo son 1 sentencia en lugar de 109. Es solo una pista: `claim` y `reconcileFailures` vuelven a decidir.
- **Carriles.** Cada carril ejecuta un job a la vez: `accounts` (los correos, el ban de Auth, los eventos pendientes de `platform` y las copias de eventos de acceso), `documents` (biblioteca, corpus, informes y la purga) y `evaluations`. Un correo de seguridad ya no espera detrás de una extracción, y dentro de su carril cada vuelta toma un job de cada tipo, así que tampoco detrás de los de otro tipo: con unos 540 jobs vencidos en su carril y 550 en el de documentos durante todo el E2E, ningún correo tardó más de 0,12 s. Los del mismo tipo sí van en orden: con cientos por delante, una copia de eventos de acceso tardó hasta 17 s (medido el 23-12-2026). La extracción sigue siendo una a la vez, por memoria.
- **Reintentos por tipo.** La espera por defecto es 2, 4, 8… 512 s y después 15 min. Lo que depende de un servicio externo aguanta alrededor de una hora caído (13 intentos, 62 min de espera, `HOUR_OF_ATTEMPTS`); agotada, el fallo visible y «Reintentar» siguen igual.

| Tipo | Intentos | Por qué |
|---|---|---|
| `identity.recovery_mail`, `identity.enroll_mail`, `identity.locked_mail`, `organizations.invitation_mail`, `organizations.lock_notice` | 13 (~1 h) | Dependen del proveedor de correo. Agotados, el de invitación lo dice en la lista (su `onFailure`, ORG-D5); de los demás solo queda el log. Un 4xx distinto de 429 (`mail_rejected`) no se reintenta. |
| `identity.pending_events`, `identity.access_event` | 13 (~1 h) | Solo dependen de la base, pero nadie vería su fallo, y un bloqueo largo de la cabeza de `platform` agotaría 5 intentos. Son idempotentes. |
| `identity.sync_ban` | 60 (~12 h) | Sin cambios (IDN-D5). |
| `documents.scan`, `corpus.scan` | 13 (~1 h) | clamd, Storage y el proceso hijo de la comprobación si no arranca o lo mata el sistema (`isolate_start_failed`, `isolate_failed`). Un fichero que lo agota o lo hace abortar (`isolate_crashed`) se rechaza a la primera (DOC-D8). |
| `documents.extract`, `corpus.extract`, `exports.render` | 13 (~1 h) | Storage y el proceso hijo de la extracción, como en el análisis. Lo que el documento o el render no admiten falla a la primera, también un hijo que agota su memoria o su plazo o aborta (`extraction_limits`). |
| `documents.index`, `corpus.index` | 5 (30 s) | Dependen del proveedor de IA, que ya se reintenta dentro de cada llamada (AI-D5), y su fallo se ve y se reintenta a mano. |
| `documents.upload_expiry`, `corpus.upload_cleanup`, `corpus.date_check`, `reviews.approved` | 5 (30 s) | Su `onFailure` ya insiste sin límite: la conciliación lo aplaza y lo repite, o encola otro. |
| `evaluations.run` | 3 | Sin cambios (EVL-D8). Un hijo que agota su memoria o aborta termina la ejecución sin reintentos (EVL-D2). |
| `evaluations.reconcile` | 5 (30 s) | Solo base; lo que deje sin conciliar sale en `pnpm ai:stale-calls`. |
| `kernel.purge_jobs` | 5 (30 s) | Solo base; falle o no, queda encolada la del día siguiente. |

- **Una caída larga del correo** ya no deja varios envíos de la misma recuperación o invitación: solo envía el job de la última petición, y los anteriores terminan sin hacer nada (IDN-D8, ORG-D5; 2026-12-23).
- **Log.** Un error inesperado deja una línea con tipo, id del job, intento y código (`job error …`), y todo job que termina `failed` o `dead`, también por `lease_expired`, otra (`job failed|dead …`). Nunca el mensaje.
- **Retención.** `kernel.purge_jobs` borra cada día los jobs `succeeded` de hace más de 30 días y los `failed` o `dead` de hace más de 180, en lotes de 5000; un fallo sin entregar a su core (`failure_handled_at` vacío) se conserva, tenga la edad que tenga, salvo que su tipo no tenga manejador en los carriles en marcha: un carril apagado (las evaluaciones sin clave de IA) no pierde los suyos. La primera purga se vuelve a pedir, con espera de 1 s a 1 min, hasta que la base la acepta. `mezq_app` gana `delete` sobre `kernel.jobs`. Borrar un job libera su clave de idempotencia, y ninguna se vuelve a pedir después de ese plazo:
  - con ventana de tiempo, instante o UUID propio (`identity.*`, `organizations.invitation_mail`, `kernel.purge_jobs`): la clave no se repite;
  - por fila y número de reintento (`documents.*`, `corpus.scan|extract|index`, `exports.render`, `evaluations.*`) o por reserva (`corpus.upload_cleanup`): se encola en la misma transacción que un cambio de estado que solo ocurre una vez;
  - por firma o evento copiado (`reviews.approved`, `organizations.lock_notice`): la firma y la copia son únicas en sus tablas;
  - por release y día (`corpus.date_check`): el día es siempre futuro cuando se encola;
  - por el job que falló (`corpus.upload_cleanup:<versión>:after:<job id>` y `corpus.date_check:<release>:after:<job id>`): el id es único, y un fallo solo se entrega mientras su fila existe.
- Los ids de job que guardan los cores (`active_job_id`, `job_id`, `enroll_token_job`, `recovery_job`, `mail_job_id`) no son claves foráneas y solo se comparan con el job en curso. El borrado de una organización (E7) tiene que cubrir además los jobs que queden.

### Consequences
* Good: sin dependencia ni esquema ajeno; idempotencia en el dominio.
* Bad: leases y concurrencia propias, que exigen tests contra Postgres real.