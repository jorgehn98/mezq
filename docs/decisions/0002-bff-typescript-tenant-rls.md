---
status: superseded
superseded-by: 0013
date: 2026-12-17
decision-makers: [Propietario]
revisit-if: el pooler de Supabase no admite set_config local o roles propios en la prueba de la etapa 0.
---
# 0002. Lógica en TypeScript tras un único origen, con RLS por organización como segunda barrera

## Context and problem statement
El legacy puso el 72 % de su SQL en funciones PL/pgSQL y dejó al navegador hablar con la Data API; eso causó churn de migraciones y reglas repartidas. V1 necesita aislamiento estricto entre organizaciones, reglas en un solo sitio y funcionar tras proxies corporativos.

## Considered options
* Navegador → Data API/RPC de Supabase con RLS y lógica en PL/pgSQL.
* Navegador → API Node (BFF, mismo origen); lógica y permisos por rol en TypeScript; RLS solo para aislar organizaciones.
* Navegador → API Node con conexión privilegiada y autorización solo en TypeScript.

## Decision outcome
Elegida: "BFF en Node con RLS por organización", porque las reglas viven una vez en TypeScript testeable y una fuga entre organizaciones sigue bloqueada por la base aunque falle el código.

- El navegador solo habla con el origen de Mezq. La sesión de Supabase Auth se gestiona en servidor con cookie httpOnly, `SameSite=Lax`, y protección CSRF.
- Node verifica el JWT con las claves asimétricas (JWKS), exige AAL2 y comprueba la membresía activa en cada petición.
- Node se conecta con el rol `mezq_app` (sin `BYPASSRLS`, grants mínimos). Cada transacción de negocio pasa por `withTenant(orgId)` que fija `app.org_id` con `set_config(..., true)`; las políticas comparan `organization_id` con ese valor y, si falta, no devuelven filas.
- El operador de plataforma usa el rol `mezq_operator`, sin grants sobre tablas con datos de clientes; ve uso agregado mediante vistas o funciones de totales.
- La Data API de Supabase no expone ningún esquema de Mezq y Storage no tiene políticas para `anon`/`authenticated`.

### Consequences
* Good: reglas en un lenguaje, aislamiento con defensa en profundidad, un solo dominio para el cliente.
* Bad: el servidor es el único camino de datos; su disponibilidad es la del producto.
* Neutral: las tablas de trabajos internos (cola) solo contienen identificadores y viven fuera de la RLS por organización.

## More information
Segunda opinión independiente del 2026-12-17 (sesión de análisis). JWKS: supabase.com/docs/guides/auth/signing-keys, leído 2026-12-17.