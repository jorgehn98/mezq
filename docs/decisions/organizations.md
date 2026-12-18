# Decisiones del core `organizations`

Log del core `organizations` (nivel 3, decisión 0012). Desarrolla las decisiones 0012 y 0013 y el diseño de la etapa E1. El código cita estas entradas por su número.

## ORG-D1. Modelo

- `organizations.organizations`: `slug` único (3 a 40 caracteres, minúsculas, dígitos y guiones), `name`, `status` (`pending_admin`, `active` o `suspended`) y `default_locale`.
- `organizations.memberships`: una por organización y usuario, con `roles` y `status` (`active` o `deactivated`).
- `organizations.membership_periods`: cada periodo en que una membresía estuvo activa (`started_at`, `ended_at`, abierto mientras dura), sin reescribirse nunca. La aceptación abre uno y la desactivación lo cierra. De ellos salen las copias de eventos de acceso (ORG-D7) y el «activo desde» de los miembros.
- `organizations.invitations`: correo, roles, idioma, `token_hash` y `expires_at`, `status` (`pending`, `accepted` o `revoked`), quién invitó y quién aceptó. Un índice único parcial impide dos invitaciones pendientes al mismo correo en una organización.
- `user_id`, `invited_by` y `accepted_by` son ids de `identity` sin clave foránea: otro core es su dueño (0012). Nada se borra; una membresía se desactiva y una invitación se revoca.

## ORG-D2. Roles

- Una membresía tiene un conjunto de roles. `org_admin` va solo (no se combina con roles GMP, borrador del Annex 11) y `auditor` va solo (solo lectura). `qa_reviewer` y `qa_approver` pueden ir juntos, porque en equipos pequeños un QA manager revisa unos expedientes y aprueba otros; la segregación revisor ≠ aprobador se impone por expediente en E5.
- La regla vive una vez, en `roleSet` de `@mezq/contracts/orgs`, que también ordena los roles y quita repeticiones. La base de datos comprueba los mismos conjuntos como respaldo.
- Permisos en las rutas: el administrador ejecuta todos los comandos; el administrador y el auditor leen los miembros, el informe de usuarios y roles y la auditoría de la organización; los roles QA no ven nada de administración.
- **Para `cases`** (CAS-D8): `activeMemberRoles(trx, orgId, userId, { hold })` da los roles de la membresía activa de una persona en la organización, o `null` si no es miembro activo, dentro de la transacción de quien llama. Con `hold` (validaciones de escritura) deja la membresía bloqueada en modo compartido hasta que esa transacción termina: un cambio de roles o una desactivación en curso se espera y se lee su resultado, y uno posterior espera al commit.

## ORG-D3. Siempre un administrador activo

- Todo comando sobre una organización bloquea primero su fila (`select … for update`) dentro de `withTenant(organización, actor)`, así que los comandos de una organización se serializan.
- **Autorización bajo el bloqueo.** Con la fila bloqueada, cada comando de un administrador (invitar, reenviar, revocar, cambiar roles, desactivar y el desbloqueo, ORG-D6) comprueba otra vez que la organización sigue `active` y que el actor sigue con membresía activa y rol `org_admin`. La comprobación de la petición no basta: un administrador degradado o una organización suspendida mientras el comando esperaba el bloqueo responden 403 (`forbidden` u `organization_suspended`) sin cambiar nada (test concurrente con la fila retenida).
- **Comandos de administración de otros cores** (los términos a seudonimizar de `ai`, AI-D8): `administratorUnderLock(trx, organización, usuario)` hace la misma comprobación dentro de la transacción del llamante con la fila de la organización y la membresía bloqueadas en modo compartido hasta el commit; no serializa esos comandos entre sí, pero sí con los cambios de rol y las suspensiones.
- Cambiar los roles de un administrador o desactivarlo cuenta antes los demás administradores activos y se niega con `last_admin` si no queda ninguno. Si dos administradores se retiran a la vez, uno lo consigue y el otro recibe `last_admin`; si cada uno quita al otro, el segundo ya no es administrador cuando le llega el turno y recibe 403 (o 404 si su membresía ya no está activa al llegar la petición). Verificado con tests concurrentes contra Postgres; sin el bloqueo, las dos retiradas se aplican.
- Una organización está en `pending_admin` hasta que acepta su primer administrador, y en ese estado solo se invitan administradores. Al reactivarla tras una suspensión vuelve a `active` si tiene un administrador activo, o a `pending_admin` si no.

