-- The operator console shows whether an administrator's account is locked, so the unlock command
-- is offered only where it applies (IDN-D15, T09 review). Only that column is added: mezq_operator
-- still reads nothing else of identity.users than the id, name, email and now the status.
grant select (status) on identity.users to mezq_operator;
