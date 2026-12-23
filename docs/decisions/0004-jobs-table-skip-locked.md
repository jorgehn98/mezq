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
- El worker corre en el mismo servicio Node; el trabajo pesado de CPU va en `worker_threads`.
- Llamada LLM: registrar `dispatched` y reservar presupuesto antes de enviar; liquidar con el coste real. Si la lease caduca con la llamada `dispatched`, quien encuentra después la ejecución así (el claim vigente del job, o `onFailure` cuando el job terminó) la pasa a `outcome_unknown`, sin llamar de nuevo ni reintentar; la UI ofrece una reejecución explícita y auditada. **Excepción:** el handler que despachó escribe su resultado válido aunque su lease haya vencido, mientras la ejecución siga `dispatched` con su token de despacho; el token garantiza que se escribe una vez y nada terminal se sobrescribe, y descartar una respuesta ya pagada solo obligaría a pagar otra (EVL-D8).

### Operación de la cola (2026-12-23)
- **Una consulta por vuelta.** El worker pregunta primero, en una sentencia, qué tipos tienen algo pendiente (`dueKinds`: un job vencido, una lease caducada o un fallo por entregar) y solo reclama y concilia esos. Una vuelta sin trabajo son 1 sentencia en lugar de 109. Es solo una pista: `claim` y `reconcileFailures` vuelven a decidir.
- **Carriles.** Cada carril ejecuta un job a la vez: `accounts` (los correos, el ban de Auth, los eventos pendientes de `platform` y las copias de eventos de acceso), `documents` (biblioteca, corpus, informes) y `evaluations`. Un correo de seguridad ya no espera detrás de una extracción. La extracción sigue siendo una a la vez, por memoria.
- **Reintentos por tipo.** La espera por defecto es 2, 4, 8… 512 s y después 15 min. Lo que depende de un servicio externo aguanta alrededor de una hora caído (13 intentos, 62 min de espera, `HOUR_OF_ATTEMPTS`); agotada, el fallo visible y «Reintentar» siguen igual.

| Tipo | Intentos | Por qué |
|---|---|---|
| `identity.recovery_mail`, `identity.enroll_mail`, `identity.locked_mail`, `organizations.invitation_mail`, `organizations.lock_notice` | 13 (~1 h) | Dependen del proveedor de correo y no tienen `onFailure`: agotados, solo queda el log. Un 4xx distinto de 429 (`mail_rejected`) no se reintenta. |
| `identity.pending_events`, `identity.access_event` | 13 (~1 h) | Solo dependen de la base, pero nadie vería su fallo, y un bloqueo largo de la cabeza de `platform` agotaría 5 intentos. Son idempotentes. |
| `identity.sync_ban` | 60 (~12 h) | Sin cambios (IDN-D5). |
| `documents.scan`, `corpus.scan` | 13 (~1 h) | clamd y Storage. |
| `documents.extract`, `corpus.extract`, `exports.render` | 13 (~1 h) | Storage. Lo que el documento o el render no admiten falla a la primera. |
| `documents.index`, `corpus.index` | 5 (30 s) | Dependen del proveedor de IA, que ya se reintenta dentro de cada llamada (AI-D5), y su fallo se ve y se reintenta a mano. |
| `documents.upload_expiry`, `corpus.upload_cleanup`, `corpus.date_check`, `reviews.approved` | 5 (30 s) | Su `onFailure` ya insiste sin límite: la conciliación lo aplaza y lo repite, o encola otro. |
| `evaluations.run` | 3 | Sin cambios (EVL-D8). |
| `evaluations.reconcile` | 5 (30 s) | Solo base; lo que deje sin conciliar sale en `pnpm ai:stale-calls`. |

- **Límite aceptado:** tras una caída larga del correo, varios envíos pendientes de la misma recuperación o invitación salen seguidos, y cada uno anula el enlace del anterior: solo vale el último correo recibido (IDN-D8, ORG-D5).
- **Log.** Un error inesperado deja una línea con tipo, id del job, intento y código (`job error …`), y todo job que termina `failed` o `dead`, también por `lease_expired`, otra (`job failed|dead …`). Nunca el mensaje.

### Consequences
* Good: sin dependencia ni esquema ajeno; idempotencia en el dominio.
* Bad: leases y concurrencia propias, que exigen tests contra Postgres real.