-- A transaction left open by a process that froze or vanished kept its locks for as long as the
-- database took to notice, and whoever waited for them held a connection meanwhile. The head of the
-- platform audit stream is one row that every sign-in locks (AUD-D2), so one such transaction stopped
-- the sign-ins of every organization.
-- A wait for a lock ends after 10 s: every command's transaction takes well under a second. An idle
-- transaction ends after 60 s: the longest legitimate one is the queue's failure reconciliation, idle
-- while its handler runs its own queries and deletes from Storage, once or twice at the same time:
-- each deletion gives up after 20 s (kernel/storage.ts), which leaves 40 s for the queries.
-- Role settings, not connection options: the transaction pooler opens its connections as these roles.
alter role mezq_app set lock_timeout = '10s';
alter role mezq_app set idle_in_transaction_session_timeout = '60s';
alter role mezq_operator set lock_timeout = '10s';
alter role mezq_operator set idle_in_transaction_session_timeout = '60s';
