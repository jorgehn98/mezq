---
status: accepted
date: 2026-12-17
decision-makers: [Propietario]
revisit-if: la CLI de Supabase dificulta los despliegues; o kysely-codegen deja de mantenerse.
---
# 0003. Acceso a datos con Kysely y migraciones SQL de Supabase CLI

## Context and problem statement
RLS, grants, triggers de auditoría, pgvector e índices son SQL. Los tipos deben salir del esquema real para no escribirse a mano (fallo del legacy).

## Considered options
* Kysely + migraciones SQL de Supabase CLI + tipos generados.
* Drizzle con esquema en TypeScript.
* SQL crudo con tipos manuales.

## Decision outcome
Elegida: "Kysely + migraciones SQL + tipos generados", porque hay una sola fuente de verdad (las migraciones) y los tipos se derivan de ella.

- Un esquema Postgres por core; cada core recibe un cliente Kysely tipado solo con su esquema.
- Los tipos se generan de la base local y se versionan; CI falla si difieren.
- Prompts, fixtures y datos de demo nunca van en migraciones.
- Antes del primer dato real se compactan las migraciones en una baseline.

### Consequences
* Good: tipos fiables y fronteras entre cores comprobadas por el compilador.
* Bad: dependencias nuevas (kysely, kysely-codegen, pg).