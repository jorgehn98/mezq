---
status: accepted
date: 2026-12-17
decision-makers: [Propietario]
revisit-if: Railway o Supabase cambian región UE, DPA o precios de forma material; un cliente exige su propio tenant cloud.
---
# 0001. Plataforma: Supabase UE + un servicio Node en Railway UE

## Context and problem statement
V1 trata documentos GMP reales (brief). Todo procesamiento debe ocurrir en la UE, con pocos servicios que una persona pueda operar. El legacy repartía lógica entre Edge Functions Deno y Vercel Node, y el DPA de Vercel no admite datos sensibles en sus funciones.

## Considered options
* Supabase UE (Postgres, Auth, Storage) + un servicio Node en Railway UE.
* Supabase + Vercel (como el legacy).
* Todo en Supabase (Edge Functions).

## Decision outcome
Elegida: "Supabase UE + Railway UE", porque concentra la lógica en un runtime Node dentro de la UE y deja a Supabase como Postgres, Auth y Storage gestionados.

- Supabase: región específica Frankfurt `eu-central-1` (no la genérica "Europe"), plan Pro, PITR de 7 días antes del primer dato real.
- Railway: plan Pro, región `EU West Metal` (Ámsterdam), servicios `app` (Node) y `clamav` en la red privada.
- Vercel no aloja nada de V1.

### Consequences
* Good: un runtime, un despliegue, datos y cómputo en la UE.
* Bad: dos proveedores UE distintos (Frankfurt–Ámsterdam, unos 10 ms); SOC 2 de Supabase solo descargable en plan Team (599 $/mes) si un cliente lo exige.
* Neutral: la Data API de Supabase no se expone (ver 0002).

## More information
Verificado 2026-12-17: supabase.com/docs/guides/platform/regions, supabase.com/pricing, docs.railway.com/deployments/regions, railway.com/pricing, railway.com/legal/dpa.