## ORG-D4. Organización activa en la URL

- Las rutas de una organización van bajo `/api/orgs/:slug` (0012). En cada petición se resuelve la membresía activa del usuario dentro de `withUser` (las políticas `memberships_self`, `membership_periods_self` y `organizations_member`); el resto de la petición corre en `withTenant(organización, usuario)`.
- Esas tres políticas solo valen sin organización en ámbito (`app.org_id` vacío). Dentro de `withTenant` solo se ve la organización en ámbito, también con una consulta sin filtro: un miembro de A y B no lee nada de B desde el ámbito de A (test directo en Postgres).
- Quien no es miembro activo recibe el mismo 404 que si la organización no existiera. Un miembro de una organización suspendida recibe 403 `organization_suspended`.
- Los ids de la URL de `/api/orgs` y `/api/ops/organizations` solo se aceptan en minúsculas, como los escribe Postgres; otra grafía responde 404. Las rutas de `/api/ops/identity` aceptan cualquier grafía, y los canales de `identity` guardan el id que devuelve la consulta, nunca el del parámetro (IDN-D10).
- `GET /api/orgs` devuelve las organizaciones del usuario. Un id de otra organización enviado por las rutas de esta (un usuario, una invitación) responde 404 y no cambia nada.
- `identity.users` está fuera de RLS (IDN-D3): este core solo pide a `identity` los usuarios que son miembros o invitados de la organización en ámbito. Los tests HTTP comprueban que los miembros, las invitaciones, la auditoría, el informe y la lista de organizaciones de un administrador no contienen ningún dato de otra organización.

## ORG-D5. Invitaciones

- El enlace del correo es `/app/invite#token=…`: el token (256 bits) va en el fragmento, que no llega a ningún log, y la página no consume nada al abrirse (los escáneres de correo corporativos abren los enlaces). `POST /api/invitations/inspect` dice qué ofrece la invitación y si su correo ya tiene cuenta; `POST /api/invitations/accept` la consume.
- **El job acuña el token.** La base solo guarda su SHA-256, así que el token no puede salir de ella para el correo. El job `organizations.invitation_mail` genera el token, guarda el hash con una caducidad de 72 horas y envía el correo. Si un envío falla y se reintenta, se acuña otro token y solo vale el último. Reenviar borra el token vigente en la misma transacción (el enlace anterior deja de funcionar en el acto) y encola un envío nuevo; revocar lo borra y marca la invitación.
- **Un solo uso.** La aceptación vuelve a leer la invitación con la fila de la organización bloqueada y exige que siga pendiente, con el mismo hash y sin caducar. Después la marca `accepted` y borra el hash en la misma transacción.
- `organizations.invitations` queda fuera de RLS, como prevé la decisión 0013: se busca por hash antes de que exista ningún ámbito. Todas las demás consultas filtran por organización en el código (un test de mutación confirma que quitar ese filtro hace fallar el test de aislamiento).
- Invitar a un correo que ya es miembro activo de esta organización responde `already_member`; con una invitación pendiente, `already_invited` (se usa reenviar). Ninguna de las dos respuestas dice nada de otras organizaciones.

## ORG-D6. Auditoría

