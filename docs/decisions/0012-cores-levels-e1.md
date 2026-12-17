---
status: accepted
date: 2026-12-17
decision-makers: [Propietario, orquestador]
supersedes: 0011
revisit-if: aparece un segundo workflow (por ejemplo change control) que reutilice revisión o firma.
---
# 0012. Cores, niveles y mapa de propietarios (revisión de niveles para E1)

## Context and problem statement
Con 0011, `identity`, `organizations` y `audit` quedaban en el mismo nivel. Los guardianes prohíben los imports entre cores del mismo nivel y las referencias SQL a esquemas de otro propietario. Pero `identity` y `organizations` escriben en `audit`, y `organizations` guarda ids de `identity`, así que E1 no podía construirse sin excepciones en el ratchet.

## Decision outcome
Cada core es el único dueño de sus reglas y tablas, con un esquema Postgres propio, y solo depende de niveles inferiores.

| Nivel | Owner | Tipo |
|---|---|---|
| 0 | `kernel`: conexión, `withUser`/`withTenant`, jobs, reloj, hash canónico, correo, errores | platform |
| 1 | `audit` | core |
| 2 | `identity` | core |
| 3 | `organizations` | core |
| 4 | `ai`, `knowledge` | core |
| 5 | `documents`, `corpus` | core |
| 6 | `cases` | core |
| 7 | `evaluations` | core |
| 8 | `reviews` | core |
| 9 | `exports` | core |
| — | `server/http` (rutas), `web` (pantallas) | composition |

- La organización activa no se guarda en la sesión de `identity`, porque sería un id de un nivel superior. Va en la URL (`/app/o/:slug`, `/api/orgs/:slug`).
- Los flujos que cruzan cores del mismo nivel o en sentido ascendente (por ejemplo, aceptar una invitación) se componen en `http`.
- Canal entre evaluación, revisión y exportación: lecturas en proceso de modelos inmutables con hash. La aprobación encola la exportación en la misma transacción.
- Un mapa de propietarios versionado (`owners.json`) y unos tests genéricos protegen los límites. Las excepciones viven en un único ratchet.
- Cada core tiene un log de decisiones con prefijo (`AUD-D1`, `IDN-D1`, `ORG-D1`…).