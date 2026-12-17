---
status: accepted
date: 2026-12-17
decision-makers: [Propietario]
---
# 0010. Backups, RPO y RTO

## Decision outcome
Aprobado:
- Base de datos: PITR de 7 días en Supabase (RPO de minutos).
- Ficheros: copia diaria a almacenamiento separado con Object Lock (RPO de 24 h), según 0009.
- RTO objetivo: 8 horas laborables.
- Simulacro de restauración de base y ficheros antes del primer dato real y después de cada cambio de esquema mayor, con evidencia guardada.
- Retención y borrado por organización: retención configurable; al cerrar una organización, exportación completa y borrado certificado (incluidas las copias cuando venzan).

## More information
Valores aprobados por el propietario el 2026-12-17; revisables con el piloto.