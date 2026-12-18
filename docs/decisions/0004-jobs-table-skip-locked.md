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
- **Ámbito de un claim** (`ClaimScope`, opcional en `claim`, `reconcileFailures` y el worker):
  - `organizationId` limita el claim, el paso que marca `dead` y la reconciliación de fallos a los jobs de esa organización. Lo usan los tests y el harness de evals, que comparten la cola con otros procesos: un job ajeno nunca se toma, completa ni marca como tratado.
  - `yieldTo` nombra un candado de carril. Cada claim y cada reconciliación intentan primero un candado consultivo compartido de transacción sobre él (`pg_try_advisory_xact_lock_shared`), que nunca espera y funciona a través del pooler de transacciones; si otra sesión lo retiene en exclusiva (`holdLane`), no toman nada.
  - El carril de evaluaciones del servidor cede así ante el harness de evals (EVL-D9). Los workers del servidor no llevan `organizationId`.
- El worker corre en el mismo servicio Node; el trabajo pesado de CPU va en `worker_threads`.
- Llamada LLM: registrar `dispatched` y reservar presupuesto antes de enviar; liquidar con el coste real. Si la lease caduca con la llamada `dispatched`, quien encuentra después la ejecución así (el claim vigente del job, o `onFailure` cuando el job terminó) la pasa a `outcome_unknown`, sin llamar de nuevo ni reintentar; la UI ofrece una reejecución explícita y auditada. **Excepción:** el handler que despachó escribe su resultado válido aunque su lease haya vencido, mientras la ejecución siga `dispatched` con su token de despacho; el token garantiza que se escribe una vez y nada terminal se sobrescribe, y descartar una respuesta ya pagada solo obligaría a pagar otra (EVL-D8).

### Consequences
* Good: sin dependencia ni esquema ajeno; idempotencia en el dominio.
* Bad: leases y concurrencia propias, que exigen tests contra Postgres real.