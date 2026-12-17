---
status: accepted
date: 2026-12-17
decision-makers: [Propietario]
---
# 0009. Correo transaccional y copia de seguridad de ficheros en la UE

## Context and problem statement
Supabase Auth necesita SMTP propio en producción. Los backups y PITR de Supabase no incluyen los objetos de Storage, solo sus metadatos. Resend guarda metadatos en EE. UU. y Postmark no tiene servidores UE.

## Considered options
* Scaleway: Transactional Email (París) y Object Storage con Object Lock (París) para la copia de los documentos y de los PDF exportados.
* Brevo para correo y otro proveedor para la copia de ficheros.

## Decision outcome
Elegida: "Scaleway para ambos", porque un solo subencargado UE cubre el correo y una copia separada e inmutable de los ficheros. Aprobada por el propietario el 2026-12-17.

## More information
scaleway.com/en/docs/transactional-email/reference-content/data-privacy; resend.com/docs/dashboard/domains/regions; postmarkapp.com/eu-privacy; supabase.com/docs/guides/platform/backups (leídos 2026-12-17).