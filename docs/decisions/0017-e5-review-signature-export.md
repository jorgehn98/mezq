---
status: accepted
date: 2026-12-18
decision-makers: [Propietario, orquestador]
revisit-if: la revisión legal de E7 cambia el texto de los significados; veraPDF rechaza el PDF como PDF/A-2u; el piloto necesita firma cualificada, PAdES o sello de tiempo eIDAS; aparece la necesidad de varios aprobadores, de delegar la firma o de una exportación JSON.
---
# 0017. E5: revisión QA asistida, firma electrónica y exportación PDF

## Context and problem statement
E5 cierra el ciclo de V1: QA revisa la evaluación de E4 hallazgo por hallazgo, la firma quien revisa al enviarla a aprobación y la firma quien aprueba, y Mezq genera un informe PDF en español y en inglés (SC-14 y SC-15). Las firmas tienen que cumplir lo que esperan 21 CFR Part 11 y el Annex 11 (decisión 0008): reautenticación, significado, manifestación y vínculo con lo firmado. «Aprobar» en E5 significa aprobar la revisión QA asistida: Mezq no cierra la desviación, no aprueba la investigación ni la CAPA y no certifica ni libera ningún lote.

## Considered options
* Revisión en un core `reviews` (nivel 8) que firma un registro canónico pequeño y por referencia, y un core `exports` (nivel 9) que dibuja el PDF con un escritor propio a partir de un modelo sin idioma.
* Una sola firma al aprobar, con la revisión sin firmar.
* El PDF con una biblioteca (`pdfkit`, como el legacy) o con Chromium.
* Firma criptográfica del PDF (PAdES) o eIDAS.

## Decision outcome
Elegida la primera, con dos firmas. Un registro pequeño, por referencia e independiente del idioma se puede recalcular desde las filas en cada lectura y comparar con el guardado, que es lo que da el vínculo de §11.70. Un escritor propio da bytes deterministas, fuentes con todo el Unicode que se usa y ninguna dependencia nueva; el legacy (`pdfkit` con Helvetica) sustituía cualquier carácter fuera de WinAnsi por `U+XXXX` y volcaba JSON en lugar de maquetar.

### Decisiones del propietario (2026-12-18)
- **Generador del PDF.** Escrito a mano y sin dependencias: IBM Plex en TTF con subconjunto, `ToUnicode` y Flate de `node:zlib`. Es determinista (el mismo informe da los mismos bytes) y se comprueba con `pdfjs-dist`, que ya es dependencia del servidor.
- **Fuentes.** IBM Plex Sans Regular y SemiBold e IBM Plex Mono Regular, en TTF, del mismo commit de `github.com/IBM/plex` que la web (`bf260093582f04622aacc1e9f9ca604d7ccd0c42`). Están bajo la **SIL Open Font License 1.1**, que permite incrustarlas en un documento y redistribuirlas con él; van como activos, con `OFL.txt` y un `SOURCE.txt` con el commit y el SHA-256 de cada fichero, no como dependencias.
- **Dos firmas electrónicas.** Quien revisa firma al enviar a aprobación («Revisado por» / «Reviewed by») y quien aprueba, al aprobar («Aprobado por» / «Approved by»). Las dos exigen contraseña y TOTP y cada una tiene su significado. La segregación (quien aprueba no es el creador, ni autor de ninguna revisión, ni quien decidió o firmó como revisor) se comprueba al firmar.
- **Reabrir lo aprobado.** Una revisión aprobada se puede reabrir con motivo auditado: se crea la revisión `n + 1` del expediente y empieza un ciclo nuevo. La aprobación, sus firmas y sus PDF no cambian nunca y quedan como histórico.
- **PDF/A-2u construido, sin declarar.** El PDF se construye siguiendo PDF/A-2u, sin validar (fuentes incrustadas con `ToUnicode`, XMP, `OutputIntent` con un perfil sRGB de licencia comprobada), pero la declaración (`pdfaid` en el XMP) solo se activa después de validarlo con veraPDF en E7. Hasta entonces el PDF no dice ser PDF/A en ningún sitio; activarla cambia los bytes y exige una versión de plantilla nueva.

