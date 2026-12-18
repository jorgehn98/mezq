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
- El worker corre en el mismo servicio Node; el trabajo pesado de CPU va en `worker_threads`.
- Llamada LLM: registrar `dispatched` y reservar presupuesto antes de enviar; liquidar con el coste real; si la lease caduca en `dispatched`, pasa a `outcome_unknown`, no se reintenta y la UI ofrece una reejecución explícita y auditada.

### Consequences
* Good: sin dependencia ni esquema ajeno; idempotencia en el dominio.
* Bad: leases y concurrencia propias, que exigen tests contra Postgres real.