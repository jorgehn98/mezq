-- The platform's scope of knowledge (KNW-D1): writing the corpus needs no organization in scope and,
-- if a user is in scope, the marker that only kernel/tenant.ts withPlatform() sets (an operator's
-- command). A user's own scope (withUser, before choosing an organization) still reads the corpus
-- through the *_corpus_read policies, but is no longer the platform's.
alter policy texts_platform on knowledge.texts
  using (organization_id is null and nullif(current_setting('app.org_id', true), '') is null
    and (nullif(current_setting('app.user_id', true), '') is null or current_setting('app.platform', true) = 'on'))
  with check (organization_id is null and nullif(current_setting('app.org_id', true), '') is null
    and (nullif(current_setting('app.user_id', true), '') is null or current_setting('app.platform', true) = 'on'));
alter policy chunks_platform on knowledge.chunks
  using (organization_id is null and nullif(current_setting('app.org_id', true), '') is null
    and (nullif(current_setting('app.user_id', true), '') is null or current_setting('app.platform', true) = 'on'))
  with check (organization_id is null and nullif(current_setting('app.org_id', true), '') is null
    and (nullif(current_setting('app.user_id', true), '') is null or current_setting('app.platform', true) = 'on'));
alter policy embeddings_platform on knowledge.embeddings
  using (organization_id is null and nullif(current_setting('app.org_id', true), '') is null
    and (nullif(current_setting('app.user_id', true), '') is null or current_setting('app.platform', true) = 'on'))
  with check (organization_id is null and nullif(current_setting('app.org_id', true), '') is null
    and (nullif(current_setting('app.user_id', true), '') is null or current_setting('app.platform', true) = 'on'));
