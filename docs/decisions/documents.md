# Decisiones del core `documents`

Log del core `documents` (nivel 5, decisión 0012). Desarrolla las decisiones [0005](0005-upload-quarantine-clamav.md) y [0014](0014-e2-documents-knowledge-ai.md) y el diseño de la etapa E2 (T12). El código cita estas entradas por su número.

## DOC-D1. Documentos y versiones inmutables

- `documents.documents`: el documento de la biblioteca, con el nombre del fichero de su primera versión. `documents.versions`: cada versión, numerada dentro de su documento, con nombre de fichero, formato (`pdf`, `docx`, `txt`), tamaño, SHA-256 y estado.
- Una versión es inmutable desde que se conocen sus bytes: un trigger rechaza cualquier cambio de documento, número, nombre, formato o tamaño, de un hash ya escrito y de la fecha de promoción, también al propietario de la tabla. `mezq_app` solo puede actualizar las columnas de estado (grants por columna en `owners.json`) y no borra nada; el borrado llega con el ciclo de vida del dato (E7).
- El hash se comprueba en cada lectura: el job de análisis recalcula el de la cuarentena antes de nada, y la descarga verifica el hash y el tamaño mientras transmite, reteniendo el último trozo hasta que coinciden. Un objeto cambiado en Storage nunca llega entero a quien lo lee: el flujo se corta con error.
- La clave de objeto es `<orgId>/<versionId>`; el nombre del fichero solo vive en la base de datos y en el evento de auditoría de la subida, nunca en claves ni logs.

## DOC-D2. Subida en dos pasos

- `POST /api/orgs/:slug/documents/uploads` (JSON) registra la intención: nombre, tamaño declarado (1 byte a 50 MiB) y, para una versión nueva, el documento. Crea la versión en `uploading` y programa `documents.upload_expiry` para dentro de una hora.
- `PUT …/uploads/:versionId` (`application/octet-stream`, excepción CSRF de la decisión 0014) lleva los bytes en streaming a la cuarentena. Por el camino se cuentan (ni uno más ni uno menos que lo declarado: `size_mismatch`), se calcula el SHA-256 y se comprueba que los primeros bytes son del formato de la extensión (`unsupported_format`). Cualquier negativa corta la subida antes de que Storage guarde nada. Un `Content-Length` mayor que el límite se rechaza sin leer el cuerpo (413).
- Solo quien creó la intención puede enviar sus bytes, una vez y dentro de su hora. Al llegar enteros, en una transacción: la versión pasa a `scanning` con su hash, se encola `documents.scan` y se registra `documents.version.uploaded`.
- El límite de 50 MiB lo impone la aplicación, porque el S3 de Supabase no aplica el global (0014); los buckets `quarantine` y `documents` fijan además `file_size_limit` (`supabase/config.jsonc`).
- Si los bytes no llegan, el job de expiración deja la versión `failed` (`upload`, `upload_expired`) y borra lo que Storage hubiera guardado.

## DOC-D3. Estados, cadena de jobs y «Reintentar»

- Estados: `uploading`, `scanning`, `rejected` (con código y, si es antimalware, la firma), `clean` (analizada y promovida, con `documents.extract` encolado), `extracting`, `requires_ocr`, `extracted_with_gaps`, `indexing`, `indexed` y `failed` (con etapa y código). T12 recorre hasta `clean`; los estados siguientes los mueve el pipeline de conocimiento (T13), y ya caben en el CHECK de la tabla.
- Cada etapa encola la siguiente en la misma transacción que su cambio de estado, con una clave de idempotencia que incluye el número de reintentos (`documents.extract:<versionId>:<reintentos>`).
- **Nada se queda colgado.** Cada tipo de job declara `onFailure` (decisión 0014): un `documents.scan` que termina `failed` o `dead`, también por `lease_expired` en su último intento, deja la versión `failed` (`scan`, con el código del job) y conserva la cuarentena para reintentar. Los cambios de estado solo se aplican desde el estado esperado, así que una entrega repetida no cambia nada.
- **«Reintentar»** (rol con permiso de subida) vuelve a encolar la etapa que falló, hoy solo `scan`, y registra `documents.version.retried`. La subida caducada no se reintenta: hay que subir el fichero de nuevo.
- Eventos: `documents.version.uploaded` (la persona, con documento, número, nombre, tamaño y hash), `documents.version.scanned` (el sistema, limpio o rechazado con código), `documents.version.failed` (el sistema) y `documents.version.retried` (la persona).

## DOC-D4. Cuarentena y promoción

