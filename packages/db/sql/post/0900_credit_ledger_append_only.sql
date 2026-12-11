-- `credit_ledger` is append-only, the same way `event_log` is
-- (0200_event_log_append_only.sql). It is the carrier's bank statement for
-- Quinn credits: a refund, an expiry or a correction is a new signed row,
-- never an edit to an old one. QUINN_BUILD_PLAN.md, "Credit model in code".
--
-- Reuses `event_log_reject_mutation()`'s idea with its own function, so the
-- error names the right table.

create or replace function credit_ledger_reject_mutation()
returns trigger
language plpgsql
as $$
begin
  raise exception
    'credit_ledger is append-only (attempted %). Append a correcting row instead.',
    tg_op
    using errcode = 'restrict_violation';
end;
$$;

drop trigger if exists credit_ledger_no_update_trg on credit_ledger;
create trigger credit_ledger_no_update_trg
  before update on credit_ledger
  for each row execute function credit_ledger_reject_mutation();

drop trigger if exists credit_ledger_no_delete_trg on credit_ledger;
create trigger credit_ledger_no_delete_trg
  before delete on credit_ledger
  for each row execute function credit_ledger_reject_mutation();

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'haulq_app') then
    revoke update, delete, truncate on credit_ledger from haulq_app;
    grant insert, select on credit_ledger to haulq_app;
  end if;
end;
$$;
