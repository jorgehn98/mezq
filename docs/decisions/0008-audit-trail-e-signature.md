---
status: accepted
date: 2026-12-17
decision-makers: [Propietario]
revisit-if: el uso previsto del piloto resulta solo asesor fuera de GxP (podría bastar contraseña) o el texto final de Annex 11 cambia §12–13.
---
# 0008. Pista de auditoría encadenada y firma electrónica con reautenticación completa

## Context and problem statement
Annex 11 (borrador 2025, §12–13) y 21 CFR Part 11 (§11.10(e), §11.50, §11.70, §11.200) esperan auditoría completa con motivo, y firmas con reautenticación, significado y vínculo al registro.

## Decision outcome
- `audit.audit_events` es append-only: `mezq_app` solo tiene `INSERT` y un trigger rechaza `UPDATE` y `DELETE`. Registra actor, rol, acción, objeto, valores anterior y nuevo (identificadores y metadatos, nunca contenido de documentos), motivo cuando la acción lo exige, sello UTC del servidor e identificador de petición.
- Cadena de hash por organización (`hash = sha256(evento canónico ‖ hash previo)`), con comando de verificación; el hash de cabeza se imprime en cada PDF exportado.
- Firma: el diálogo pide contraseña y código TOTP; el servidor los verifica contra Supabase Auth en una sesión efímera que revoca después, comprueba que es el mismo usuario y guarda nombre, usuario, rol, significado, sello UTC y hash del registro firmado, en la misma transacción que el cambio de estado. Un cambio posterior invalida la firma.
- Bloqueo de cuenta tras intentos fallidos de inicio de sesión o firma, auditado.
- Exportación de la auditoría, del registro de accesos y del informe de usuarios y roles.

### Consequences
* Good: parte de las expectativas de Annex 11 y Part 11 para un sistema asesor. Es un objetivo de diseño, sin validar.
* Bad: más fricción al firmar; los límites de tasa de Supabase Auth obligan a un bloqueo propio.

## More information
Informe de requisitos GxP del 2026-12-17 (borrador Annex 11 en consulta 07–10/2025, no final; Annex 22 borrador). `[NEED: confirmar uso previsto con el piloto]`.