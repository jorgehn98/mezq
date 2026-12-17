# Decisiones del core `identity`

Log del core `identity` (nivel 2, decisión 0012). Desarrolla la decisión 0013 y el diseño de la etapa E1. El código cita estas entradas por su número. Las verificaciones se hicieron el 2026-12-17 contra el stack local de la CLI 3.6.0 (GoTrue v2.199.0) y `@supabase/supabase-js` 2.120.1.

## IDN-D1. Límites de tasa de Supabase Auth detrás del servidor

- **Verificado en el código de GoTrue v2.199.0** (`internal/api/middleware.go`, `internal/sbff`): los límites por IP usan la IP de `Sb-Forwarded-For` si el proyecto tiene activado `security_sb_forwarded_for_enabled`; si no, la cabecera de límite que configura la plataforma. En Supabase alojado, sin reenvío, todas las llamadas de Mezq contarían como la IP de Railway. Los retos y verificaciones de MFA tienen un límite fijo de 15 por minuto y por IP.
- **En local no hay límites por IP**: la CLI no configura `GOTRUE_RATE_LIMIT_HEADER` ni el reenvío, así que este comportamiento no se puede reproducir en los tests.
- **Decisión.** Mezq llama a Auth con la clave secreta (`sb_secret_…`, requisito del reenvío) y envía `sb-forwarded-for` con la IP del cliente. Esa IP sale de `X-Real-IP`, que el borde de Railway sobrescribe (`MEZQ_CLIENT_IP_HEADER`); sin la cabecera configurada se usa la dirección del socket. En el proyecto alojado hay que activar «Enable IP address forwarding» ([guía de despliegue](../guides/deploy.md)).
- La protección principal contra fuerza bruta son las guardas propias (IDN-D5): una cuenta bloqueada o una dirección desconocida no llegan a Auth.
- **Pendiente (E7):** comprobar en el proyecto alojado que los límites cuentan por la IP reenviada.

## IDN-D2. Usuarios

- `identity.users.id` es `auth.users.id`, con clave foránea `on delete restrict`. Verificado: `postgres` tiene `REFERENCES` sobre `auth.users`, y con una fila en `identity.users` el borrado del usuario en Auth falla (`Database error deleting user`). El guardián lo admite porque `auth` es un esquema de la plataforma.
- El correo se guarda en minúsculas y sin espacios en una columna `text` única, en lugar de `citext`. Supabase Auth ya guarda los correos así (verificado: crear el mismo correo en mayúsculas da `email_exists`). Así no hay que crear la extensión en un esquema de la plataforma, que el guardián vivo prohíbe (`live-unowned-object`).
- `provisionUser` crea primero el usuario en Auth, tras comprobar la política de contraseñas, y después la fila. Si la fila no se puede escribir, borra el usuario de Auth. Lo usa la aceptación de invitaciones (T08).

## IDN-D3. Tablas fuera de RLS

- `identity.sessions` y `identity.login_guards` quedan fuera de RLS, como prevé la decisión 0013: se buscan por hash antes de conocer al usuario y solo guardan hashes, estados, contadores y fechas.
- `identity.users` también queda fuera. El login, el bloqueo, la recuperación y el operador buscan usuarios por correo o por el id de otro usuario antes de que exista un ámbito de usuario. Además, `organizations` (nivel 3) tendrá que listar miembros por id. Una política sobre `app.user_id` solo dejaría ver la fila propia. La tabla guarda metadatos de perfil (correo, nombre, idioma, estado), nunca contenido de clientes, y solo la toca este core. **Pendiente de confirmar por el propietario:** 0013 no la incluía en la lista de excepciones.
- `identity.totp_uses` e `identity.platform_operators` sí tienen RLS (`user_id = app.user_id`), porque siempre se consultan para un usuario conocido dentro de `withUser`.

## IDN-D4. Sesión

- Cookie `__Host-mezq_sid` (`Secure; HttpOnly; Path=/; SameSite=Lax`) con 256 bits aleatorios. En la base se guarda su SHA-256.
- Estados `mfa_enroll` y `mfa_verify` (10 minutos) y `active`. Al pasar a `active` se cierra la sesión pendiente (`rotated`) y se crea otra con un token nuevo, así que un token previo al login no sirve después.
- Una sesión pendiente necesita el access token aal1 de Supabase para el paso TOTP, en una petición posterior. Se guarda cifrado con AES-256-GCM y una clave derivada (HKDF) del token de la cookie, que la base no tiene. No se guarda nunca el token de refresco. Tras verificar el TOTP, Mezq comprueba el JWT nuevo con el JWKS del proyecto (ES256 en local; `aal2` y el mismo `sub`) y cierra esa sesión de Supabase.
- Una sesión activa caduca a los 15 minutos sin actividad y a las 12 horas de crearse. La caducidad se aplica en la siguiente petición, que la cierra (`idle` o `expired`) y registra `identity.session.expired`. Una petición con `x-mezq-poll: 1` responde con normalidad pero no cuenta como actividad.
- Cada petición comprueba también el estado del usuario. Una cuenta bloqueada o desactivada cierra la sesión (`revoked`). La membresía activa la comprobará `organizations` en sus rutas.
- `/api/*` exige una sesión `active`, salvo `/api/health` y `/api/auth/*`. Una sesión pendiente solo llega a las rutas de MFA; en las demás recibe 403.