- Dos buckets privados: `quarantine` recibe las subidas y nunca se lee para servir nada; `documents` guarda solo versiones analizadas como limpias.
- El job `documents.scan` lee la cuarentena (como mucho el tamaño declarado), recalcula el hash, pasa clamd y la comprobación estructural (DOC-D8) y, si todo está limpio, copia el objeto a `documents` dentro de Storage, marca la versión `clean` con `promoted_at` y borra la cuarentena tras confirmar. Rechazada, la cuarentena también se borra.
- Solo una versión promovida se descarga (`promoted_at`), como `attachment` y desde `documents`; un fallo posterior (la extracción) no lo cambia, porque los bytes siguen siendo los analizados. Cualquier otra responde 409 `not_available`.

## DOC-D5. Contrapresión

- Como mucho 20 versiones por organización en curso (`uploading` sin caducar, `scanning`, `clean`, `extracting`, `indexing`). La intención número 21 recibe 429 `uploads_busy`.
- La cuenta y la inserción se serializan por organización con un bloqueo consultivo de la transacción (`pg_advisory_xact_lock`), así que intenciones concurrentes no pasan juntas del límite (test con 25 a la vez). Hasta que llegue T13, las versiones `clean` esperan su extracción y cuentan.

## DOC-D6. Lecturas y aislamiento

- La biblioteca lista documentos del más nuevo al más antiguo (`created_at`, `id`), con búsqueda por nombre, total y cursor opaco sobre esa clave; cada fila lleva su última versión. El detalle lleva todas las versiones.
- Todo corre en `withTenant`: un documento o versión de otra organización da el mismo 404 que uno inexistente, en lecturas, descarga, reintento, subida de bytes y versión nueva.

## DOC-D7. Quién hace qué

- Leen la biblioteca y descargan todos los roles (`DOCUMENT_READERS`). Suben y reintentan administración, revisión QA y aprobación QA (`DOCUMENT_WRITERS`); auditoría es de solo lectura. La regla vive en `@mezq/contracts/documents` y la aplican las rutas; la web muestra solo lo que permite.
- El evento de auditoría lleva el primer rol con permiso de escritura que tiene quien actúa.
- Decisión tomada en T12 para el piloto; el propietario puede restringirla (por ejemplo, que administración no lea documentos).

## DOC-D8. Comprobación estructural

- Corre tras clamd en una tarea de `runIsolated` (256 MiB de heap, 120 s). Un fichero que agota esos límites se rechaza (`inspection_limits`).
- **PDF** (a nivel de bytes, sin pdf.js): se buscan nombres PDF decodificados (`/Java#53cript` es `/JavaScript`) en todos los bytes del fichero, así que cubre un objeto en cualquier posición a la que apunte una xref, y en el contenido inflado de cada *object stream*. Los *object streams* se encuentran como los lee pdf.js: desde cada cabecera `n g obj` un léxico lee el diccionario hacia delante (cadenas, cadenas hexadecimales, comentarios y diccionarios anidados incluidos, hasta 64 KiB), y es *object stream* el que tiene `/Type /ObjStm`, o `/N` y `/First`, que es lo que pdf.js exige. Buscar el diccionario hacia atrás desde `stream` se descartó: un literal como `(<<)` lo cortaba y dejaba pasar el stream (test). Se rechaza `Encrypt` (cifrado, también con contraseña de usuario vacía, que clamd deja pasar), `JavaScript`, `Launch`, ficheros incrustados, `XFA` y otro contenido activo (`RichMedia`, `SubmitForm`, `ImportData`, `GoToE`). Un *object stream* con un filtro que no sea solo `FlateDecode`, con parámetros de decodificación (un predictor intercalaría bytes entre los nombres), con el filtro indirecto, que no infla o que pasa de 100 MiB (400 MiB en total) se rechaza: lo que no se puede leer entero no pasa.
  - Se eligió frente a pdf.js porque el escaneo de bytes es más estricto (no depende de la estructura que el lector reconstruya) y no añade una dependencia en esta tarea. **Límites aceptados:** los nombres cortos (`/JS`, `/AA`) no se buscan, porque aparecerían por azar en datos comprimidos; su acción siempre lleva `/S /JavaScript`, que sí se busca. Un literal de texto que contenga `/JavaScript` también rechaza el fichero (falso positivo, falla cerrado). PDF antiguos con *object streams* en LZW o ASCII85 se rechazan. La extracción de T13 con pdf.js puede comprobar lo mismo como segunda capa.
- **DOCX** (tras `openZip`, decisión 0014): tiene que ser un documento de Word (`[Content_Types].xml` y `word/document.xml`). Se rechazan macros (`vbaProject.bin`, `vbaData.xml` o un tipo `macroEnabled`), controles ActiveX, campos DDE y relaciones a destinos externos que no sean hipervínculos (una plantilla remota o una imagen enlazada se cargan al abrir el original en Word). Los objetos OLE incrustados y los gráficos se admiten (decisión del propietario en 0014): clamd los analiza enteros.
- **TXT**: UTF-8 en todo el fichero, sin caracteres de control.