### Decisiones del orquestador (2026-12-18)
- **Qué se decide.** Cada hallazgo de la ejecución revisada, también los degradados (solo aceptar o descartar, nunca corregir), y las cuatro propuestas de sección que conservaron su valor tras la verificación.
- **Comentario** obligatorio al rechazar y al corregir; opcional al aceptar, salvo en un objetivo con alguna decisión que ya cubrió un envío firmado (REV-D2, precisado el 2026-12-23).
- **Citas manuales** solo de pasajes de la instantánea de la evaluación revisada.
- **Documentos en el PDF** por referencia (rol, nombre, versión y SHA-256), nunca incrustados.
- **Idiomas.** Los dos PDF, ES y EN, se generan al aprobar.
- **Sin JSON acompañante.** 0006 pide marcar el contenido de IA en lo que se exporte, no producir un JSON; SC-15 y el PRD solo piden el PDF. El PDF lo marca en el texto (chip «IA» por elemento) y en el XMP (`mezq:aiContent`). Si E7 añade una exportación JSON, cada elemento de IA llevará `aiGenerated`.
- **Catálogo compartido del significado.** Los significados de las dos firmas y la declaración viven en `@mezq/contracts/signatures`, con versión: los usan la web (el diálogo), el servidor (lo guarda) y el PDF (lo imprime). En la interfaz web es la única excepción a «los textos viven en `apps/web/src/i18n`» (`DESIGN.md` §12). El catálogo de textos del PDF (siguiente punto) es otro, pero no es interfaz web: lo usa el servidor para dibujar un documento, no lo carga el navegador, así que no es una excepción a esa regla de la web. El texto es un borrador (`SIGNATURE_TEXT_STATUS = 'draft_pending_legal_review'`) hasta la revisión legal de E7.
- **Textos del PDF** en un catálogo propio de `exports`, con `en` de la misma forma que `es`; los de reglas quedan duplicados respecto a la web, como deuda aceptada.
- **Sin firma criptográfica (ni PAdES ni eIDAS).** Las firmas son electrónicas y están registradas en Mezq; su vínculo con lo firmado es el hash del registro, comprobado en cada lectura y cubierto por la cadena de auditoría. Firmar el PDF exigiría un certificado y una infraestructura de confianza que V1 no tiene, y llamarlo «PDF firmado» sugeriría una firma criptográfica que no lleva. Por eso el PDF se llama «Informe de revisión QA asistida por IA», nunca «PDF firmado», y dice que las firmas son electrónicas, que están registradas en Mezq y que el fichero no lleva firma criptográfica.
- **Sin dependencias nuevas.**

### Restricciones heredadas
- Segregación de CAS-D8: quien aprueba nunca es el creador del expediente ni el autor de ninguna de sus revisiones, y el aprobador asignado no edita.
- Firma con contraseña y TOTP (SC-14, 0008) que guarda nombre, rol, significado, sello UTC y hash del registro en la misma transacción que el cambio de estado; bloqueo tras cinco secretos erróneos, también al firmar (IDN-D5).
- No se envía a aprobación con hallazgos sin decidir (SC-14).
- El PDF lleva la instantánea, los hallazgos marcados como IA, las decisiones, las firmas, las versiones de modelo, prompt, corpus y reglas, todas las evaluaciones de la revisión y el hash de cabeza de la auditoría; se guarda inmutable con su SHA-256 (SC-15).
- La administración no accede a expedientes, documentos ni informes (CAS-D1, DOC-D7). La auditoría lleva identificadores y metadatos, nunca contenido (0008).

### Cores
- **`reviews`** (nivel 8): la revisión QA de una evaluación, sus decisiones, hallazgos manuales, envíos, devoluciones y las dos firmas, en el esquema `reviews`. Usa `cases`, `evaluations`, `identity`, `organizations` y `audit` por sus canales. Detalle en [reviews.md](reviews.md) (`REV-D*`).
- **`exports`** (nivel 9): el modelo del informe, el escritor PDF con sus fuentes y su perfil ICC, los informes en el esquema `exports` y el bucket privado `exports`, los jobs y la descarga. Detalle en [exports.md](exports.md) (`EXP-D*`).
- Contratos en `@mezq/contracts/reviews` (estados, decisiones, peticiones, vistas, códigos de error y `mezq.review-record.v1`), `@mezq/contracts/signatures` (significados y declaración) y `@mezq/contracts/exports` (estados, códigos, vista del informe y `mezq.report.v1`).
- Reparto: T26 contratos, registro canónico y modelo del informe como funciones puras, y este ADR; T27 los canales de `cases`, `evaluations`, `identity`, `organizations` y `kernel`; T28 el core `reviews`; T29 el core `exports`; T30 HTTP y web.

### Part 11 y Annex 11
§11.10(e) auditoría (E1); §11.10(g) autoridad por rol y asignación; §11.50 manifestación en pantalla y en el PDF; §11.70 vínculo por hash; §11.100(c) la certificación ante la FDA es del cliente (E7) y la declaración del diálogo la recoge el usuario; §11.200(a)(1) correo, contraseña y TOTP en cada firma; §11.300(d) intentos fallidos registrados y bloqueados. Annex 11 (2011, §14): mismo efecto que la firma manuscrita, vínculo permanente, fecha y hora. No se cita el borrador de 2025, que no se ha podido verificar.

### Consequences
* Good: lo firmado es un registro que se recalcula desde las filas en cada lectura; una manipulación de las decisiones, los comentarios o las citas cambia su hash y no pasa desapercibida.
* Good: el PDF es reproducible byte a byte y su `content_sha256` es el mismo en los dos idiomas; los textos del cliente salen con todo su Unicode.
* Bad: más fricción: dos firmas con contraseña y TOTP, y el TOTP no se reutiliza en dos minutos, así que una misma persona no firma dos veces seguidas con el mismo código.
* Bad: el PDF no lleva firma criptográfica ni se declara PDF/A hasta E7, y hasta la copia WORM de E7 (0009) quien tenga las claves S3 podría sobrescribir un objeto; la descarga lo detecta por su hash.
* Bad: los textos de reglas del PDF duplican los de la web.

## More information
Diseño de partida en `work/mezq-v1/architecture/stage-05.md` (sin versionar), con una segunda opinión independiente del 2026-12-18 que se adopta con los cambios del propietario: dos firmas en lugar de una, reabrir lo aprobado y PDF/A-2u sin declarar hasta E7. Licencia de las fuentes: SIL Open Font License 1.1 (la misma con la que la web ya las sirve, `apps/web/src/styles/fonts/SOURCE.txt`). `[NEED: legal review]` del texto de los significados y de la declaración en E7.