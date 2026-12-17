---
status: accepted
date: 2026-12-17
decision-makers: [Propietario, orquestador]
revisit-if: el piloto pide OCR, XLSX o imágenes; el IT del piloto exige cifrado por sobre antes de E7; Supabase cambia el protocolo S3 o pgvector deja de estar en la plataforma; ClamAV empieza a avisar de los miembros de archivo que recorta.
---
# 0014. E2: documentos, conocimiento, corpus e IA sobre el kernel

## Context and problem statement
E2 añade la subida de documentos con antimalware, su extracción e indexación, el corpus regulatorio y la llamada a modelos. Todo eso trabaja con bytes que no controlamos y con proveedores externos, así que necesita piezas comunes en el kernel y unas reglas fijas antes de construir los cores `ai`, `knowledge`, `documents` y `corpus`.

## Considered options
* Kernel con almacenamiento S3 firmado, clamd por INSTREAM, inspector de ficheros propio y ejecución aislada en `worker_threads`.
* SDK de AWS para S3 y una librería ZIP de terceros.
* Delegar el análisis de ficheros en un servicio externo (descartado en 0005).

## Decision outcome
Elegida la primera: pocas dependencias, todo verificable contra el stack local y ningún subencargado nuevo.

### Decisiones del propietario (2026-12-17)
- Dependencias aprobadas, con versión exacta: `aws4fetch` (1.0.20) y `pdfjs-dist`. Ninguna otra sin su aprobación.
- Sin OCR en V1. Un PDF sin texto queda `requires_ocr` con un aviso claro; uno con páginas sin texto, `extracted_with_gaps`.
- Vectores de 1024 dimensiones.
- El cifrado por sobre en la aplicación se decide en E7 con el piloto. Hasta entonces, el cifrado en reposo del proveedor.

