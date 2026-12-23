# Despliegue en Railway

Cómo se despliega Mezq V1 (decisión [0001](../decisions/0001-platform-supabase-railway-eu.md)): un proyecto de Railway Pro en la región `EU West Metal` (Ámsterdam, identificador `europe-west4-drams3a`) con dos servicios en la red privada, y Supabase Pro en Frankfurt (`eu-central-1`) para Postgres, Auth y Storage. Esta guía describe la configuración versionada; todavía no hay nada creado en Railway ni en el Supabase alojado.

## Servicios

| Servicio | Configuración | Imagen | Exposición |
| --- | --- | --- | --- |
| `app` | `railway.json` (raíz) | `Dockerfile` (raíz) | Dominio público; sirve la web y `/api` en el mismo origen |
| `clamav` | `infra/clamav/railway.json` | `infra/clamav/Dockerfile` | Sin dominio público; solo `clamav.railway.internal:3310` |

Los dos servicios salen del mismo repositorio. En Railway, cada servicio se conecta al repo y en *Settings → Config-as-code* se indica la ruta de su fichero: `/railway.json` para `app` y `/infra/clamav/railway.json` para `clamav`. Ambos construyen con la raíz del repo como contexto, por eso los `COPY` usan rutas desde la raíz. La región va fijada en `multiRegionConfig` de cada fichero; si se cambia en el panel, el fichero vuelve a imponerla en el siguiente despliegue.

`clamav` solo se redespliega cuando cambia `infra/clamav/**` (`watchPatterns`). El servicio debe llamarse exactamente `clamav` para que su nombre DNS privado sea `clamav.railway.internal`.

## Variables del servicio `app`

| Variable | Valor |
| --- | --- |
| `MEZQ_APP_DATABASE_URL` | Conexión del rol `mezq_app` (la usan las rutas y el worker de jobs) a través del pooler de Supabase en modo transacción (puerto 6543, usuario `mezq_app.<project-ref>`). Es el mismo modo con el que los tests de aislamiento pasan por el pooler local (54329). Obligatoria: sin ella el contenedor no arranca. |
| `MEZQ_OPERATOR_DATABASE_URL` | Conexión del rol `mezq_operator` por el mismo pooler (usuario `mezq_operator.<project-ref>`). La usan solo las lecturas de la consola del operador, con grants por columna ([ORG-D8](../decisions/organizations.md)). Obligatoria: sin ella el contenedor no arranca. |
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

Aviso operativo hasta la conciliación de E4: `MEZQ_AI_OPS_DATABASE_URL=… pnpm ai:stale-calls` (conexión del propietario de las migraciones) lista las reservas que siguen `dispatched` más de una hora y sale con 1 si hay alguna. Cada una cuenta su peor caso en el presupuesto del mes de su organización.

## Documentos

La biblioteca ([decisión 0005](../decisions/0005-upload-quarantine-clamav.md), [DOC-D1 a DOC-D8](../decisions/documents.md)) guarda los ficheros en dos buckets privados de Supabase Storage: `quarantine` (subidas aún sin analizar) y `documents` (versiones limpias). El corpus regulatorio ([CRP-D3](../decisions/corpus.md)) usa los suyos con el mismo pipeline: `corpus-quarantine` y `corpus`. Los informes PDF de las revisiones QA aprobadas ([EXP-D5](../decisions/exports.md)) van en `exports`, con las mismas claves S3. El navegador nunca habla con Storage: subidas y descargas pasan por el servidor con las claves S3 de arriba. La carga del corpus está en [corpus.md](corpus.md).

Antes del primer despliegue con documentos:

1. Crear los buckets tal como los declara `supabase/config.jsonc` (`quarantine`, `documents`, `corpus-quarantine` y `corpus`, privados y con `file_size_limit` de 50 MiB, y `exports`, privado y con 25 MiB), con el proyecto enlazado: `supabase seed buckets --remote`, o a mano desde *Storage → New bucket* con esos mismos valores. Los límites son además reglas de la aplicación, porque el protocolo S3 no aplica el límite global de tamaño: la subida cuenta sus bytes y el render de un informe se niega a pasar de 25 MiB. Sin el bucket `exports`, los informes se quedan en `failed` con `storage_unavailable` y «Reintentar» los genera una vez creado.
2. Crear las claves S3 dedicadas y definir las seis variables `MEZQ_S3_*` y `MEZQ_CLAMD_*` del servicio `app`. Van juntas: con una parte definida el servidor no arranca.
3. Confirmar que el servicio `clamav` responde por la red privada antes de abrir la subida a usuarios.

