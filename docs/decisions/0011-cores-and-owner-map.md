---
status: superseded
superseded-by: 0012
date: 2026-12-17
decision-makers: [Propietario]
revisit-if: aparece un segundo workflow (por ejemplo change control) que reutilice revisión o firma.
---
# 0011. Cores, niveles y mapa de propietarios

## Decision outcome
Cada core es el único dueño de sus reglas y tablas, con un esquema Postgres propio. Solo depende de niveles inferiores.

| Nivel | Owner | Tipo |
|---|---|---|
| 0 | `kernel`: conexión, `withTenant`, jobs, reloj, hash canónico, errores | platform |
| 1 | `identity`, `organizations`, `audit` | core |
| 2 | `ai` (gateway, perfil de modelo, llamadas, coste y presupuesto), `knowledge` (fragmentos, embeddings, búsqueda híbrida) | core |
| 3 | `documents`, `corpus` | core |
| 4 | `cases` | core |
| 5 | `evaluations` | core |
| 6 | `reviews` (decisiones, hallazgos manuales, aprobación y firma) | core |
| 7 | `exports` | core |
| — | `server/http` (rutas), `web` (pantallas) | composition |

- Canal evaluación → revisión → exportación: lecturas en proceso de modelos inmutables con hash; la aprobación encola la exportación en la misma transacción.
- Un mapa de propietarios versionado y tests genéricos (imports, acceso a datos, migraciones) protegen los límites desde la etapa 0; las excepciones viven en un único ratchet.
- Cada core tiene su log de decisiones con prefijo (`AUD-D1`, `EVA-D3`).