## IDN-D5. Guardas y bloqueo

- Cada intento que comprueba un secreto (contraseña, TOTP, reautenticación o el TOTP de una recuperación) cuenta contra dos claves: la cuenta (SHA-256 del correo normalizado, exista o no la cuenta) y la IP.
- **Cuenta.** Fallos consecutivos, que solo se ponen a cero con un éxito completo o un desbloqueo. Desde el segundo fallo cada intento espera 1, 2 y 4 s (429 con `Retry-After`, sin llegar a Auth). El quinto fallo bloquea. Un correo sin cuenta con cinco fallos responde igual que una cuenta bloqueada.
- **IP.** Fallos con menos de 15 minutos entre uno y el siguiente. Los diez primeros son libres, porque una oficina comparte IP; después la espera se duplica desde 1 s hasta 15 minutos.
- La fila de la cuenta queda bloqueada (`for update`) durante todo el intento, así que los intentos sobre una cuenta van de uno en uno y el quinto fallo se cuenta una sola vez.
- **Bloquear** cambia el estado a `locked`, banea al usuario en Auth (`ban_duration: 876000h`; verificado que un usuario baneado no puede iniciar sesión), cierra todas sus sesiones de Mezq, encola el correo al usuario y registra `identity.account.locked`. El aviso a los administradores de sus organizaciones lo hará `organizations` (T08) al reaccionar a ese evento, porque `identity` no conoce las organizaciones.
- Una cuenta bloqueada, desactivada o desconocida no llega a Auth. Todas las negativas son genéricas (`invalid_credentials`) y tardan al menos 400 ms, para que la respuesta sin Auth no sea más rápida.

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
- `POST /api/auth/recovery/confirm` gasta el token (`verifyOtp`; verificado que un segundo uso da `otp_expired`). Después pide el TOTP si hay factor, que cuenta para el bloqueo. Auth exige además aal2 para cambiar la contraseña de un usuario con MFA (verificado: `insufficient_aal`). Por último, fija la contraseña, cierra todas las sesiones de Supabase (`global`) y de Mezq, y registra `identity.password.reset`. El token queda gastado aunque falle un paso posterior.
- El cambio de contraseña con sesión pide la contraseña actual y un TOTP (con las mismas guardas) y cierra todas las sesiones, también la actual.

## IDN-D9. CSRF

- Las peticiones a `/api/*` que pueden cambiar estado deben traer un `Origin` de la lista de orígenes de Mezq (`MEZQ_PUBLIC_ORIGIN`). Si traen `Sec-Fetch-Site`, debe ser `same-origin`. Además deben ser JSON; si no, se responde 415.
- No se usa `csrf()` de Hono. Solo revisa los tipos de contenido de formulario y acepta cualquiera de las dos cabeceras, así que con una API solo JSON no actuaría nunca. La comprobación propia es más estricta y cubre el mismo riesgo.

## IDN-D10. Operador y desbloqueo

- `POST /api/ops/identity/users/:id/unlock` y `…/mfa/reset` exigen una sesión activa de un usuario de `identity.platform_operators` y un motivo, que queda en la auditoría (`identity.account.unlocked`, `identity.mfa.reset`, con `actor_role = operator`).
- Desbloquear quita el ban en Auth, vuelve a `active` y pone a cero los fallos. Borrar el factor (`admin.mfa.deleteFactor`) cierra todas las sesiones, y el siguiente login pide enrolar de nuevo.
- El desbloqueo por un administrador de la organización usa el mismo canal (`unlockAccount(actor, userId, reason)`) y se compone en T08. Los grants por columna de `mezq_operator` sobre `identity.users` llegarán con la consola del operador (T08), que es su primer consumidor.

## IDN-D11. Canales

- Para `http`: `login`, `enrollTotp`, `verifyTotp`, `resolveSession`, `logout`, `requestRecovery`, `confirmRecovery`, `changePassword`, `unlockAccount`, `resetMfa`, `isOperator` y `jobHandlers`.
- Para `organizations` (T08): `provisionUser` y `unlockAccount`.
- Para E5: `verifyCredentials(userId, password, code, ctx)`. Comprueba contraseña y TOTP en una sesión de Supabase que se cierra antes de volver, con las mismas guardas y el mismo bloqueo que el login, y registra `identity.reauth.failed` en cada fallo.
- Eventos de acceso (stream `platform`): `identity.user.created`, `identity.login.succeeded`, `identity.login.failed` (con `stage` y, si el correo no tiene cuenta, `email_hash` sin actor), `identity.mfa.enrolled`, `identity.mfa.reset`, `identity.session.logged_out`, `identity.session.expired`, `identity.account.locked`, `identity.account.unlocked`, `identity.password.recovery_requested`, `identity.password.reset`, `identity.password.changed` e `identity.reauth.failed`.