### Kernel (nivel 0)
- `storage`: cliente S3 de Supabase Storage firmado con `aws4fetch`, con claves S3 propias que solo viven en el entorno del servidor. Sin reintentos dentro (un cuerpo en streaming no se reenvía; reintentan los jobs). El navegador nunca llega a Storage: subidas y descargas pasan por el servidor. Las claves de objeto se construyen con identificadores (`<orgId>/<versionId>`) y el cliente rechaza cualquier otro carácter.
- `scan`: clamd por TCP con INSTREAM. Un veredicto solo cuenta si se envió el contenido entero, con el trozo final de longitud cero, y solo `stream: OK` es limpio. Un error de la conexión o de la fuente (aunque clamd ya haya respondido), una fuente que deja de producir o el plazo lanzan `ScanError`; la fuente pendiente se cancela. El plazo (150 s por defecto) cubre toda la operación y queda por encima de `MaxScanTime` (120 s), para que llegue antes el veredicto de clamd. La única respuesta que vale tras un envío cortado es el error explícito de `StreamMaxLength`. `infra/clamav/clamd.conf` activa `HeuristicAlerts`, `AlertExceedsMax`, `AlertEncrypted` y `AlertOLE2Macros`, y fija los límites (100 MiB por flujo y fichero, 400 MiB por análisis, 17 niveles, 10 000 ficheros), todos por encima de la subida de 50 MiB. Con eso clamd no falla cerrado en todo: ver los casos comprobados más abajo.
- `files`: tipo por los primeros bytes (PDF, ZIP, texto UTF-8 sin caracteres de control; OLE2 y lo demás, nada) e inspector ZIP propio sobre `node:zlib`. Antes de entregar nada verifica el archivo entero: un único registro final, el directorio central consumido exactamente, las entradas una tras otra desde el byte 0 hasta el directorio (sin bytes sueltos ni solapes), cada una de acuerdo con su cabecera local o su descriptor de datos en nombre, método, cifrado, CRC y tamaños, disco inicial 0 y nombres únicos sin distinguir mayúsculas. Rechaza ZIP64 en cualquier forma, métodos distintos de stored y deflate, cifrado, entradas stored con descriptor y tamaños por encima de los límites. Infla cada entrada con `maxOutputLength` igual a su tamaño declarado, comprueba tamaño y CRC, y rechaza la que sea a su vez un ZIP o un OLE2 (`zip_nested`). El tope por entrada (`MAX_ZIP_ENTRY_BYTES`, 100 MiB) no puede superar `MaxFileSize`, y un test lo comprueba contra `clamd.conf`.
- Ejecución aislada: `runIsolated(task, input, limits, signal)` arranca un `worker_thread` cuyo punto de entrada es el módulo de la tarea (`isolatedTask`), con `resourceLimits`, un plazo, un `process.env` vacío y topes de bytes para la entrada y la respuesta serializadas. Los errores son identificables (`isolate_out_of_memory`, `isolate_timeout`, `isolate_input_too_large`, `isolate_output_too_large`, `isolate_failed` o el código seguro de la tarea), nunca el mensaje, y la salida de consola del worker no llega a los logs. `resourceLimits` solo limita el heap de JavaScript: la memoria fuera del heap (`Buffer`, `ArrayBuffer`, la de pdf.js) no la limita, así que los parsers de T13 deben acotar lo que leen y lo que producen (páginas, caracteres, tamaño de las imágenes que decodifiquen). El `process.env` vacío reduce la exposición pero no aísla los secretos: el hilo comparte proceso con el servidor y puede leerlos, por ejemplo de `/proc/self/environ`. Si T13 necesita ese aislamiento, la opción es ejecutar el parser en un proceso hijo con un entorno limpio.
- Jobs: `ClaimedJob.maxAttempts`. Un tipo de job puede declarar `onFailure`: cuando un job termina `failed` o `dead` (también por `lease_expired` en el último intento, que nunca vuelve a su handler) el worker se lo entrega al core, que registra un fallo visible. La entrega es al menos una vez, con el job bloqueado mientras se trata (el handler corre en otras conexiones y no debe escribir esa fila: esperaría a la transacción que espera al handler), y queda marcada en `kernel.jobs.failure_handled_at`; el handler debe ser idempotente. Un `onFailure` que falla aplaza solo ese job (`failure_retry_after`, con espera exponencial hasta 15 minutos) y cada tipo se concilia por separado, así que un core roto no frena a los demás.
- Extensión `vector` en el esquema `extensions` de Supabase.
- CSRF: `csrfGuard` acepta una lista de rutas de subida; en ellas, y solo con `PUT`, el cuerpo debe ser `application/octet-stream`. Las comprobaciones de origen no cambian.

### Cores de E2 (detalle en el diseño de la etapa)
- `ai` (nivel 4): perfiles como código espejados con su hash; cada petición a `https://eu.openrouter.ai/api/v1` con `provider.only`, `allow_fallbacks:false`, `zdr:true`, `data_collection:deny` y `require_parameters:true`; una respuesta de un proveedor o modelo no aceptado queda `rejected_route`, con su coste y sin usar el resultado; `ai.calls` sin contenido; presupuesto por organización en micro-USD enteros, reservado con el peor caso y liquidado con el coste real.
- `knowledge` (nivel 4): dueño de lo derivado de los bytes (texto, trozos y vectores de 1024), búsqueda híbrida FTS + vectores con RRF; recibe los vectores ya calculados y no llama a `ai`.
- `documents` (nivel 5): versiones inmutables con SHA-256, subida en dos pasos (intención JSON y `PUT` binario en streaming a `quarantine`), cadena de jobs `scan → extract → index` y estados visibles.
- `corpus` (nivel 5): fuentes, versiones y releases con estado congelado y hash del manifiesto; PIC/S excluido por licencia.

