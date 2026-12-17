-- mezq_app may use the types and operators of the extensions Supabase installs in its extensions
-- schema, pgvector's vector first (decision 0014). USAGE only: no CREATE, and nothing else in that
-- schema. A permanent exception in ratchet.json, approved by the owner on 2026-12-17.
grant usage on schema extensions to mezq_app;