Una versión limpia sigue sola por la extracción y la indexación ([DOC-D9](../decisions/documents.md)). La extracción corre en un proceso hijo con un techo de memoria de 1,5 GiB (`prlimit`, de util-linux, que trae la imagen base; [KNW-D3](../decisions/knowledge.md)), y la comprobación estructural de cada subida ([DOC-D8](../decisions/documents.md)) en otro con el mismo techo. La migración `knowledge__core` usa pgvector (`vector` en `extensions`) con un índice HNSW: confirmar su versión antes de desplegar, como dice la decisión 0014.

**Memoria del servicio `app`: 3 GB.** La extracción, la comprobación y el render de un informe ([EXP-D1](../decisions/exports.md)) nunca coinciden en una instancia, porque comparten un worker que ejecuta un job cada vez, pero cualquiera de los tres puede coincidir con el proceso hijo de una evaluación ([EVL-D2](../decisions/evaluations.md)), que va en otro worker. Suma del peor caso:

| Proceso | MiB |
|---|---|
| Servidor (máximo medido en el E2E) | 358 |
| Servidor, de más al recuperar para una evaluación (medido) | 30 |
| Hijo de la extracción o de la comprobación (su techo, no una medida); el del render de un informe pide menos (305 medidos, techo de 1 024) | 1 536 |
| Hijo del contexto de una evaluación (máximo medido) | 236 |
| **Total** | **2 160** |

El hijo del contexto puede llegar por su techo a unos 520 MiB (`--data` de 1 024, de los que Node reserva sin usar unos 500), y el total, a unos 2 450. Con menos memoria, el sistema puede matar un proceso cuando coinciden.

## Primer operador

Tras aplicar las migraciones, desde el equipo del responsable y con la conexión del propietario de las migraciones (nunca con la de la app). Las tres variables van juntas y del mismo proyecto; con una mezcla, o con una cuenta que ya es miembro de una organización, el comando se niega:

```sh
MEZQ_GRANT_OPERATOR_DATABASE_URL=… SUPABASE_URL=… SUPABASE_SECRET_KEY=… \
  pnpm ops:grant-operator --email <correo> --name "<nombre>" --locale es
```

Si el correo no tiene cuenta, se crea y el servidor desplegado envía el correo de recuperación para elegir la contraseña; en el primer login llega el enlace para enrolar TOTP ([IDN-D16](../decisions/identity.md)). El alta queda en la auditoría (`identity.operator.granted`).

## Ajustes de Supabase Auth en el proyecto alojado

`supabase/config.jsonc` solo configura el stack local. En el proyecto alojado hay que fijar a mano (Dashboard o Management API) lo que el core `identity` da por supuesto ([decisiones](../decisions/identity.md)):

- Registro abierto desactivado y TOTP activado para enrolar y verificar.
- Longitud mínima de contraseña: 12 (IDN-D6).
- Protección de contraseñas filtradas activada (plan Pro). Hay que verificar si `admin.createUser` la aplica (IDN-D6, pendiente).
- **Reenvío de IP** (*Authentication → Rate Limits → Enable IP address forwarding*, o `security_sb_forwarded_for_enabled: true`). Sin él, todos los usuarios comparten los límites por IP de Auth, porque todas las llamadas salen de Railway; los retos de MFA, por ejemplo, tienen un límite fijo de 15 por minuto (IDN-D1).
- Una clave secreta (`sb_secret_…`) para `SUPABASE_SECRET_KEY`. El reenvío de IP no funciona con las claves `anon` ni `service_role` antiguas.
- **La clave publicable (y la `anon`) no se publica ni se configura en ningún cliente.** Mezq da por hecho que nadie habla directamente con Supabase Auth: con esa clave y una contraseña se podría enrolar un factor TOTP saltándose la prueba del buzón ([IDN-D14](../decisions/identity.md)) y el resto de controles del servidor.

## Migraciones

Las migraciones no se aplican al arrancar la app. Son un paso previo, explícito, que se ejecuta desde el equipo del responsable antes de desplegar un cambio que las necesite:

```sh
supabase link --project-ref <project-ref>   # una vez por equipo
supabase db push --dry-run                  # revisar qué se aplicará
supabase db push
```

Una migración debe ser compatible con la versión de la app que sigue en marcha mientras se despliega la nueva, porque durante el solapamiento atienden las dos.

Excepción: `20270104100000_reviews__signed_evidence` y `20270104100200_evaluations__result_hash` exigen datos que la versión anterior no escribe (el correo de quien firma y el hash del resultado), así que con ella en marcha fallarían las firmas y las evaluaciones en curso. No hay nada en producción; en un entorno en uso, para la app antes de aplicarlas y arranca la versión nueva después.

## Health checks

