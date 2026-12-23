# Decisiones del core `audit`

Log del core `audit` (nivel 1, decisión 0012). Desarrolla la decisión 0008 y el diseño de la etapa E1. El código cita estas entradas por su número.

## AUD-D1. Enlace de la cadena

- `hash = SHA-256(JCS(evento) ‖ prev_hash)`: el evento son todas las columnas de `audit.events` salvo `prev_hash` y `hash`; `prev_hash` va en hexadecimal en minúsculas y el primer evento de cada stream usa 64 ceros.
- JCS es la serialización de RFC 8785 restringida a strings, enteros seguros, booleanos, null, arrays y objetos (`kernel/hash.ts`). Cualquier otro valor se rechaza antes de escribir, así que `old_values` y `new_values` no admiten decimales.
- `occurred_at` sale del reloj del servidor (`kernel/clock.ts`) con milisegundos; un evento que su core registra después desde una fila pendiente (IDN-D10) lleva el instante en que ocurrió, también del reloj del servidor y la columna es `timestamptz(3)`, así que no puede guardar un cambio por debajo del milisegundo que el hash no cubra. Los UUID se guardan en minúsculas: son los valores tal como Postgres los devuelve, de modo que la fila almacenada vuelve a dar el mismo hash.
- `schema_version = 1` identifica este conjunto de campos. Cambiarlo exige una versión nueva.
- Una sola función (`chainHash` en `cores/audit/chain.ts`) calcula el enlace para `record`, la exportación y la verificación.

## AUD-D2. Streams y posición

- `stream_id` es una columna generada a partir de `organization_id` (el UUID de la organización o `platform`), así que un evento no puede declarar un stream distinto del de su organización.
- `record(tx, event)` corre en la transacción del llamante: crea la cabeza si falta (`on conflict do nothing`), la bloquea con `select … for update`, inserta el evento con la posición siguiente y actualiza la cabeza. El bloqueo dura hasta que esa transacción termina, por lo que `record` debe ser el último paso del comando. `unique (stream_id, seq)` es el respaldo.
- Una transacción registra en un solo stream. Dos transacciones que bloquearan las mismas cabezas en orden distinto se interbloquearían, y una cabeza (sobre todo la de `platform`) quedaría bloqueada mientras se escriben los demás.
- El llamante usa READ COMMITTED, el nivel por defecto: con REPEATABLE READ o SERIALIZABLE, el `for update` sobre una cabeza que otro acaba de avanzar falla con 40001.
- La copia de un evento de acceso de `platform` al stream de cada organización la hace un job, una transacción por organización (ORG-D7), con el canal `copyAccessEvents(trx, organización, usuario, periodos)`: bloquea la cabeza del stream de la organización, elige los eventos cuyo sujeto es el usuario ocurridos dentro de los periodos de su membresía que aún no tiene y los añade en orden. Cada copia conserva los campos y el `occurred_at` del original, salvo el motivo escrito para otra organización (AUD-D3). `source_event_id` solo puede apuntar a un evento de `platform` (clave foránea compuesta con `source_stream_id`), un evento de `platform` no tiene origen, y `unique (stream_id, source_event_id)` hace que un job repetido falle en lugar de copiar dos veces.

## AUD-D3. Quién lee qué

- `mezq_app` solo inserta y lee eventos. La RLS le deja leer únicamente la organización en ámbito (`withTenant`) y añadir a esa organización o al stream `platform` desde cualquier ámbito.
- El stream `platform` no lo lee la aplicación: `listEvents` y `exportEvents` solo aceptan el UUID de una organización, y la RLS solo deja leer, en un ámbito con un usuario (`app.user_id`), los eventos de `platform` cuyo sujeto es ese usuario (`events_read_own_access`): el objeto es su cuenta, o él actuó sobre otra cosa, y el actor es el usuario, el sistema o el operador (`actor_role` `user`, `system` u `operator`). Nunca lee lo que hizo un administrador de una organización, que pertenece al stream de esa organización (ORG-D6). Esa lectura existe para copiar sus eventos de acceso a sus organizaciones (AUD-D2, ORG-D7). Lo leen las herramientas de verificación con un rol que salta la RLS (el propietario de las migraciones). El operador no tiene acceso al esquema `audit`.
- **El motivo del operador es de quien lo pidió** (2026-12-23). Una persona puede ser de varias organizaciones, y el motivo de un desbloqueo o un reset puede nombrar a una de ellas. El evento de `platform` guarda la organización por la que se actuó (`organization_id`); su copia lleva el motivo, y las demás, un texto fijo en los dos idiomas que dice que está reservado (`WITHHELD_REASON`), sin decir quién lo pidió. Tampoco lo reciben entero si no consta ninguna organización (los comandos del propietario, IDN-D20). Las copias hechas antes no cambian.
- **La administración no ve nombres de ficheros** (2026-12-23), igual que no ve la biblioteca (DOC-D7): `listEvents` y `exportEvents` reciben los campos que quien lee no puede ver y los quitan de los valores (`file_name`). Quedan los ids y el hash. Auditoría lo ve todo.
- La cabeza de `platform` sí es legible y actualizable por `mezq_app`, porque `select … for update` exige poder leer la fila. El servidor es de confianza para ella: solo `record` la toca, y ningún canal la devuelve.
- Un trigger rechaza `UPDATE`, `DELETE` y `TRUNCATE` sobre `audit.events` a cualquier rol, también al propietario. Solo el propietario puede desactivarlo, y eso lo detectan la cadena y, desde E7, el ancla externa de las cabezas.