### Verificado contra el stack local (2026-12-17)
- Storage S3 (riesgo 2): `PutObject` en streaming funciona con y sin longitud declarada (12 MiB en trozos), `GetObject` devuelve un stream y `CopyObject` copia dentro de Storage. El límite global de 50 MiB de la configuración **no** se aplica por S3: un objeto de 50 MiB + 1 byte se aceptó. El tamaño lo impone la aplicación (límite de cuerpo y contador en la subida); `documents` debe fijar además `file_size_limit` en sus buckets.
- ClamAV 1.5.5 (riesgo 4): las directivas de `clamd.conf` se aceptan y aparecen en el arranque. Con ellas, EICAR (también dentro de un ZIP), un ZIP cifrado, 21 niveles de anidamiento y 10 050 ficheros se detectan (`Eicar-Test-Signature`, `Heuristics.Encrypted.Zip`, `Heuristics.Limits.Exceeded.MaxRecursion`, `…MaxFiles`), y un flujo de 101 MiB se corta con error. **Hueco encontrado:** un miembro de archivo mayor que `MaxFileSize` se recorta a ese tamaño y se analiza solo su principio, sin aviso, aunque `AlertExceedsMax` esté activo (`clamscan --debug`: «trimming output size to maxfilesize»). Por eso todo ZIP pasa además por el inspector de `files`, que rechaza los miembros por encima de su límite. Un PDF cifrado con contraseña de usuario vacía tampoco se marca; lo detecta la comprobación estructural de `documents`. **Riesgo residual en PDF:** los streams de un PDF se descomprimen dentro de clamd con los mismos límites, así que uno que pase de `MaxFileSize` podría analizarse solo en parte; lo cubren la comprobación estructural de `documents` (pdf.js: JavaScript, adjuntos, acciones, XFA, cifrado) y un tope de páginas y caracteres en la extracción.
- pgvector (riesgo 5): 0.8.2 en el stack local, instalada por `supabase_admin` en `extensions`, con HNSW coseno sobre `vector(1024)`. Hay que confirmar la versión de producción con `select extversion from pg_extension where extname = 'vector'` antes de desplegar E2.

### Consequences
* Good: una sola implementación de cada pieza delicada, probada contra servicios reales; nada sale limpio por omisión.
* Good: los tests de base de datos arrancan ClamAV (la imagen fijada, con el `clamd.conf` del repositorio y sin freshclam) y lo paran al terminar.
* Bad: el inspector ZIP y el cliente clamd son código propio que mantener.
* Bad: `pnpm test:db` tarda unos 40 s más y usa hasta 2 GB de memoria mientras arranca ClamAV (un contenedor por ejecución, más el del test que comprueba que dos ejecuciones no se pisan).

## More information
- Aprobado por el propietario (2026-12-17): `mezq_app` recibe solo `USAGE` sobre el esquema `extensions`, para usar el tipo y los operadores de `vector` que Supabase instala ahí; sin `CREATE` ni ningún otro privilegio. `USAGE` alcanza además todo lo que PUBLIC puede ejecutar en ese esquema, que en las extensiones es lo habitual; por eso `owners.json` (`extensions`) lista las extensiones permitidas allí y el guardián vivo falla ante cualquier otra (`live-unlisted-extension`). Es una excepción permanente del ratchet, en dos entradas: la migración `20261220100200_kernel__extensions_usage.sql` toca un esquema de plataforma (`migration-foreign-object`) y el privilegio existe en la base (`live-platform-grant`). El guardián vivo lista lo que los roles `mezq_*` tienen concedido sobre los esquemas de plataforma y falla ante cualquier cosa que el ratchet no recoja (así que un `CREATE` o un `USAGE` en otro esquema de plataforma no pasan) y ante cualquier privilegio que pudieran ceder (`WITH GRANT OPTION`).
- Actualiza [0005](0005-upload-quarantine-clamav.md) y [0006](0006-ai-openrouter-eu-guardrails.md) en lo que se indica en cada una.
