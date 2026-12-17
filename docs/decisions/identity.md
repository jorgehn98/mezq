# Decisiones del core `identity`

Log del core `identity` (nivel 2, decisión 0012). Desarrolla la decisión 0013 y el diseño de la etapa E1. El código cita estas entradas por su número. Las verificaciones se hicieron el 2026-12-17 contra el stack local de la CLI 3.6.0 (GoTrue v2.199.0) y `@supabase/supabase-js` 2.120.1.

## IDN-D1. Límites de tasa de Supabase Auth detrás del servidor

- **Verificado en el código de GoTrue v2.199.0** (`internal/api/middleware.go`, `internal/sbff`): los límites por IP usan la IP de `Sb-Forwarded-For` si el proyecto tiene activado `security_sb_forwarded_for_enabled`; si no, la cabecera de límite que configura la plataforma. En Supabase alojado, sin reenvío, todas las llamadas de Mezq contarían como la IP de Railway. Los retos y verificaciones de MFA tienen un límite fijo de 15 por minuto y por IP.
- **En local no hay límites por IP**: la CLI no configura `GOTRUE_RATE_LIMIT_HEADER` ni el reenvío, así que este comportamiento no se puede reproducir en los tests.
- **Decisión.** Mezq llama a Auth con la clave secreta (`sb_secret_…`, requisito del reenvío) y envía `sb-forwarded-for` con la IP del cliente. Esa IP sale de `X-Real-IP`, que el borde de Railway sobrescribe (`MEZQ_CLIENT_IP_HEADER`, obligatoria en producción); sin la cabecera configurada, en desarrollo, se usa la dirección del socket. En el proyecto alojado hay que activar «Enable IP address forwarding» ([guía de despliegue](../guides/deploy.md)).
- La cabecera debe traer exactamente una IP. Una lista o cualquier otro valor no se acepta: la petición sigue sin IP, el throttle la cuenta bajo una clave fija `unknown` y se registra un aviso solo con el id de la petición.
- La protección principal contra fuerza bruta es propia (IDN-D5, IDN-D12): un intento a la vez por cuenta, throttle por correo y por red, y una cuenta bloqueada o una dirección desconocida no llegan a Auth.
- **Pendiente (E7):** comprobar en el proyecto alojado que los límites cuentan por la IP reenviada.

## IDN-D2. Usuarios

- `identity.users.id` es `auth.users.id`, con clave foránea `on delete restrict`. Verificado: `postgres` tiene `REFERENCES` sobre `auth.users`, y con una fila en `identity.users` el borrado del usuario en Auth falla (`Database error deleting user`). El guardián lo admite porque `auth` es un esquema de la plataforma.
- El correo se guarda en minúsculas y sin espacios en una columna `text` única, en lugar de `citext`. Supabase Auth ya guarda los correos así (verificado: crear el mismo correo en mayúsculas da `email_exists`). Así no hay que crear la extensión en un esquema de la plataforma, que el guardián vivo prohíbe (`live-unowned-object`).
- `provisionUser` crea primero el usuario en Auth, tras comprobar la política de contraseñas, y después la fila. Si la fila no se puede escribir, borra el usuario de Auth. Lo usa la aceptación de invitaciones (T08).

## IDN-D3. Tablas fuera de RLS

- `identity.sessions` y `identity.login_guards` quedan fuera de RLS, como prevé la decisión 0013: se buscan por hash antes de conocer al usuario. `login_guards` solo guarda hashes, contadores y fechas.
- `sessions` guarda además la IP del cliente en claro y, mientras la sesión está pendiente, el token de acceso de Supabase sellado (IDN-D4).
- `identity.users` también queda fuera. El login, el bloqueo, la recuperación y el operador buscan usuarios por correo o por el id de otro usuario antes de que exista un ámbito de usuario. Además, `organizations` (nivel 3) tendrá que listar miembros por id. Una política sobre `app.user_id` solo dejaría ver la fila propia. La tabla guarda metadatos de perfil (correo, nombre, idioma, estado, el contador de bloqueo, la generación de credenciales y el lease de cuenta, IDN-D5 e IDN-D12), nunca contenido de clientes, y solo la toca este core. **Confirmada por el propietario el 2026-12-17** como excepción permanente; 0013 la incluye en su lista.
- `identity.totp_uses` e `identity.platform_operators` sí tienen RLS (`user_id = app.user_id`), porque siempre se consultan para un usuario conocido dentro de `withUser`.

