-- Each claim gets an owner token generated here, separate from the attempt counter: releasing a job
-- gives its attempt back, so the attempt number alone could match a later claim and let a late write
-- of the previous owner through. heartbeat, complete, fail and release all require the token.
alter table kernel.jobs add column claim_token uuid;

update kernel.jobs set claim_token = gen_random_uuid() where state = 'running';

alter table kernel.jobs
  add constraint jobs_claim_token_check check ((state = 'running') = (claim_token is not null));