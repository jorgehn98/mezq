# Decisiones de Mezq

Estas decisiones describen el diseño de un prototipo sin desplegar y sin validar. Citar Annex 11 o 21 CFR Part 11 indica de dónde sale un requisito, no que se cumpla.

- La «auditoría de diciembre de 2026» fue una revisión interna del código, no una auditoría externa ni GxP.
- El «orquestador» es el agente de IA que coordinó el desarrollo; las decisiones de producto son del propietario.
- `work/` es documentación de trabajo que no se versiona, así que los enlaces a ella no están en el repositorio.

| # | Título | Estado |
|---|---|---|
| 00 | [Brief de Mezq V1](00-brief.md) | accepted |
| 0001 | [Plataforma: Supabase UE + Railway UE](0001-platform-supabase-railway-eu.md) | accepted |
| 0002 | [Lógica en TypeScript tras un único origen, RLS por organización](0002-bff-typescript-tenant-rls.md) | superseded por 0013 |
| 0003 | [Kysely y migraciones SQL](0003-kysely-sql-migrations.md) | accepted |
| 0004 | [Trabajos con tabla propia](0004-jobs-table-skip-locked.md) | accepted |
| 0005 | [Subida, cuarentena y ClamAV](0005-upload-quarantine-clamav.md) | accepted |
| 0006 | [IA por OpenRouter UE con guardrails](0006-ai-openrouter-eu-guardrails.md) | accepted |
| 0007 | [Frontend React Router con prerender](0007-frontend-react-router-prerender.md) | accepted |
| 0008 | [Auditoría encadenada y firma electrónica](0008-audit-trail-e-signature.md) | accepted |
| 0009 | [Correo y copia de ficheros en la UE](0009-email-and-file-backup-eu.md) | accepted |
| 0010 | [Backups, RPO y RTO](0010-backups-rpo-rto.md) | accepted |
| 0011 | [Cores y mapa de propietarios](0011-cores-and-owner-map.md) | superseded por 0012 |
| 0012 | [Cores, niveles y mapa de propietarios (revisión para E1)](0012-cores-levels-e1.md) | accepted |
| 0013 | [Único origen, sesión opaca y RLS por organización](0013-bff-opaque-session-tenant-rls.md) | accepted |
| 0014 | [E2: documentos, conocimiento, corpus e IA sobre el kernel](0014-e2-documents-knowledge-ai.md) | accepted |
| 0015 | [E3: expedientes de desviación y reglas deterministas](0015-e3-cases-rules.md) | accepted |
| 0016 | [E4: evaluación con IA de un expediente enviado](0016-e4-evaluation.md) | accepted |
| 0017 | [E5: revisión QA asistida, firma electrónica y exportación PDF](0017-e5-review-signature-export.md) | accepted |

## Logs de decisiones por core

- [`audit`](audit.md) (`AUD-D*`)
- [`identity`](identity.md) (`IDN-D*`)
- [`organizations`](organizations.md) (`ORG-D*`)
- [`ai`](ai.md) (`AI-D*`)
- [`knowledge`](knowledge.md) (`KNW-D*`)
- [`documents`](documents.md) (`DOC-D*`)
- [`corpus`](corpus.md) (`CRP-D*`)
- [`cases`](cases.md) (`CAS-D*`)
- [`evaluations`](evaluations.md) (`EVL-D*`)
- [`reviews`](reviews.md) (`REV-D*`)
- [`exports`](exports.md) (`EXP-D*`)

## Pendiente

- Presupuesto mensual, dominio, DPA firmados y uso previsto del piloto (ver brief).