## IDN-D4. Sesión

- Cookie `__Host-mezq_sid` (`Secure; HttpOnly; Path=/; SameSite=Lax`) con 256 bits aleatorios. En la base se guarda su SHA-256.
- Estados `mfa_enroll` y `mfa_verify` (10 minutos) y `active`. Al pasar a `active` se cierra la sesión pendiente (`rotated`) y se crea otra con un token nuevo, así que un token previo al login no sirve después.
- Una sesión pendiente necesita el access token aal1 de Supabase para el paso TOTP, en una petición posterior. Se guarda cifrado con AES-256-GCM y una clave derivada (HKDF) del token de la cookie, que la base no tiene. No se guarda nunca el token de refresco. Tras verificar el TOTP, Mezq comprueba el JWT nuevo con el JWKS del proyecto (ES256 en local; `aal2` y el mismo `sub`) y cierra esa sesión de Supabase.
- Una sesión activa caduca a los 15 minutos sin actividad y a las 12 horas de crearse. La caducidad se aplica en la siguiente petición, que la cierra (`idle` o `expired`) y registra `identity.session.expired`. Una petición con `x-mezq-poll: 1` responde con normalidad pero no cuenta como actividad.
- Resolver una sesión es una sola sentencia (`update … where ended_at is null and … returning`) que comprueba la sesión, su caducidad y el estado del usuario, y anota la actividad. Un logout o una revocación concurrentes bloquean esa fila; cuando confirman, la sentencia ya no la encuentra, así que una sesión que se está cerrando nunca autoriza una petición.
- `GET /api/auth/session` de una sesión pendiente devuelve solo el estado y el vencimiento. El perfil solo se muestra a una sesión `active`.
- Cada petición a `/api` recibe un id una sola vez (middleware), que se devuelve en `X-Request-Id` y que llevan todos sus eventos de auditoría.
- Cada petición comprueba también el estado del usuario. Una cuenta bloqueada o desactivada cierra la sesión (`revoked`). La membresía activa la comprobará `organizations` en sus rutas.
- `/api/*` exige una sesión `active`, salvo `/api/health` y `/api/auth/*`. Una sesión pendiente solo llega a las rutas de MFA; en las demás recibe 403.

## IDN-D5. Throttle, bloqueo y ban