- Cada comando registra su evento en el stream de la organización que cambia, en su transacción y como último paso (AUD-D2): `organizations.organization.created|activated|suspended|reactivated`, `organizations.invitation.created|resent|revoked`, `organizations.membership.created|reactivated|roles_changed|deactivated`.
- Cambiar roles, desactivar, desbloquear, suspender y reactivar exigen motivo. Los eventos llevan los valores anterior y nuevo (estado, roles, `user_id`).
- **Desbloqueo por un administrador.** Una sola transacción de la organización, sin ninguna llamada a Auth dentro:
  1. `unlockMember` bloquea la fila de la organización y autoriza (ORG-D3), y comprueba que el usuario es miembro activo.
  2. `unlockAccountIn` de `identity` bloquea la fila de la cuenta (orden organización → usuario, IDN-D13) y, en esa misma transacción, la pone en `active`, limpia los contadores, sube la generación de credenciales, encola `identity.sync_ban` y deja el evento de `platform` pendiente para un job (IDN-D10). Si otra operación tiene el lease de la cuenta, 409 sin efectos.
  3. Se registra `organizations.membership.account_unlocked` (estado de cuenta anterior y nuevo, motivo) en el stream de la organización, donde se hizo.
  Se confirma todo o nada: si el registro falla, la cuenta sigue bloqueada (test). Tras el commit, `http` intenta quitar el ban en Auth sin retener ninguna fila (test que lo comprueba durante la llamada); si falla, lo hace el job. El evento `identity.account.unlocked` (actor con rol `org_admin`) llega a `platform` por el job `identity.pending_events` y no se copia a ninguna organización (ORG-D7).
- Los comandos del operador también van al stream de la organización, con `actor_role = operator`: la organización ve quién la creó, la suspendió o invitó a su administrador.
- El administrador y el auditor leen el stream y lo exportan con los canales de `audit` (`listEvents` y `exportEvents`), que este core envuelve en su `withTenant`.

## ORG-D7. Eventos de acceso por organización

- `identity` encola `identity.access_event` (con el usuario como sujeto) con cada evento de acceso sobre un usuario conocido (IDN-D11). Este core registra el handler, también sin servicio de correo. Copia los eventos de `platform` cuyo sujeto es ese usuario al stream de cada organización cuya membresía estaba activa cuando ocurrieron (sus periodos, ORG-D1), con una transacción por organización (AUD-D2). El resultado no depende de cuándo corre el job: un evento previo a una baja se copia aunque el job llegue tarde, y uno ocurrido durante la baja no se copia nunca.
- **Sujeto.** El usuario es el sujeto si el objeto del evento es su cuenta, o si él actuó sobre otra cosa (una sesión). Solo cuentan los eventos hechos por el propio usuario, el sistema o el operador de plataforma (que sí se copian, por ejemplo un desbloqueo o un reset de MFA). Lo que hizo un administrador de una organización es de esa organización, queda en su stream (ORG-D6) y no llega a las demás organizaciones del usuario afectado ni a las del administrador.
- Por eso B, donde Y también es miembro, ve el bloqueo de Y (`identity.account.locked`, actor `system`) pero no el desbloqueo que hizo un administrador de A: ese queda en el stream de A. Un desbloqueo del operador sí llega a B y a A.
- Los periodos se leen dentro de la transacción de cada organización, tras bloquear la fila de la membresía (`for share`) y antes de bloquear la cabeza del stream: una baja o una reactivación en curso se confirma antes y su periodo es el que cuenta (test que intercala una baja entre la lista de organizaciones y la copia).
- A la inversa, la baja bloquea la fila de la membresía (`for update`) antes de tomar la hora de fin del periodo: si una copia tiene la fila, la baja espera a que termine, y nada de lo copiado queda después del `ended_at` final (test con la copia retenida en la cabeza, la baja esperando y un evento entre medias; sin ese bloqueo, el evento queda copiado fuera del periodo).
- La copia la hace `copyAccessEvents` de `audit`, que bloquea la cabeza del stream antes de elegir los eventos y salta los ya copiados, así que el job es idempotente y dos copias concurrentes no duplican nada. La política `events_read_own_access` deja a `mezq_app` leer, en un ámbito con ese usuario, exactamente esos eventos (AUD-D3).
- Cuando la copia incluye `identity.account.locked`, se encola en la misma transacción `organizations.lock_notice`, que envía a los administradores activos de la organización un correo en el idioma de la organización con el nombre y el correo del miembro bloqueado.

