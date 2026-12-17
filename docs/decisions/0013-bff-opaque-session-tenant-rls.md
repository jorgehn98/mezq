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
- **Operador de plataforma.** Usa `mezq_operator`, sin grants sobre tablas con datos de clientes. Solo ve los metadatos de organizaciones, membresías e invitaciones, y el nombre, el correo y el estado de cuenta de los usuarios (el estado, desde la revisión de T09, [IDN-D15](identity.md)).
  - Precisión de E1 ([ORG-D8](organizations.md), aceptada por el propietario): `mezq_operator` solo lee. El operador escribe únicamente a través de los comandos de `mezq_app`, dentro de `withTenant` de la organización que cambian, que registran su evento en el stream de esa organización.
  - Una cuenta de operador no tiene membresías en ninguna organización, y el operador solo invita administradores mientras la organización espera al primero.
- **Excepciones a la RLS.** Quedan fuera de la RLS, como excepciones declaradas en `ratchet.json`, estas tablas, que nunca guardan contenido de clientes:
  - `kernel.jobs` (trabajos): identificadores y códigos.
  - `identity.sessions` (sesiones): el hash del token, el estado, las fechas, la IP del cliente en claro y, mientras la sesión está pendiente, el token de acceso de Supabase cifrado con una clave que solo deriva la cookie.
  - `identity.login_guards` (guardas de login): hashes de correo o de red y contadores.
  - `organizations.invitations` (invitaciones): se buscan por hash.
  - `identity.users` (usuarios): metadatos de perfil (correo, nombre, idioma, estado). El login, el bloqueo, la recuperación y el operador los buscan por correo o por el id de otro usuario antes de que haya un usuario en ámbito, y `organizations` lista los miembros por id. Excepción añadida y confirmada por el propietario el 2026-12-17 ([IDN-D3](identity.md)).

  `identity.totp_uses` e `identity.platform_operators` sí tienen RLS sobre `app.user_id`.

### Consequences
* Good: control total de la revocación, los timeouts y el registro de accesos. No hay tokens de larga vida ni en el navegador ni en la base.
* Bad: un bloqueo o borrado en Supabase no corta las sesiones de Mezq por sí solo. Por eso se revocan explícitamente al bloquear una cuenta o al cambiar la contraseña.

## More information
Prueba del pooler superada el 2026-12-17 (`work/mezq-v1/architecture/stage-00.md`). Segunda opinión de E1 (2026-12-17).