- **Dos contadores.** El *throttle* es lo que un llamante puede observar. Cuenta toda respuesta de login rechazada: secreto erróneo, cuenta desconocida, bloqueada o con otra operación en curso, e incidencias de Auth (5xx, 429, un ban inesperado o una respuesta inesperada, como `state_conflict`). Lleva dos claves: el SHA-256 del correo normalizado, exista o no la cuenta, y la red del cliente. El **contador de bloqueo** (`identity.users.failed_attempts`) cuenta solo los secretos incorrectos que Auth confirmó, sea contraseña, TOTP, reautenticación o el TOTP de una recuperación.
- **Throttle.** Por correo, desde la segunda negativa cada intento espera 1, 2, 4… s hasta 15 minutos. Por red, diez negativas son libres y después la espera se duplica igual. Las dos claves olvidan las negativas cuando pasan 15 minutos sin otra, y un login completo limpia la del correo. Cada negativa se cuenta con una sola sentencia (`insert … on conflict do update … case when … then 1 else failures + 1 end`). IPv6 cuenta por /64 y una IPv4 mapeada, como IPv4. Un 429 mientras se espera no cuenta. Como el retardo sale solo del throttle, una cuenta conocida con Auth caído y un correo desconocido responden igual intento tras intento (verificado con un test).
- **Bloqueo.** El quinto secreto incorrecto confirmado bloquea la cuenta. Ese paso solo lo aplica quien tiene el lease de la cuenta y en su transacción de cierre (IDN-D12), así que ocurre una sola vez. En esa transacción: estado `locked`, nueva generación de credenciales, revocación de todas las sesiones, el job del correo al usuario y el job `identity.sync_ban`, y `identity.account.locked`. Un acierto completo pone el contador a cero. Desbloquear lo pone a cero y limpia el throttle del correo. El aviso a los administradores lo hará `organizations` (T08) al reaccionar al evento.
- Una cuenta bloqueada, desactivada o desconocida no llega a Auth. Su intento se registra como `identity.login.failed`; si el correo no tiene cuenta, con el hash del correo y sin actor. Todas las negativas son genéricas (`invalid_credentials`) y tardan al menos 400 ms.
- **Ban por estado.** `identity.sync_ban(userId)` aplica a Auth el estado actual de `identity.users` cuando se ejecuta (`banned` salvo `active`; `ban_duration: 876000h` o `none`). Es idempotente, así que el orden de los jobs no importa (verificado con un test). Bloquear y desbloquear lo encolan en su transacción y lo intentan además en el momento. Tiene 60 intentos con el backoff del worker (tope de 15 minutos), unas doce horas.
- **Reconciliación.** Verificado en GoTrue v2.199, `internal/api/token.go:120-121`: `user_banned` se devuelve antes de comprobar la contraseña (`token.go:132`), así que no dice nada del secreto. Si un login de una cuenta `active` recibe `user_banned`, Mezq responde la negativa genérica sin contar para el bloqueo y encola `sync_ban`, uno por usuario y minuto. Así, aunque el job anterior acabara `dead`, el siguiente login lo vuelve a encolar.
- Un error inesperado de Auth en el login (también uno que no sea `IdentityError`) produce la negativa genérica y un aviso solo con identificadores, y el lease se libera.

## IDN-D6. Política de contraseñas

- Mínimo 12 caracteres y máximo 72 bytes (el límite de bcrypt en Auth), comprobados en el servidor y en `supabase/config.jsonc` (`minimum_password_length`). Sin caducidad periódica.
- Verificado en local: `admin.createUser` y `updateUser` aplican la longitud mínima (`weak_password`) y rechazan más de 72 caracteres.
- **Contraseñas filtradas:** es un ajuste del plan Pro alojado (`password_hibp_enabled`) que la configuración local de la CLI 3.6 no admite, así que no se ha podido comprobar si `admin.createUser` lo aplica. **Pendiente (E7):** activarlo en el proyecto alojado y verificarlo. Si `admin.createUser` lo salta, comprobarlo en el servidor exige consultar un servicio externo (HIBP por k-anonimato), y esa decisión es del propietario.

## IDN-D7. Reutilización de códigos TOTP

- Verificado en local: Auth acepta el mismo código TOTP más de una vez y admite el paso anterior y el siguiente (±30 s), así que un código vale durante 90 s.
- Mezq guarda el SHA-256 de `usuario:código` de cada código usado y rechaza, como un fallo más, el mismo código durante 2 minutos.

## IDN-D8. Recuperación