## ORG-D8. Operador

- Las rutas `/api/ops/organizations` exigen una sesión activa de un usuario de `identity.platform_operators`.
- **Lecturas con `mezq_operator`.** La lista y el detalle de organizaciones usan el pool del rol `mezq_operator`, que solo tiene grants por columna: los metadatos de `organizations.*` (sin el hash ni el idioma de las invitaciones) y el id, el nombre, el correo y el estado de cuenta de `identity.users` (IDN-D15; la consola ofrece desbloquear solo una cuenta bloqueada). El guardián vivo compara esos grants exactamente con `owners.json`. Las respuestas solo llevan esos campos (test de las claves).
- **Comandos con `mezq_app`.** Crear, suspender, reactivar e invitar se ejecutan con `mezq_app` dentro de `withTenant` de la única organización que cambian. Así cada comando registra su evento en el stream de la organización y encola el correo en la misma transacción. Hacerlo con `mezq_operator` habría exigido darle además escritura en `audit` y en `kernel.jobs`, más de lo que la decisión 0013 le permite. Es una precisión de 0013: el pool del operador se usa para leer.
- **El operador no es miembro.** Para que no pueda darse acceso a los datos de un cliente:
  - El operador solo invita administradores, y solo mientras la organización está en `pending_admin`; reenviar y revocar invitaciones, igual. Comprobado bajo el bloqueo de la organización: en una organización suspendida responde 403 `organization_suspended` y en una activa 409 `organization_active`. Los administradores invitan al resto.
  - Una cuenta de operador de plataforma no puede tener membresías: la aceptación responde 403 `operator_account`, y `pnpm ops:grant-operator` rechaza una cuenta que ya es miembro activo de alguna organización. Las dos operaciones bloquean la fila de la cuenta (`lockOperatorRole`), así que una aceptación y una concesión a la vez no se confirman las dos.
  - Cuando la organización pasa a `active`, las demás invitaciones pendientes de `org_admin` (las del operador) se revocan en la misma transacción, y sus ids quedan en el evento `organizations.organization.activated`. Las de otros roles no se tocan.
- **Pendiente (E7):** un procedimiento de recuperación para cuando un cliente pierde a todos sus administradores. Hoy no hay ninguna vía en la aplicación, a propósito.

## ORG-D9. Aceptación compuesta en `http`

- La aceptación cruza `identity` y `organizations`, así que se compone en `http` (0012):
  - Con una sesión activa de la cuenta invitada, se crea (o reactiva) la membresía. Con la sesión de otra cuenta, `wrong_account`.
  - Sin cuenta para ese correo: `identity.provisionUser` (tras la política de contraseñas), la aceptación y un login con el buzón ya probado (IDN-D14), que deja la sesión en `mfa_enroll` lista para enrolar TOTP en el acto.
  - Con cuenta pero sin sesión activa, 401: el usuario inicia sesión y vuelve a aceptar.
- Si la invitación se gasta entre la creación de la cuenta y la aceptación (otra pestaña, un reenvío o una revocación), la cuenta queda creada sin membresía y la respuesta es `invalid_invitation`; una invitación nueva la incorpora por el camino de cuenta existente. Ese caso (y un error inesperado en la aceptación) deja un aviso en el log solo con identificadores: `invitation acceptance failed after the account was created request=… user=… invitation_result=…`.
- Varias aceptaciones a la vez de una misma invitación, o una aceptación frente a una revocación o un reenvío, terminan con un solo resultado aplicado (tests concurrentes).

## ORG-D10. Nombre de la organización para E5 (T27)

- `organizationName(trx, orgId)` da el nombre de la organización dentro del `withTenant` del llamante: la política de tenant solo deja ver la organización en ámbito, así que con otra da `undefined`. Lo usa el informe de E5.