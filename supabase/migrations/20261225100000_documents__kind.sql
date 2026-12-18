-- What a document is (decision 0015, DOC-D10): an SOP of the organization or any other document. E4
-- searches every current SOP (the latest version with text of each `sop` document) besides a case's
-- own documents; a member changes the kind with an audited command, so only the column `kind` moves.
alter table documents.documents add column kind text not null default 'other' check (kind in ('sop', 'other'));
-- currentSops: the organization's SOPs.
create index documents_sop_idx on documents.documents (organization_id) where kind = 'sop';

grant update (kind) on documents.documents to mezq_app;