- `POST /api/auth/recovery` responde siempre 202. Para una cuenta activa encola un job, como mucho uno por usuario cada 5 minutos (clave de idempotencia por ventana), y registra `identity.password.recovery_requested`.
- El job pide a Auth un token de un solo uso (`admin.generateLink({ type: 'recovery' })`, campo `hashed_token`) y envía el correo ES/EN con `<origen>/app/recover#token=…`. El token va en el fragmento para que no llegue a ningún log. Si la cuenta tiene TOTP, el enlace añade `&totp=1` para que la página pida el código.
- `POST /api/auth/recovery/confirm` gasta el token (`verifyOtp`; verificado que un segundo uso da `otp_expired`). Después pide el TOTP si hay factor, que cuenta para el bloqueo y queda registrado aunque falle lo que venga después. Auth exige además aal2 para cambiar la contraseña de un usuario con MFA (verificado: `insufficient_aal`). Por último revoca todas las sesiones de Mezq (confirmado antes de llamar a Auth), fija la contraseña, registra `identity.password.reset` y cierra la sesión de recuperación. El token queda gastado aunque falle un paso posterior.
- El cambio de contraseña con sesión pide la contraseña actual y un TOTP, con el lease de la cuenta y el mismo bloqueo que el login. Revoca todas las sesiones de Mezq, también la actual, antes de fijar la contraseña. Si Auth la rechaza después (`weak_password` o `same_password`, que se devuelven como errores de validación 422), la revocación se mantiene.
- **Cierre de las sesiones de Supabase.** Verificado en GoTrue v2.199: al cambiar la contraseña desde una sesión (`updateUser`), Auth cierra en la misma transacción todas las demás sesiones del usuario (`LogoutAllExceptMe`). Queda solo la de la propia petición, cuyo refresh token nunca sale de la memoria del proceso. Mezq la cierra después (`/logout`) como mejor esfuerzo: si falla, queda un aviso en el log y la respuesta no cambia. No hay reintento por job porque la API admin de GoTrue no permite cerrar sesiones por id (solo `POST /logout` con el JWT de esa sesión), y guardar ese token en un job contradiría la regla de guardar solo identificadores. Esa sesión residual no tiene ningún uso posible y su token de acceso caduca en una hora.

## IDN-D9. CSRF

- Las peticiones a `/api/*` que pueden cambiar estado deben traer un `Origin` de la lista de orígenes de Mezq (`MEZQ_PUBLIC_ORIGIN`). Si traen `Sec-Fetch-Site`, debe ser `same-origin`. Además deben ser JSON; si no, se responde 415.
- No se usa `csrf()` de Hono. Solo revisa los tipos de contenido de formulario y acepta cualquiera de las dos cabeceras, así que con una API solo JSON no actuaría nunca. La comprobación propia es más estricta y cubre el mismo riesgo.

## IDN-D10. Operador y desbloqueo

- `POST /api/ops/identity/users/:id/unlock` y `…/mfa/reset` exigen una sesión activa de un usuario de `identity.platform_operators` y un motivo, que queda en la auditoría (`identity.account.unlocked`, `identity.mfa.reset`, con `actor_role = operator`).
- El motivo se valida antes de cualquier efecto, en el contrato (`reasonText`: NFC, sin espacios a los lados, de 1 a 500 caracteres, sin caracteres de control ni sustitutos sueltos) y otra vez en el canal, para los llamantes que no pasan por HTTP. Lo que Postgres o el hash de la auditoría rechazarían no llega nunca a borrar un factor.
- Desbloquear vuelve a `active`, pone a cero los fallos y registra el evento en una transacción. Después se quita el ban en Auth, en el momento y por el job `identity.sync_ban`. Borrar los factores (`admin.mfa.deleteFactor`) primero revoca todas las sesiones de Mezq (confirmado); después borra los factores en Auth y registra el número borrado. El siguiente login pide enrolar de nuevo.
- El desbloqueo por un administrador de la organización usa el mismo canal (`unlockAccount(actor, userId, reason)`) y se compone en T08. Los grants por columna de `mezq_operator` sobre `identity.users` llegarán con la consola del operador (T08), que es su primer consumidor.

## IDN-D11. Canales

