# Despliegue en Railway

Cómo se despliega Mezq V1 (decisión [0001](../decisions/0001-platform-supabase-railway-eu.md)): un proyecto de Railway Pro en la región `EU West Metal` (Ámsterdam, identificador `europe-west4-drams3a`) con dos servicios en la red privada, y Supabase Pro en Frankfurt (`eu-central-1`) para Postgres, Auth y Storage. Esta guía describe la configuración versionada; todavía no hay nada creado en Railway ni en el Supabase alojado.

## Servicios

| Servicio | Configuración | Imagen | Exposición |
| --- | --- | --- | --- |
| `app` | `railway.json` (raíz, solo registro) | `Dockerfile` (raíz) | Dominio público; sirve la web y `/api` en el mismo origen |
| `clamav` | `infra/clamav/railway.json` (solo registro) | `infra/clamav/Dockerfile` | Sin dominio público; solo `clamav.railway.internal:3310` |

Los dos servicios salen del mismo repositorio y construyen con la raíz del repo como contexto, por eso los `COPY` usan rutas desde la raíz. El servicio de ClamAV debe llamarse exactamente `clamav` para que su nombre DNS privado sea `clamav.railway.internal`.

**La configuración se pone a mano en *Settings* de cada servicio.** Railway ha retirado *Config as Code*: un servicio nuevo ya no puede leer `railway.json`, y los que lo usaban dejan de hacerlo el 1 de enero de 2027 ([docs.railway.com/config-as-code](https://docs.railway.com/config-as-code), leído el 23-12-2026). `railway.json` e `infra/clamav/railway.json` quedan como registro de estos valores, y hay que cambiarlos a la vez que el panel. El sustituto, `.railway/railway.ts`, necesita la dependencia `railway`: es una decisión pendiente del propietario.

| Ajuste | `app` | `clamav` |
| --- | --- | --- |
| Builder y Dockerfile | `Dockerfile` | `infra/clamav/Dockerfile` |
| Watch paths | — | `infra/clamav/**` |
| Región y réplicas | `EU West Metal`, 1 | `EU West Metal`, 1 |
| Healthcheck | HTTP, `/api/health/ready`, 60 s | TCP, puerto 3310, 300 s |
| Liveness Checks (*Settings → Feature-flags*) | **desactivado** | desactivado |
| Restart policy y máximo de reinicios | `Always`, 10 | `Always`, 10 |
| Memoria | 3 GB (ver «Documentos») | 2 GB (ver «ClamAV») |
| Draining time | 30 s | — |
| Custom start command | el de «Certificado de la base de datos» | — (el de la imagen) |
| Autodeploy | desactivado (ver «Orden de una entrega») | desactivado |

**Liveness Checks desactivado en `app`.** Es un ajuste por servicio, en acceso anticipado, que sigue consultando el healthcheck después del despliegue y reinicia la réplica que deja de pasarlo ([changelog del 11-12-2026](https://railway.com/changelog/2026-12-11-railway-websites)). La readiness de `app` depende de la base: con la base caída, o con el pool ocupado, reiniciaría un proceso sano, cortando subidas y evaluaciones ya enviadas. Así la readiness decide el despliegue y no reinicia nada después. Comprobarlo en *Settings → Feature-flags* al crear el servicio, porque la [página de healthchecks](https://docs.railway.com/deployments/healthchecks) lo describe como general (leídos el 23-12-2026). En `clamav` no hace falta: el contenedor termina si clamd muere.

La restart policy actúa, entonces, solo cuando el proceso termina. `Always` lo reinicia sea cual sea su código de salida, y `On Failure` (la de Railway por defecto, con 10 reinicios) solo si no es 0. **Las dos se rinden al llegar al máximo de reinicios**, que se puede cambiar en los planes de pago: un servicio que lo agota se queda parado hasta desplegarlo de nuevo.

## Variables del servicio `app`

| Variable | Valor |
| --- | --- |
| `MEZQ_APP_DATABASE_URL` | Conexión del rol `mezq_app` (la usan las rutas y el worker de jobs) a través del pooler de Supabase en modo transacción (puerto 6543, usuario `mezq_app.<project-ref>`), con `sslmode=verify-full` (ver «Certificado de la base de datos»). Es el mismo modo con el que los tests de aislamiento pasan por el pooler local (54329). Obligatoria: sin ella el contenedor no arranca. |
| `MEZQ_OPERATOR_DATABASE_URL` | Conexión del rol `mezq_operator` por el mismo pooler (usuario `mezq_operator.<project-ref>`), con los mismos parámetros de TLS. La usan solo las lecturas de la consola del operador, con grants por columna ([ORG-D8](../decisions/organizations.md)). Obligatoria: sin ella el contenedor no arranca. |
| `MEZQ_DATABASE_CA` | El certificado raíz de Supabase, entero. Solo lo lee el comando de arranque (ver «Certificado de la base de datos»). |
| `PORT` | La inyecta Railway. No se fija a mano. |
| `MEZQ_PUBLIC_ORIGIN` | Origen público de Mezq (`https://…`), o varios separados por comas. Las peticiones que cambian estado deben venir de uno de ellos (CSRF, IDN-D9), y los enlaces de recuperación apuntan al primero. |
| `MEZQ_CLIENT_IP_HEADER` | `x-real-ip`: la cabecera con la IP del cliente que el borde de Railway sobrescribe. La usan las guardas de login y el reenvío a Auth (IDN-D1, IDN-D5). |
| `SUPABASE_URL` | URL del proyecto (`https://<project-ref>.supabase.co`). |
| `SUPABASE_SECRET_KEY` | Una clave secreta (`sb_secret_…`) del proyecto. Solo la usa el core `identity` y nunca se registra en logs. |
| `MEZQ_LOGIN_FLOOR_MS` | Duración mínima, en milisegundos enteros (0 a 10000), de una negativa del login, para que una respuesta sin llamar a Auth no sea más rápida que una con Auth. Por defecto 400; con un valor no válido el servidor no arranca. **Pendiente (E7):** medir el p95 de Auth alojado (`/token` y MFA) y fijarlo por encima ([IDN-D5](../decisions/identity.md)). |
| `MEZQ_MAIL_FROM` | Remitente de los correos, en un dominio verificado en Scaleway Transactional Email. |
| `SCW_SECRET_KEY`, `SCW_PROJECT_ID` | Credenciales de Scaleway Transactional Email (decisión 0009). |
| `MEZQ_S3_ENDPOINT`, `MEZQ_S3_REGION` | Protocolo S3 de Supabase Storage: `https://<project-ref>.storage.supabase.co/storage/v1/s3` y la región del proyecto (`eu-central-1`). Ver «Documentos». |
| `MEZQ_S3_ACCESS_KEY_ID`, `MEZQ_S3_SECRET_ACCESS_KEY` | Claves S3 dedicadas del proyecto (*Storage → S3 Connection → New access key*). Solo las usa el servidor; nunca se registran en logs. |
| `MEZQ_CLAMD_HOST`, `MEZQ_CLAMD_PORT` | `clamav.railway.internal` y `3310`: el servicio `clamav` por la red privada. |
| `OPENROUTER_API_KEY` | Clave de OpenRouter del despliegue (ver «IA»). Opcional mientras el propietario no la tenga: sin ella el servidor arranca, extrae los documentos y su indexación queda `indexing_unavailable` ([DOC-D9](../decisions/documents.md)). |
| `MEZQ_DEFAULT_ORG_AI_BUDGET_USD` | Presupuesto mensual de IA con el que nace cada organización, en USD con hasta dos decimales. Opcional: por defecto 50 ([AI-D4](../decisions/ai.md)). Con un valor no válido el servidor no arranca. |

`NODE_ENV=production` va en la imagen. En producción el servidor se niega a arrancar si falta `MEZQ_APP_DATABASE_URL`, cualquiera de las variables anteriores (salvo las marcadas como opcionales) o el build de la web, para que un despliegue mal construido falle en el health check y no llegue a recibir tráfico. No hay ficheros `.env` en la imagen: `.dockerignore` los excluye y las variables se definen solo en Railway.

Las contraseñas de `mezq_app` y `mezq_operator` en el proyecto alojado se fijan con `alter role` desde el SQL editor de Supabase; los valores de `.env.example` son solo locales.

## Certificado de la base de datos

Supabase acepta conexiones sin cifrar mientras no se le diga lo contrario, y `pg` conecta en claro, sin aviso, si la URL no pide otra cosa. Por eso en producción el servidor se niega a arrancar, y los comandos del propietario a conectar, con una URL que salga del equipo sin `sslmode=verify-full`. Supabase firma el certificado de la base y del pooler con su propia autoridad, que ningún sistema trae, así que hay que dársela:

1. Descargar el certificado raíz en el panel del proyecto: *Database → Settings → SSL Configuration → Download certificate*. No se versiona. Apuntar su caducidad y su huella: `openssl x509 -in <fichero> -noout -subject -enddate -fingerprint -sha256`.
2. En el servicio `app`, guardar el contenido del fichero, entero, en la variable `MEZQ_DATABASE_CA`, y fijar este *Custom start command*, que lo escribe donde lo leen las URL y deja a `node` como proceso principal, de modo que la parada ordenada sigue funcionando:

   ```sh
   /bin/sh -c 'printf "%s\n" "$MEZQ_DATABASE_CA" > /tmp/supabase-ca.crt && exec node src/main.ts'
   ```

   No se monta con un volumen: Railway no solapa despliegues en un servicio con volumen, así que cada entrega tendría un corte.
3. Terminar las dos URL en `?sslmode=verify-full&sslrootcert=/tmp/supabase-ca.crt`:

   ```
   postgresql://mezq_app.<project-ref>:<contraseña>@<host del pooler>:6543/postgres?sslmode=verify-full&sslrootcert=/tmp/supabase-ca.crt
   ```

   En el equipo del responsable, `sslrootcert` es la ruta local del mismo fichero, también para `MEZQ_AUDIT_VERIFY_DATABASE_URL`, `MEZQ_AI_OPS_DATABASE_URL` y `MEZQ_GRANT_OPERATOR_DATABASE_URL`.
4. Activar *Enforce SSL on incoming connections* en esa misma página. Corta las conexiones abiertas del pooler: hacerlo antes de abrir el servicio.

Comprobado en local el 23-12-2026 con la imagen de producción, ese comando de arranque y un servidor de prueba con TLS y una autoridad propia: conecta y sirve, se detiene con código 0, y con otra autoridad no conecta y la readiness queda en 503. Falta probarlo contra el pooler alojado.

## Rol y límites de la base de datos

- **Rol.** Con el usuario `postgres` en lugar de `mezq_app` todo parecería funcionar, pero las lecturas que solo filtra la RLS devolverían datos de todas las organizaciones. En producción cada pool comprueba su rol en su primera conexión válida, antes de entregarla a nadie. Uno equivocado detiene el arranque con `MEZQ_APP_DATABASE_URL must connect as mezq_app…` (o la del operador). Si la base no responde al arrancar, el servidor arranca igual, con la readiness en 503, y lo comprueba en cuanto vuelve.
- **Límites.** La migración `kernel__role_limits` fija en los dos roles `lock_timeout` a 10 s e `idle_in_transaction_session_timeout` a 60 s. Son ajustes del rol, que se aplican al abrir la conexión, y en el proyecto alojado la abre el pooler. Hay que comprobar que llegan a través de él, con la URL de cada rol, tras la primera `db push` y antes de abrir el servicio:

  ```sh
  psql "$MEZQ_APP_DATABASE_URL" -c "select current_user, current_setting('lock_timeout'), current_setting('idle_in_transaction_session_timeout')"
  # mezq_app | 10s | 1min
  ```

  `current_user` tiene que salir sin el sufijo del proyecto, porque el servidor compara ese nombre. Si los límites salen a `0`, el pooler está reutilizando conexiones anteriores a la migración: repetir la consulta cuando se renueven. Si siguen a `0`, no abrir el servicio: una sola transacción detenida volvería a bloquear todos los logins.

## IA (OpenRouter UE)

La pasarela de IA ([decisión 0006](../decisions/0006-ai-openrouter-eu-guardrails.md), [AI-D1 a AI-D8](../decisions/ai.md)) llama solo a `https://eu.openrouter.ai/api/v1` con la clave `OPENROUTER_API_KEY` del plan Business. El servidor la usa para los vectores de los documentos (DOC-D9): sin ella, las versiones se extraen y su indexación falla de forma visible como `indexing_unavailable`; al definirla, «Reintentar» las indexa. Antes del primer uso real:

1. Crear en OpenRouter el Guardrail de `apps/server/src/cores/ai/guardrail.json`, con el límite mensual en USD que decida el propietario, y asignarle la clave del despliegue.
2. Comprobarlo desde el equipo del propietario, con una clave de gestión que nunca va al servidor:

   ```sh
   OPENROUTER_MANAGEMENT_KEY=… MEZQ_OPENROUTER_GUARDRAIL_ID=… MEZQ_OPENROUTER_KEY_HASH=… pnpm ai:guardrail:verify
   ```

   Sale con 0 si coincide y con 1 si algo difiere (imprime solo los nombres de los campos). Repetirlo tras cualquier cambio del Guardrail o de los perfiles.
3. Con la autorización del propietario, `OPENROUTER_API_KEY=… pnpm ai:smoke --record` sobre el stack local: una llamada real por perfil con textos sintéticos, primero la de generación y después la de embeddings. Gasta como mucho unos 0,19 USD (los 16 384 tokens de salida que admite la generación son 0,18; una respuesta corta cuesta mucho menos) y el presupuesto local que fija es de 0,30. Confirma, lo primero, que el endpoint de generación acepta el esquema JSON estricto de las evaluaciones (AI-D2: hoy no hay garantía, y si no lo acepta la llamada acaba en `refused` y ninguna evaluación funcionará); después, que la ruta (proveedor, modelo y región) se verifica y que los vectores salen con 1024 dimensiones, y graba las respuestas como fixture de los tests. Si la ruta de los embeddings no se puede verificar (AI-D2), toda indexación quedará `indexing_unavailable` hasta decidir otra forma de verificarla.
4. Con la misma autorización, `OPENROUTER_API_KEY=<clave de medición> pnpm knowledge:benchmark --live` (sin base de datos): recall de cada modelo candidato de embeddings con textos sintéticos ([KNW-D6](../decisions/knowledge.md)). La clave del despliegue no sirve: su Guardrail solo admite los modelos de los perfiles; hace falta una clave aparte, con ZDR y región UE, que no va al servidor. Antes, confirmar en openrouter.ai los endpoints y nombres de proveedor de los candidatos que fija el script.

Cada organización necesita un presupuesto mensual en `ai.budgets` (`setMonthlyBudget`, AI-D4); sin él, sus llamadas se niegan antes de enviar nada. La creación de la organización fija el valor por defecto (`MEZQ_DEFAULT_ORG_AI_BUDGET_USD`, 50 USD si no se define) en la misma transacción, y queda auditado. Después lo cambia el operador desde su consola, con motivo; la administración de la organización ve el consumo del mes en «Uso de IA». Las organizaciones creadas antes de desplegar T12 no tienen fila: el operador les fija el presupuesto desde la consola.

En local, tras cambiar un perfil que la base ya había registrado, `pnpm db:reset` (AI-D1); en un entorno desplegado un perfil cambiado lleva siempre un id nuevo.

Aviso operativo hasta la conciliación de E4: `MEZQ_AI_OPS_DATABASE_URL=… pnpm ai:stale-calls` (conexión del propietario de las migraciones; `--local` para el stack local) dice qué base ha leído, lista las reservas que siguen `dispatched` más de una hora y sale con 1 si hay alguna. Cada una cuenta su peor caso en el presupuesto del mes de su organización.

## Documentos

La biblioteca ([decisión 0005](../decisions/0005-upload-quarantine-clamav.md), [DOC-D1 a DOC-D8](../decisions/documents.md)) guarda los ficheros en dos buckets privados de Supabase Storage: `quarantine` (subidas aún sin analizar) y `documents` (versiones limpias). El corpus regulatorio ([CRP-D3](../decisions/corpus.md)) usa los suyos con el mismo pipeline: `corpus-quarantine` y `corpus`. Los informes PDF de las revisiones QA aprobadas ([EXP-D5](../decisions/exports.md)) van en `exports`, con las mismas claves S3. El navegador nunca habla con Storage: subidas y descargas pasan por el servidor con las claves S3 de arriba. La carga del corpus está en [corpus.md](corpus.md).

Antes del primer despliegue con documentos:

1. Crear los buckets tal como los declara `supabase/config.jsonc` (`quarantine`, `documents`, `corpus-quarantine` y `corpus`, privados y con `file_size_limit` de 50 MiB, y `exports`, privado y con 25 MiB), con el proyecto enlazado: `supabase seed buckets --remote`, o a mano desde *Storage → New bucket* con esos mismos valores. Los límites son además reglas de la aplicación, porque el protocolo S3 no aplica el límite global de tamaño: la subida cuenta sus bytes y el render de un informe se niega a pasar de 25 MiB. Sin el bucket `exports`, los informes se quedan en `failed` con `storage_unavailable` y «Reintentar» los genera una vez creado.
2. Crear las claves S3 dedicadas y definir las seis variables `MEZQ_S3_*` y `MEZQ_CLAMD_*` del servicio `app`. Van juntas: con una parte definida el servidor no arranca.
3. Confirmar que el servicio `clamav` responde por la red privada antes de abrir la subida a usuarios.

Una versión limpia sigue sola por la extracción y la indexación ([DOC-D9](../decisions/documents.md)). La extracción corre en un proceso hijo con un techo de memoria de 1,5 GiB (`prlimit`, de util-linux, que trae la imagen base; [KNW-D3](../decisions/knowledge.md)), y la comprobación estructural de cada subida ([DOC-D8](../decisions/documents.md)) en otro con el mismo techo. La migración `knowledge__core` usa pgvector (`vector` en `extensions`) con un índice HNSW: confirmar su versión antes de desplegar, como dice la decisión 0014.

**Memoria del servicio `app`: 3 GB.** La extracción y la comprobación, de la biblioteca o del corpus, y el render de un informe ([EXP-D1](../decisions/exports.md)) nunca coinciden en una instancia: van en el mismo carril de jobs, que ejecuta uno cada vez ([0004](../decisions/0004-jobs-table-skip-locked.md)). Cualquiera de los tres puede coincidir con el proceso hijo de una evaluación ([EVL-D2](../decisions/evaluations.md)), que va en su propio carril. El tercer carril, el de los correos, no arranca procesos. Suma del peor caso:

| Proceso | MiB |
|---|---|
| Servidor (máximo medido en el E2E) | 358 |
| Servidor, de más al recuperar para una evaluación (medido) | 30 |
| Hijo de la extracción o de la comprobación (su techo, no una medida); el del render de un informe pide menos (305 medidos, techo de 1 024) | 1 536 |
| Hijo del contexto de una evaluación (máximo medido) | 236 |
| **Total** | **2 160** |

El hijo del contexto puede llegar por su techo a unos 520 MiB (`--data` de 1 024, de los que Node reserva sin usar unos 500), y el total, a unos 2 450. Con menos memoria, el sistema puede matar un proceso cuando coinciden.

## Primer operador

Tras aplicar las migraciones, desde el equipo del responsable y con la conexión del propietario de las migraciones (nunca con la de la app). La URL lleva `sslmode=verify-full` y `sslrootcert`, como las del servidor. Las tres variables van juntas y del mismo proyecto; con una mezcla, o con una cuenta que ya es miembro de una organización, el comando se niega:

```sh
MEZQ_GRANT_OPERATOR_DATABASE_URL=… SUPABASE_URL=… SUPABASE_SECRET_KEY=… \
  pnpm ops:grant-operator --email <correo> --name "<nombre>" --locale es
```

Si el correo no tiene cuenta, se crea y el servidor desplegado envía el correo de recuperación para elegir la contraseña; en el primer login llega el enlace para enrolar TOTP ([IDN-D16](../decisions/identity.md)). El alta queda en la auditoría (`identity.operator.granted`). Conviene tener siempre dos operadores. A uno bloqueado no lo desbloquea la consola, sino el comando `ops:unlock-account` de abajo.

## Cuentas: retirar, desactivar y desbloquear

Con la misma conexión del propietario de las migraciones, sin las variables de Auth ([IDN-D20](../decisions/identity.md)). El motivo es obligatorio, de una línea, y queda en la auditoría de la plataforma: tiene que decir quién lo pidió y cómo se comprobó, porque el evento no lleva el nombre de quien ejecuta el comando.

```sh
export MEZQ_GRANT_OPERATOR_DATABASE_URL=…
pnpm ops:revoke-operator    --email <correo> --reason "<motivo>"   # deja de ser operador
pnpm ops:deactivate-account --email <correo> --reason "<motivo>"   # la cuenta no vuelve a entrar
pnpm ops:unlock-account     --email <correo> --reason "<motivo>"   # bloqueada y sin organización
```

La primera línea dice sobre qué base actúan y la segunda, el resultado con el id de la cuenta. Salen con 0 si está hecho o ya lo estaba, y con 2 si se niegan o fallan.

- Un operador que deja la empresa: primero `ops:revoke-operator` y después `ops:deactivate-account`. Los dos cierran sus sesiones y revocan las invitaciones pendientes que envió, que dejan de servir en el acto aunque el comando se corte.
- `ops:revoke-operator` con el correo de alguien que no es operador se niega y no toca nada.
- El último operador no se retira sin `--allow-last`: la consola se queda sin nadie hasta el siguiente `ops:grant-operator`.
- Desactivar no tiene vuelta: ningún comando reactiva una cuenta.
- **Relevo del último administrador.** `ops:deactivate-account` se niega si una organización se queda sin nadie que pueda entrar a administrarla, y dice cuáles (`organizations=<ids>`). Lo normal es el relevo antes: esa persona, u otra con administración, invita a quien la sustituye desde «Invitaciones», y cuando ha entrado se repite el comando. Si ya no es posible (la cuenta está comprometida o la persona no colabora), `--allow-last-admin` la desactiva igual y la organización queda esperando administración (`organizations_awaiting_admin=<ids>`): su equipo QA sigue trabajando y un operador invita a otro administrador desde la consola. Si queda otro administrador con la cuenta bloqueada, la organización sigue activa y basta con desbloquearlo.
- `ops:unlock-account` se niega con un miembro activo de una organización: lo desbloquea su administración o la consola del operador.
- El ban en Auth lo aplica el servidor en marcha, por un job. Con el servidor parado, la cuenta tampoco entra: Mezq comprueba su propio estado.

## Ajustes de Supabase Auth en el proyecto alojado

`supabase/config.jsonc` solo configura el stack local. En el proyecto alojado hay que fijar a mano (Dashboard o Management API) lo que el core `identity` da por supuesto ([decisiones](../decisions/identity.md)):

- **El proyecto de Auth es solo de Mezq.** Un usuario de Auth que Mezq no conoce se toma por el resto de un alta cortada: la siguiente alta con ese correo se lo queda, con otra contraseña y sin factores ([IDN-D2](../decisions/identity.md)). No crear usuarios a mano ni compartir el proyecto con otra aplicación.
- Registro abierto desactivado y TOTP activado para enrolar y verificar.
- Longitud mínima de contraseña: 12 (IDN-D6).
- Protección de contraseñas filtradas activada (plan Pro). Hay que verificar si `admin.createUser` la aplica (IDN-D6, pendiente).
- **Reenvío de IP** (*Authentication → Rate Limits → Enable IP address forwarding*, o `security_sb_forwarded_for_enabled: true`). Sin él, todos los usuarios comparten los límites por IP de Auth, porque todas las llamadas salen de Railway; los retos de MFA, por ejemplo, tienen un límite fijo de 15 por minuto (IDN-D1).
- Una clave secreta (`sb_secret_…`) para `SUPABASE_SECRET_KEY`. El reenvío de IP no funciona con las claves `anon` ni `service_role` antiguas.
- **La clave publicable (y la `anon`) no se publica ni se configura en ningún cliente.** Mezq da por hecho que nadie habla directamente con Supabase Auth: con esa clave y una contraseña se podría enrolar un factor TOTP saltándose la prueba del buzón ([IDN-D14](../decisions/identity.md)) y el resto de controles del servidor.

## Orden de una entrega

Railway despliega solo cada commit de la rama conectada, sin esperar a la CI ni a las migraciones. Un PR con una migración se desplegaría contra la base sin migrar: la readiness (`select 1`) pasa, la versión nueva sustituye a la anterior y fallan las rutas y los jobs que usan los objetos nuevos. Por eso el autodeploy va **desactivado** en los dos servicios (*Settings → Source → Disable*), y cada entrega sigue este orden:

1. Fusionar el PR y esperar la CI en verde de ese commit en `main`.
2. Con ese mismo commit en local, aplicar las migraciones (ver «Migraciones»).
3. Desplegar con *Deploy Latest Commit* (paleta de comandos, `Cmd/Ctrl+K`) en `app`, y en `clamav` solo si cambió `infra/clamav/**`. Ese comando toma el último commit de la rama: comprobar que sigue siendo el del paso 1.
4. Comprobar que el despliegue queda activo y que `GET /api/health/ready` responde 200.

La alternativa es dejar el autodeploy con *Wait for CI* activado, que espera a los workflows del commit. No cubre las migraciones, así que obliga a aplicarlas **antes** de fusionar, desde la rama del PR, cuando todavía no están en `main`. Se recomienda lo primero.

## Migraciones

Las migraciones no se aplican al arrancar la app. Son un paso previo, explícito, que se ejecuta desde el equipo del responsable antes de desplegar un cambio que las necesite:

```sh
supabase link --project-ref <project-ref>   # una vez por equipo
supabase db push --dry-run                  # revisar qué se aplicará
supabase db push
```

Una migración debe ser compatible con la versión de la app que sigue en marcha mientras se despliega la nueva, porque durante el solapamiento atienden las dos.

Con `identity__recovery_links`, los enlaces de recuperación enviados por la versión anterior dejan de servir al desplegar: quien tuviera uno recibe el aviso de enlace no válido y pide otro. Una recuperación pedida antes y que siga en cola al desplegar no envía ningún correo; se puede pedir otra en el acto. Las invitaciones pendientes siguen valiendo; las que envió la versión anterior dicen en la lista que no se sabe si el correo llegó, porque esa versión no lo anotaba.

Excepción: `20270104100000_reviews__signed_evidence` y `20270104100200_evaluations__result_hash` exigen datos que la versión anterior no escribe (el correo de quien firma y el hash del resultado), así que con ella en marcha fallarían las firmas y las evaluaciones en curso. No hay nada en producción; en un entorno en uso, quita el despliegue activo de `app` (*Remove*) entre los pasos 1 y 2 de «Orden de una entrega» y sigue con el 2 y el 3.

## Health checks

- `GET /api/health`: liveness. Responde 200 `{"status":"ok"}` mientras el proceso atiende peticiones; no consulta la base.
- `GET /api/health/ready`: readiness. Responde 200 si la base contesta a `select 1` en menos de 2 s a los dos roles, y 503 `{"status":"unavailable"}` si no, también mientras algún pool no haya comprobado su rol. No expone versiones ni detalles del error.

Railway usa la readiness para decidir si un despliegue nuevo recibe tráfico; si no pasa en 60 s, el despliegue anterior sigue activo. Después no la usa, con *Liveness Checks* desactivado (ver «Servicios»): si la base cae, la readiness da 503 y el proceso sigue en marcha hasta que vuelve. El healthcheck de `clamav` es TCP y solo decide su despliegue.

## Parada ordenada

Al redesplegar, Railway envía SIGTERM al despliegue anterior y SIGKILL cuando acaba su *draining time* (30 s). El contenedor arranca `node` directamente, sin pnpm, para que la señal llegue al servidor (`apps/server/src/main.ts`):

1. Deja de aceptar conexiones y cierra las keep-alive ociosas. A la vez, el worker de cada carril de jobs deja de reclamar trabajo y avisa a su job en curso con la señal de aborto de su handler.
2. Espera hasta 20 s a las peticiones y a los jobs en curso. Las peticiones que sigan abiertas al vencer el límite se cortan. Si el handler del job sigue en marcha, se abandona y su job se libera (`kernel.jobs` vuelve a `queued` con `last_error_code = 'shutdown_timeout'`, sin gastar intento), así que otra instancia lo toma enseguida en vez de esperar a que caduque la lease. Su token deja de valer, de modo que nada de lo que escriba después ese handler llega a la base. Si el handler ya había terminado, su resultado (éxito o fallo) se escribe aunque se pase del límite; nunca se libera un job cuyo resultado se conoce. El log indica el desenlace con un código: `released`, `release_lost` (otro claim ya era dueño del job) o `release_failed` (la base no respondió; el job espera a que caduque su lease).
3. Cierra el pool de la base y sale con código 0. Si algo se queda colgado, sale con código 1 a los 25 s, antes del SIGKILL.

Un job que termina dentro del plazo se registra con normalidad; uno cuyo handler lanza al recibir la señal también vuelve a la cola sin gastar intento (código `shutdown`).

Un handler abandonado no se puede detener: puede seguir vivo hasta que el proceso sale, mientras otra instancia ejecuta el mismo job. Por eso los efectos externos de cada handler (Storage, correo, llamadas al modelo) tienen que ser idempotentes, con el identificador del job o del sujeto como clave, y ningún handler puede dar por hecho que su resultado quedará registrado.

## ClamAV

Imagen oficial `clamav/clamav` fijada por versión y digest en `infra/clamav/Dockerfile`, con un `clamd.conf` propio: TCP en el puerto 3310 sobre IPv4 e IPv6 (la DNS privada de Railway devuelve IPv6, y también IPv4 en los entornos creados desde octubre de 2025), logs a stderr sin registrar los resultados limpios, y `ConcurrentDatabaseReload no` para no tener dos bases de firmas en memoria durante una recarga. Freshclam, incluido en la imagen, actualiza las firmas en segundo plano.

**Si clamd muere, el contenedor termina.** El `/init` de la imagen lo deja en segundo plano y se queda esperando para siempre, así que un clamd matado por memoria o por un fichero hostil dejaba el contenedor «en marcha» y todos los análisis fallando hasta que alguien lo viera. El `Dockerfile` cambia esa línea de `/init`: al terminar clamd, también durante el arranque, el contenedor sale con código 143 y Railway lo reinicia. El resto de `/init` no cambia, freshclam incluido. Si una versión nueva de la imagen trae otra línea, el build falla. Comprobado con la imagen real (1.5.5): `kill -9` de clamd termina el contenedor en 2 s; con la imagen sin cambiar seguía en marcha.

El `clamd.conf` (decisión 0014) convierte en detección mucho de lo que clamd se saltaría (`AlertExceedsMax`, `AlertEncrypted`, `AlertOLE2Macros`), y sus límites (`StreamMaxLength` y `MaxFileSize` de 100 MiB, entre otros) quedan por encima de la subida de 50 MiB, que debe seguir por debajo de ambos. No falla cerrado en todo, comprobado con 1.5.5: un miembro de archivo mayor que `MaxFileSize` se recorta y se analiza solo su principio sin aviso, y un PDF cifrado con contraseña de usuario vacía no se marca. Por eso la app no se fía solo de ClamAV: el cliente (`kernel/scan.ts`) solo acepta un `OK` tras enviar el contenido entero, el lector ZIP (`kernel/files.ts`) rechaza entradas por encima de `MaxFileSize` y partes de tipos no admitidos, y verifica a su vez los OOXML anidados, y la comprobación estructural del kernel (`kernel/inspect.ts`, que usan `documents` y `corpus`) revisa PDF y DOCX.

`pnpm test:db` arranca la imagen oficial del `FROM` con este `clamd.conf` (sin freshclam, en un puerto de loopback que elige Docker) y comprueba EICAR, cifrado, anidamiento y el corte por tamaño; cualquier cambio de la configuración pasa por esos tests. No construye el `Dockerfile`, así que el cambio de `/init` no lo cubre ningún test: se comprueba a mano, como arriba, al actualizar la imagen. Cada ejecución crea su propio contenedor (`mezq-clamd-test-<id>`, etiqueta `mezq.clamd-test`) y solo borra ese; `pnpm test:e2e` usa el mismo arranque. Si un SIGKILL deja uno, sin ninguna otra ejecución en marcha, `docker rm -f $(docker ps -aq --filter label=mezq.clamd-test)` los limpia.

Medido en local con la imagen fijada: unos 955 MiB estables y un pico de 1,6 GiB durante la primera actualización de firmas. El servicio necesita por tanto un límite de memoria de 2 GB; si el pico se acerca a ese límite tras una actualización de ClamAV, hay que escalarlo antes de desplegar.

Sin volumen, cada arranque parte de las firmas que trae la imagen y freshclam descarga solo el diferencial del día. Si los reinicios se vuelven frecuentes, conviene montar un volumen en `/var/lib/clamav` para no repetir descargas.

Para actualizar ClamAV:

1. Elegir el tag nuevo en Docker Hub (por ejemplo `1.5.6`) y obtener su digest.
2. Cambiar `FROM` en `infra/clamav/Dockerfile`.
3. Probarlo en local como se indica abajo, incluida la memoria.

## Verificación local

Con el Supabase local en marcha (`pnpm db:start`), `pnpm test:image` construye la imagen, la arranca en modo producción con las variables obligatorias (valores locales e inventados, en `scripts/image.mjs`), comprueba la readiness, la web y la API, ejecuta dentro la comprobación estructural de una subida (su proceso hijo necesita `prlimit`), la detiene y exige que salga con código 0. Usa una base vacía propia, que borra al terminar, para que su worker no tome los jobs de la base local, y ningún correo sale del equipo.

ClamAV, con el mismo protocolo TCP que usará la app: `INSTREAM` recibe el contenido en trozos precedidos de su longitud (4 bytes, big-endian) y termina con un trozo de longitud cero. El fichero de prueba EICAR mide 68 bytes (`\x44`):

```sh
docker build -f infra/clamav/Dockerfile -t mezq-clamav .
docker run -d --rm --name mezq-clamav -p 127.0.0.1:3310:3310 mezq-clamav
# cuando `docker logs mezq-clamav` diga "socket found, clamd started":
printf 'zPING\0' | nc 127.0.0.1 3310                     # PONG
EICAR='X5O!P%@AP[4\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*'
printf 'zINSTREAM\0\0\0\0\x44%s\0\0\0\0' "$EICAR" | nc 127.0.0.1 3310   # stream: Eicar-Test-Signature FOUND
printf 'zINSTREAM\0\0\0\0\x05hello\0\0\0\0' | nc 127.0.0.1 3310       # stream: OK
docker stop mezq-clamav
```

Verificado el 17-12-2026 con la imagen fijada (`clamav/clamav:1.5.5`), bash y ncat 7.92: `PONG`, EICAR detectado y el contenido limpio, `OK`. Esto solo prueba que el servicio arranca y escanea; el cliente de la app (`apps/server/src/kernel/scan.ts`) se prueba en `pnpm test:db`.

## CI

`.github/workflows/ci.yml` tiene un único job sin secretos y con permiso `contents: read`. Se dispara al abrir, reabrir o marcar como listo un PR, con cada commit nuevo de un PR que no sea borrador y con cada push a `main`. Instala con `pnpm install --frozen-lockfile`, arranca el Supabase local con la CLI 3.6.0 y ejecuta `pnpm check`, `pnpm test:image` y, con el Chromium de Playwright, `pnpm test:e2e`. Las acciones van fijadas por SHA; para actualizarlas hay que cambiar el SHA y el comentario con la versión a la vez.