## AUD-D4. Motivo obligatorio

- Cada core declara sus acciones una vez con `defineAction(name, { reason })`, junto al comando que las ejecuta. `record` solo acepta acciones creadas así y falla si la acción exige motivo y no lo hay (o es solo espacios).
- Volver a declarar un nombre con otra regla de motivo falla.

## AUD-D5. Modelo de lectura

- Por stream, del más reciente al más antiguo (`seq` descendente), con filtros de actor, acción, objeto e intervalo de `occurred_at`, total de coincidencias y cursor. El total llega solo con la primera página (`null` en las siguientes): en un stream largo contarlo cuesta muchas veces lo que leer la página.
- El cursor es el `seq` del último evento devuelto. Si hay página siguiente se decide solo sobre los eventos que cumplen los filtros (se piden `limit + 1`), así que ni el cursor ni `nextCursor` revelan eventos que el llamante no ve. Pedir otro stream devuelve una página vacía, igual que un stream sin eventos.
- La web enseña cada instante en UTC explícito y con segundos, como la manifestación de una firma, con la hora local al lado; los filtros «Desde» y «Hasta» se leen en UTC y lo dicen. Toda acción del stream de una organización tiene nombre en los dos catálogos (test).

## AUD-D6. Exportación

- Rango de `seq` inclusivo, recortado a la cabeza leída antes que los eventos, con un máximo de 10.000 eventos por exportación.
- JSON: lleva el rango, la cabeza y, por evento, todos los campos del hash más `prev_hash` y `hash`. Cualquiera puede recalcular la cadena con el fichero. **La exportación de la administración** no lleva los nombres de los ficheros (AUD-D3) y cada evento al que le falta uno lo dice en su propio `withheld` (`["file_name"]`): el hash de esos eventos solo se comprueba con la exportación de Auditoría, y en cualquier otro una diferencia es una alteración. La página lo avisa.
- CSV (RFC 4180): para personas, con marca de orden de bytes (sin ella Excel no lee los acentos como UTF-8). Un `'` delante impide que una hoja de cálculo ejecute como fórmula lo que empieza por `= + - @`, al principio de la celda y también tras `;`, coma, tabulador o salto de línea dentro de ella (2026-12-23): quien abre el fichero con `;` como separador, lo habitual en España, parte la celda por ahí aunque vaya entre comillas. Así que el CSV no verifica byte a byte. El informe de usuarios y roles usa lo mismo (`kernel/csv.ts`). El rango y la cabeza viajan en el resultado para que la capa HTTP los ponga en las cabeceras.

## AUD-D7. Verificación

- `pnpm audit:verify --stream <id>|--all` recorre cada stream desde el primer evento en una transacción `repeatable read` de solo lectura e informa del primer evento roto: `seq_mismatch` (hueco o posición repetida), `non_canonical` (un valor que el hash no puede cubrir con exactitud: un número fraccionario, fuera de 2^53−1 o escrito con más dígitos de los que JavaScript lee, como `1.0` o `1.00000000000000001`; o un `occurred_at` más allá de las fechas de JavaScript), `hash_mismatch` (contenido alterado), `prev_hash_mismatch` (enlace roto) o `head_mismatch` (la cabeza no coincide con el último evento). Lee los `jsonb` como el texto que imprime Postgres, sin pasar por la conversión de números de JavaScript.
- `--stream` acepta el UUID en cualquier capitalización y lo normaliza a minúsculas. Un stream que no existe sale con código 2 y `unknown_stream`.
- Usa `MEZQ_AUDIT_VERIFY_DATABASE_URL` (con `sslmode=verify-full` si sale del equipo) o, solo con `--local`, la base local. Sin ninguna de las dos se niega a correr: antes caía en la base local sin decirlo, y su informe podía archivarse como el de producción. Se niega a correr con un rol que no salte la RLS, porque con `mezq_app` vería las cabezas sin sus eventos.
- La primera línea dice qué base leyó (`database=<usuario>@<host>:<puerto>/<base>`, nunca la contraseña, o `database=local`); el resto son solo identificadores y hashes. Sale con 0 si todo está íntegro, 1 si algo está roto y 2 ante un error de uso o de conexión.
- A su lado, `pnpm signatures:verify` compara cada firma y cada devolución de una revisión QA con el evento encadenado que la registró (REV-D8). Se ejecutan juntos: uno dice si la cadena está intacta y el otro, si lo firmado es lo que dice la cadena.
- El ancla diaria de las cabezas en el bucket con Object Lock se programa en E7.
