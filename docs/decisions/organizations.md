# Decisiones del core `organizations`

Log del core `organizations` (nivel 3, decisión 0012). Desarrolla las decisiones 0012 y 0013 y el diseño de la etapa E1. El código cita estas entradas por su número.

## ORG-D1. Modelo

- `organizations.organizations`: `slug` único (3 a 40 caracteres, minúsculas, dígitos y guiones), `name`, `status` (`pending_admin`, `active` o `suspended`) y `default_locale`.
- `organizations.memberships`: una por organización y usuario, con `roles`, `status` (`active` o `deactivated`) y `active_since`, el momento en que pasó a activa por última vez.
- `organizations.invitations`: correo, roles, idioma, `token_hash` y `expires_at`, `status` (`pending`, `accepted` o `revoked`), quién invitó y quién aceptó. Un índice único parcial impide dos invitaciones pendientes al mismo correo en una organización.
- `user_id`, `invited_by` y `accepted_by` son ids de `identity` sin clave foránea: otro core es su dueño (0012). Nada se borra; una membresía se desactiva y una invitación se revoca.

## ORG-D2. Roles

- Una membresía tiene un conjunto de roles. `org_admin` va solo (no se combina con roles GMP, borrador del Annex 11) y `auditor` va solo (solo lectura). `qa_reviewer` y `qa_approver` pueden ir juntos, porque en equipos pequeños un QA manager revisa unos expedientes y aprueba otros; la segregación revisor ≠ aprobador se impone por expediente en E5.
- La regla vive una vez, en `roleSet` de `@mezq/contracts/orgs`, que también ordena los roles y quita repeticiones. La base de datos comprueba los mismos conjuntos como respaldo.
- Permisos en las rutas: el administrador ejecuta todos los comandos; el administrador y el auditor leen los miembros, el informe de usuarios y roles y la auditoría de la organización; los roles QA no ven nada de administración.

## ORG-D3. Siempre un administrador activo

- Todo comando sobre una organización bloquea primero su fila (`select … for update`) dentro de `withTenant(organización, actor)`, así que los comandos de una organización se serializan.
- Cambiar los roles de un administrador o desactivarlo cuenta antes los demás administradores activos y se niega con `last_admin` si no queda ninguno. Con dos administradores que se quitan el rol a la vez, uno gana y el otro recibe `last_admin` (o 404 si su propia membresía ya no está activa cuando llega). Verificado con un test concurrente contra Postgres; sin el bloqueo, los dos comandos se aplican.
- Una organización está en `pending_admin` hasta que acepta su primer administrador, y en ese estado solo se invitan administradores. Al reactivarla tras una suspensión vuelve a `active` si tiene un administrador activo, o a `pending_admin` si no.

## ORG-D4. Organización activa en la URL

- Las rutas de una organización van bajo `/api/orgs/:slug` (0012). En cada petición se resuelve la membresía activa del usuario dentro de `withUser` (las políticas `memberships_self` y `organizations_member`); el resto de la petición corre en `withTenant(organización, usuario)`.
- Quien no es miembro activo recibe el mismo 404 que si la organización no existiera. Un miembro de una organización suspendida recibe 403 `organization_suspended`.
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
- Cambiar roles, desactivar, suspender y reactivar exigen motivo. Los eventos llevan los valores anterior y nuevo (estado, roles, `user_id`). El desbloqueo por un administrador lo registra `identity` (`identity.account.unlocked`, con estado anterior y nuevo y el motivo) en el stream `platform`, y llega al de la organización como copia (ORG-D7).
- Los comandos del operador también van al stream de la organización, con `actor_role = operator`: la organización ve quién la creó, la suspendió o invitó a su administrador.
- El administrador y el auditor leen el stream y lo exportan con los canales de `audit` (`listEvents` y `exportEvents`), que este core envuelve en su `withTenant`.

## ORG-D7. Eventos de acceso por organización

- `identity` encola `identity.access_event` (con el usuario como sujeto) con cada evento de acceso sobre un usuario conocido (IDN-D11). Este core registra el handler: copia los eventos de `platform` de ese usuario al stream de cada organización donde tiene una membresía activa, desde `active_since`, con una transacción por organización (AUD-D2). La copia la hace `copyAccessEvents` de `audit`, que bloquea la cabeza del stream antes de elegir los eventos y salta los ya copiados, así que el job es idempotente y dos copias concurrentes no duplican nada.
- Para leer esos eventos, la política `events_read_own_access` deja a `mezq_app` leer, en un ámbito con ese usuario, solo los eventos de `platform` que hizo el usuario o que tratan de su cuenta (AUD-D3).
- Cuando la copia incluye `identity.account.locked`, se encola en la misma transacción `organizations.lock_notice`, que envía a los administradores activos de la organización un correo en el idioma de la organización con el nombre y el correo del miembro bloqueado.

## ORG-D8. Operador

- Las rutas `/api/ops/organizations` exigen una sesión activa de un usuario de `identity.platform_operators`.
- **Lecturas con `mezq_operator`.** La lista y el detalle de organizaciones usan el pool del rol `mezq_operator`, que solo tiene grants por columna: los metadatos de `organizations.*` (sin el hash ni el idioma de las invitaciones) y el id, el nombre y el correo de `identity.users`. El guardián vivo compara esos grants exactamente con `owners.json`. Las respuestas solo llevan esos campos (test de las claves).
- **Comandos con `mezq_app`.** Crear, suspender, reactivar e invitar se ejecutan con `mezq_app` dentro de `withTenant` de la única organización que cambian. Así cada comando registra su evento en el stream de la organización y encola el correo en la misma transacción. Hacerlo con `mezq_operator` habría exigido darle además escritura en `audit` y en `kernel.jobs`, más de lo que la decisión 0013 le permite. Es una precisión de 0013: el pool del operador se usa para leer.
- El operador solo invita administradores; los administradores invitan al resto.

## ORG-D9. Aceptación compuesta en `http`

- La aceptación cruza `identity` y `organizations`, así que se compone en `http` (0012):
  - Con una sesión activa de la cuenta invitada, se crea (o reactiva) la membresía. Con la sesión de otra cuenta, `wrong_account`.
  - Sin cuenta para ese correo: `identity.provisionUser` (tras la política de contraseñas), la aceptación y un login con el buzón ya probado (IDN-D14), que deja la sesión en `mfa_enroll` lista para enrolar TOTP en el acto.
  - Con cuenta pero sin sesión activa, 401: el usuario inicia sesión y vuelve a aceptar.
- Si la invitación se gasta entre la creación de la cuenta y la aceptación (otra pestaña, un reenvío), la cuenta queda creada sin membresía y la respuesta es `invalid_invitation`; una invitación nueva la incorpora por el camino de cuenta existente.