- Para `http`: `login`, `enrollTotp`, `verifyTotp`, `resolveSession`, `logout`, `requestRecovery`, `confirmRecovery`, `changePassword`, `unlockAccount`, `resetMfa`, `isOperator` y `jobHandlers`.
- Para `organizations` (T08): `provisionUser` y `unlockAccount`.
- Para E5: `verifyCredentials(userId, password, code, ctx)`. Comprueba contraseña y TOTP en una sesión de Supabase que se cierra antes de volver, con el lease de la cuenta y el mismo bloqueo que el login, y registra `identity.reauth.failed` en cada fallo.
- Eventos de acceso (stream `platform`): `identity.user.created`, `identity.login.succeeded`, `identity.login.failed` (con `stage` y, si el correo no tiene cuenta, `email_hash` sin actor), `identity.mfa.enrolled`, `identity.mfa.reset`, `identity.session.logged_out`, `identity.session.expired`, `identity.account.locked`, `identity.account.unlocked`, `identity.password.recovery_requested`, `identity.password.reset`, `identity.password.changed` e `identity.reauth.failed`.
## IDN-D12. Lease de cuenta con fencing y generación de credenciales

- Toda operación que comprueba un secreto o cambia credenciales o MFA de una cuenta toma antes el lease de la cuenta: login con contraseña, verificación TOTP, reautenticación, confirmación de recuperación, enrolamiento, reset de MFA y cambio de contraseña.
- **Tomar el lease** es una sola sentencia: `update identity.users set lease_token = <nuevo>, lease_until = clock_timestamp() + ttl where id = … and (lease_until is null or lease_until < clock_timestamp())`. No deja ningún bloqueo de fila durante las llamadas a Auth. El TTL se calcula como el número máximo de llamadas a Auth de la operación por el timeout del cliente (10 s), más 5 s de margen: 1 llamada en el login, 3 en la verificación TOTP, 4 en la reautenticación y la recuperación, 5 en el cambio de contraseña, y el número máximo de factores (10) más 2 en el enrolamiento o más 1 en el reset.
- **Cerrar la operación.** El resultado se aplica en una transacción que bloquea la fila del usuario y exige que `lease_token` siga siendo el propio y que `credential_generation` siga siendo la leída al tomar el lease. Ese resultado puede ser contar un fallo, bloquear al quinto, poner a cero, crear o activar una sesión, o revocar antes de cambiar la contraseña. Si cualquiera de las dos cosas cambió, no se aplica nada y la respuesta es genérica (fencing). El lease se libera al terminar; si la operación muere, caduca y no deja ningún contador inflado.
- **Cuenta ocupada.** Si la cuenta ya tiene un lease vigente, el login responde la negativa genérica con el mismo suelo de tiempo y la cuenta en el throttle; el resto de operaciones responden 409 (`conflict`).
- **Generación de credenciales.** `credential_generation` sube en la misma transacción que revoca las sesiones: cambio de contraseña, recuperación, reset de MFA y bloqueo. Una operación que empezó antes, como un login en vuelo, ya no puede crear ni activar una sesión después.
- Enrolar borra los factores sin verificar que hayan quedado de intentos anteriores, y lo hace con el lease tomado, así que nunca coincide con la verificación de un factor nuevo ni con un reset.

## IDN-D13. Orden de los comandos frente a Auth

- Cada comando valida primero todo lo que necesitarán sus escrituras locales (motivo, datos del evento) y toma el lease. Después llama a Auth sin ningún bloqueo de fila ni cabeza de auditoría retenidos, y aplica el resultado en la transacción de cierre del lease. Los efectos que deben mantenerse (revocar sesiones y empezar una nueva generación) se confirman antes de pedir a Auth que cambie la contraseña o borre factores. El resultado remoto se registra después en su propia transacción. Un fallo de Auth nunca deshace lo ya confirmado, y cerrar una sesión de Supabase es best-effort.
- Las transacciones que tocan una cuenta bloquean primero la fila del usuario y después las sesiones y la cabeza de auditoría; el throttle va en sentencias aparte. Con ese orden único y con el lease no pueden interbloquearse (test concurrente de activación y bloqueo sobre Postgres real).
