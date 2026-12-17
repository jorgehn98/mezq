---
status: accepted
date: 2026-12-17
decision-makers: [Propietario, orquestador]
supersedes: 0002
revisit-if: el navegador necesita hablar con Supabase (Realtime o Storage) con el JWT del usuario; o el pooler deja de admitir set_config local.
---
# 0013. Lógica en TypeScript tras un único origen, sesión opaca y RLS por organización

## Context and problem statement
0002 fijó el BFF en un único origen, la lógica en TypeScript y RLS por organización como segunda barrera. Sin embargo, dejaba abierto el modelo de sesión: verificar el JWT de Supabase en cada petición obliga a guardar tokens de refresco o a exponerlos al navegador. Para auditar accesos, aplicar timeouts de inactividad y revocar sesiones conviene que la sesión sea de Mezq.

## Decision outcome
Se mantiene todo 0002 y se precisa el modelo de sesión:

- **Origen único.** El navegador solo habla con el origen de Mezq. La Data API de Supabase no expone ningún esquema de Mezq y Storage no tiene políticas para `anon` ni para `authenticated`.
- **Supabase Auth verifica credenciales y MFA; la sesión es de Mezq.**
  - Tras verificar la contraseña y el TOTP, y comprobar el JWT con JWKS (`aal2`), se cierra la sesión de Supabase. No se guarda ningún token de refresco.
  - Mezq crea una sesión opaca en servidor:
    - Cookie `__Host-mezq_sid` con `Secure; HttpOnly; Path=/; SameSite=Lax` y 256 bits aleatorios. En base se guarda su SHA-256.
    - Estados `mfa_enroll`, `mfa_verify` (TTL 10 min) y `active`. El identificador se rota al pasar a `active`.
    - Caduca por inactividad a los 15 min y como máximo a las 12 h. Se puede revocar.
- **CSRF.** Comprobación de Origin con `csrf()` de Hono, `Sec-Fetch-Site: same-origin` en los métodos que modifican, y API solo JSON.
- **Comprobaciones por petición.** En cada petición se comprueban el estado del usuario y la membresía activa.
- **Base de datos.**
  - Node usa el rol `mezq_app`, sin `BYPASSRLS` y con grants mínimos.
  - `withUser(userId)` fija `app.user_id`. `withTenant(orgId, userId)` fija además `app.org_id`. Las dos son `set_config(..., true)` y solo viven en `kernel/tenant.ts`.
  - Las políticas comparan con esos valores y, si faltan, no devuelven filas.
- **Operador de plataforma.** Usa `mezq_operator`, sin grants sobre tablas con datos de clientes. Solo ve los metadatos de organizaciones, membresías e invitaciones, y el nombre y el correo de los usuarios.
- **Excepciones a la RLS.** Las tablas de trabajos (`kernel.jobs`), sesiones, guardas de login e invitaciones quedan fuera de la RLS por organización como excepciones declaradas, porque contienen identificadores, hashes y metadatos, nunca contenido de clientes.

### Consequences
* Good: control total de la revocación, los timeouts y el registro de accesos. No hay tokens de larga vida ni en el navegador ni en la base.
* Bad: un bloqueo o borrado en Supabase no corta las sesiones de Mezq por sí solo. Por eso se revocan explícitamente al bloquear una cuenta o al cambiar la contraseña.

## More information
Prueba del pooler superada el 2026-12-17 (`work/mezq-v1/architecture/stage-00.md`). Segunda opinión de E1 (2026-12-17).