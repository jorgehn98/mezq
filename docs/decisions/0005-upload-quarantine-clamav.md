---
status: accepted
date: 2026-12-17
decision-makers: [Propietario]
revisit-if: el IT del piloto exige escáner multimotor o CDR; documentos reales superan unos 100 MB.
---
# 0005. Subida por el servidor, cuarentena y ClamAV propio en la UE

## Context and problem statement
Los documentos reales deben analizarse antes de cualquier lectura. El legacy dependía de OPSWAT y quedó bloqueado por DPA y egress.

## Considered options
* Subida por Node, cuarentena, ClamAV propio en la red privada de Railway y validación estructural.
* URL firmada directa a Storage, cuarentena y escaneo posterior.
* Escáner SaaS (OPSWAT privado UE).

## Decision outcome
Elegida: "subida por Node con ClamAV propio", porque no añade subencargados que reciban documentos y mantiene el origen único.

- Node recibe en streaming con límite de tamaño, calcula SHA-256 y comprueba magic bytes; guarda en `quarantine/` de un bucket privado.
- Un trabajo pasa ClamAV (clamd por TCP privado) y rechaza DOCX con macros u objetos OLE, PDF con JavaScript o acciones de lanzamiento, y bombas ZIP.
- Solo un resultado limpio promueve el objeto a `clean/`; ninguna lectura toca otra ruta. Después se encola la extracción.
- PDF sin capa de texto se marca como "requiere OCR" y no se procesa en V1.

### Consequences
* Good: sin subencargado nuevo; control completo.
* Bad: ClamAV usa 1–1,5 GB de RAM y su detección es modesta; freshclam requiere mantenimiento.

## Precisiones de 0014 (2026-12-17)
- Dos buckets privados en lugar de dos prefijos: `quarantine` y `documents`. La clave de objeto es `<orgId>/<versionId>`; el nombre del fichero solo vive en la base de datos.
- La subida va en dos pasos: una intención en JSON y un `PUT` binario (`application/octet-stream`) en streaming, con la excepción CSRF de esa ruta. El límite de 50 MiB lo impone la aplicación: el S3 de Supabase no aplica el límite global de tamaño.
- `clamd.conf` falla cerrado (`AlertExceedsMax`, `AlertEncrypted`, `AlertOLE2Macros`). ClamAV recorta sin aviso un miembro de archivo mayor que `MaxFileSize`, así que todo DOCX pasa además por el inspector ZIP del kernel, que rechaza esos miembros y las bombas.
- El análisis estructural y la extracción de PDF y DOCX corren aislados, cada uno en su proceso hijo (al principio en `worker_threads`; KNW-D3 y DOC-D8), con límite de memoria y de tiempo.