- `GET /api/health`: liveness. Responde 200 `{"status":"ok"}` mientras el proceso atiende peticiones; no consulta la base.
- `GET /api/health/ready`: readiness. Responde 200 si la base contesta a `select 1` en menos de 2 s, y 503 `{"status":"unavailable"}` si no. No expone versiones ni detalles del error.

Railway usa la readiness (`healthcheckPath`) para decidir si un despliegue nuevo recibe tráfico; si no pasa en 60 s, el despliegue anterior sigue activo. Railway solo la consulta al desplegar, no de forma continua.

## Parada ordenada

Al redesplegar, Railway envía SIGTERM al despliegue anterior y SIGKILL `drainingSeconds` (30) después. El contenedor arranca `node` directamente, sin pnpm, para que la señal llegue al servidor (`apps/server/src/main.ts`):

1. Deja de aceptar conexiones y cierra las keep-alive ociosas. A la vez, el worker de jobs deja de reclamar trabajo y avisa al job en curso con la señal de aborto de su handler.
2. Espera hasta 20 s a las peticiones en curso y al job en curso. Las peticiones que sigan abiertas al vencer el límite se cortan. Si el handler del job sigue en marcha, se abandona y su job se libera (`kernel.jobs` vuelve a `queued` con `last_error_code = 'shutdown_timeout'`, sin gastar intento), así que otra instancia lo toma enseguida en vez de esperar a que caduque la lease. Su token deja de valer, de modo que nada de lo que escriba después ese handler llega a la base. Si el handler ya había terminado, su resultado (éxito o fallo) se escribe aunque se pase del límite; nunca se libera un job cuyo resultado se conoce. El log indica el desenlace con un código: `released`, `release_lost` (otro claim ya era dueño del job) o `release_failed` (la base no respondió; el job espera a que caduque su lease).
3. Cierra el pool de la base y sale con código 0. Si algo se queda colgado, sale con código 1 a los 25 s, antes del SIGKILL.

Un job que termina dentro del plazo se registra con normalidad; uno cuyo handler lanza al recibir la señal también vuelve a la cola sin gastar intento (código `shutdown`).

Un handler abandonado no se puede detener: puede seguir vivo hasta que el proceso sale, mientras otra instancia ejecuta el mismo job. Por eso los efectos externos de cada handler (Storage, correo, llamadas al modelo) tienen que ser idempotentes, con el identificador del job o del sujeto como clave, y ningún handler puede dar por hecho que su resultado quedará registrado.

## ClamAV

Imagen oficial `clamav/clamav` fijada por versión y digest en `infra/clamav/Dockerfile`, con un `clamd.conf` propio: TCP en el puerto 3310 sobre IPv4 e IPv6 (la DNS privada de Railway devuelve IPv6, y también IPv4 en los entornos creados desde octubre de 2025), logs a stderr sin registrar los resultados limpios, y `ConcurrentDatabaseReload no` para no tener dos bases de firmas en memoria durante una recarga. Freshclam, incluido en la imagen, actualiza las firmas en segundo plano.

El `clamd.conf` (decisión 0014) convierte en detección mucho de lo que clamd se saltaría (`AlertExceedsMax`, `AlertEncrypted`, `AlertOLE2Macros`), y sus límites (`StreamMaxLength` y `MaxFileSize` de 100 MiB, entre otros) quedan por encima de la subida de 50 MiB, que debe seguir por debajo de ambos. No falla cerrado en todo, comprobado con 1.5.5: un miembro de archivo mayor que `MaxFileSize` se recorta y se analiza solo su principio sin aviso, y un PDF cifrado con contraseña de usuario vacía no se marca. Por eso la app no se fía solo de ClamAV: el cliente (`kernel/scan.ts`) solo acepta un `OK` tras enviar el contenido entero, el lector ZIP (`kernel/files.ts`) rechaza entradas por encima de `MaxFileSize` y partes de tipos no admitidos, y verifica a su vez los OOXML anidados, y la comprobación estructural del kernel (`kernel/inspect.ts`, que usan `documents` y `corpus`) revisa PDF y DOCX.

`pnpm test:db` arranca esta misma imagen con este `clamd.conf` (sin freshclam, en un puerto de loopback que elige Docker) y comprueba EICAR, cifrado, anidamiento y el corte por tamaño; cualquier cambio de la configuración pasa por esos tests. Cada ejecución crea su propio contenedor (`mezq-clamd-test-<id>`, etiqueta `mezq.clamd-test`) y solo borra ese; si una ejecución se interrumpe y deja uno, sin ninguna otra en marcha, `docker rm -f $(docker ps -aq --filter label=mezq.clamd-test)` los limpia.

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
