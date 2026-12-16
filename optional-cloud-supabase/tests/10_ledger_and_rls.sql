-- Run after the migration. Every check raises on failure; success prints PASS lines.
\set ON_ERROR_STOP on

grant usage on schema public to authenticated;
grant select, insert, update, delete on all tables in schema public to authenticated;
grant execute on all functions in schema public to authenticated;

insert into auth.users (id) values ('aaaaaaaa-0000-0000-0000-000000000001'), ('bbbbbbbb-0000-0000-0000-000000000002');

-- ================= user A =================
set role authenticated;
select set_config('request.jwt.claim.sub', 'aaaaaaaa-0000-0000-0000-000000000001', false);

create temp table ids (k text primary key, v uuid);
grant all on ids to authenticated;

insert into ids select 'cash',   neo_create_account('Cash', 'cash', 'EGP', false, array['كاش']);
insert into ids select 'bank',   neo_create_account('CIB', 'bank', 'EGP');
insert into ids select 'loan',   neo_create_account('Car loan', 'loan', 'EGP');

-- opening balances, income, expense, transfer
select neo_post_transaction(jsonb_build_object('type','opening_balance','description','Opening','postings',
  jsonb_build_array(jsonb_build_object('account_id',(select v from ids where k='cash'),'amount_minor',100000))));
select neo_post_transaction(jsonb_build_object('type','opening_balance','description','Opening','postings',
  jsonb_build_array(jsonb_build_object('account_id',(select v from ids where k='loan'),'amount_minor',-400000))));
insert into ids select 'exp1', neo_post_transaction(jsonb_build_object('type','expense','category','food','description','lunch','idempotency_key','m1','postings',
  jsonb_build_array(jsonb_build_object('account_id',(select v from ids where k='cash'),'amount_minor',-12000))));

do $$ begin
  assert (select balance_minor from account_balances where name='Cash') = 88000, 'balance after expense';
  raise notice 'PASS expense updates balance';
end $$;

-- idempotent retry returns the same transaction and does not double-post
do $$ declare again uuid; begin
  select neo_post_transaction(jsonb_build_object('type','expense','idempotency_key','m1','postings',
    jsonb_build_array(jsonb_build_object('account_id',(select v from ids where k='cash'),'amount_minor',-12000)))) into again;
  assert again = (select v from ids where k='exp1'), 'idempotent id';
  assert (select balance_minor from account_balances where name='Cash') = 88000, 'no double post';
  raise notice 'PASS idempotency';
end $$;

-- transfer conserves money; paying a loan is a transfer
select neo_post_transaction(jsonb_build_object('type','transfer','description','installment','postings', jsonb_build_array(
  jsonb_build_object('account_id',(select v from ids where k='cash'),'amount_minor',-30000),
  jsonb_build_object('account_id',(select v from ids where k='loan'),'amount_minor',30000))));
do $$ begin
  assert (select balance_minor from account_balances where name='Cash') = 58000, 'cash after loan payment';
  assert (select balance_minor from account_balances where name='Car loan') = -370000, 'loan owed decreased';
  assert (select sum(balance_minor) from account_balances) = 58000 - 370000, 'net worth = sum of balances';
  raise notice 'PASS transfer / liability';
end $$;

-- funds rule
do $$ begin
  begin
    perform neo_post_transaction(jsonb_build_object('type','expense','postings',
      jsonb_build_array(jsonb_build_object('account_id',(select v from ids where k='cash'),'amount_minor',-58001))));
    raise exception 'EXPECTED_FAILURE_DID_NOT_HAPPEN';
  exception when others then
    if sqlerrm like 'EXPECTED_FAILURE%' then raise; end if;
    assert sqlerrm like 'INSUFFICIENT_FUNDS%', 'wrong error: ' || sqlerrm;
  end;
  assert (select balance_minor from account_balances where name='Cash') = 58000, 'failed post must roll back fully';
  raise notice 'PASS insufficient funds rolls back';
end $$;

-- overpaying a loan is refused
do $$ begin
  begin
    perform neo_post_transaction(jsonb_build_object('type','transfer','postings', jsonb_build_array(
      jsonb_build_object('account_id',(select v from ids where k='cash'),'amount_minor',-1000),
      jsonb_build_object('account_id',(select v from ids where k='loan'),'amount_minor',1000000))));
    raise exception 'EXPECTED_FAILURE_DID_NOT_HAPPEN';
  exception when others then
    if sqlerrm like 'EXPECTED_FAILURE%' then raise; end if;
  end;
  raise notice 'PASS unbalanced / overpaid transfer refused';
end $$;

-- immutability, layer 1: users have no UPDATE/DELETE policy on the ledger, so these touch zero rows
do $$ declare n int; begin
  update transactions set description = 'hacked'; get diagnostics n = row_count; assert n = 0, 'user update blocked';
  delete from postings;                            get diagnostics n = row_count; assert n = 0, 'user delete blocked';
  delete from audit_log;                           get diagnostics n = row_count; assert n = 0, 'user audit delete blocked';
  assert (select count(*) from transactions where description = 'hacked') = 0, 'unchanged';
  raise notice 'PASS users cannot rewrite the ledger (RLS)';
end $$;

-- immutability, layer 2: even the table owner (RLS bypass) is stopped by triggers
reset role;
do $$ begin
  begin update transactions set description = 'hacked'; raise exception 'EXPECTED_FAILURE_DID_NOT_HAPPEN';
  exception when others then if sqlerrm like 'EXPECTED_FAILURE%' then raise; end if; end;
  begin delete from postings; raise exception 'EXPECTED_FAILURE_DID_NOT_HAPPEN';
  exception when others then if sqlerrm like 'EXPECTED_FAILURE%' then raise; end if; end;
  begin delete from audit_log; raise exception 'EXPECTED_FAILURE_DID_NOT_HAPPEN';
  exception when others then if sqlerrm like 'EXPECTED_FAILURE%' then raise; end if; end;
  raise notice 'PASS ledger is append-only (triggers)';
end $$;
set role authenticated;

-- reversal: exact negation, once only
do $$ declare rev uuid; begin
  rev := neo_post_transaction(jsonb_build_object('type','reversal','description','Reversal: typo',
    'reverses_id',(select v from ids where k='exp1'),'postings',
    jsonb_build_array(jsonb_build_object('account_id',(select v from ids where k='cash'),'amount_minor',12000))));
  assert (select balance_minor from account_balances where name='Cash') = 70000, 'reversal restores';
  begin
    perform neo_post_transaction(jsonb_build_object('type','reversal','reverses_id',(select v from ids where k='exp1'),'postings',
      jsonb_build_array(jsonb_build_object('account_id',(select v from ids where k='cash'),'amount_minor',12000))));
    raise exception 'EXPECTED_FAILURE_DID_NOT_HAPPEN';
  exception when others then if sqlerrm like 'EXPECTED_FAILURE%' then raise; end if; end;
  begin
    perform neo_post_transaction(jsonb_build_object('type','reversal','reverses_id',(select v from ids where k='exp1'),'postings',
      jsonb_build_array(jsonb_build_object('account_id',(select v from ids where k='cash'),'amount_minor',999))));
    raise exception 'EXPECTED_FAILURE_DID_NOT_HAPPEN';
  exception when others then if sqlerrm like 'EXPECTED_FAILURE%' then raise; end if; end;
  assert (select count(*) from audit_log where action='reverse') = 1, 'audited';
  raise notice 'PASS reversal exact, single, audited';
end $$;

-- ================= user B: isolation =================
select set_config('request.jwt.claim.sub', 'bbbbbbbb-0000-0000-0000-000000000002', false);
do $$ begin
  assert (select count(*) from accounts) = 0, 'B sees none of A accounts';
  assert (select count(*) from transactions) = 0, 'B sees none of A transactions';
  assert (select count(*) from postings) = 0, 'B sees none of A postings';
  begin
    perform neo_post_transaction(jsonb_build_object('type','income','postings',
      jsonb_build_array(jsonb_build_object('account_id',(select v from ids where k='cash'),'amount_minor',5))));
    raise exception 'EXPECTED_FAILURE_DID_NOT_HAPPEN';
  exception when others then if sqlerrm like 'EXPECTED_FAILURE%' then raise; end if; end;
  raise notice 'PASS row-level security isolates users';
end $$;

-- ================= user A: export & purge =================
select set_config('request.jwt.claim.sub', 'aaaaaaaa-0000-0000-0000-000000000001', false);
do $$ begin
  assert jsonb_array_length(neo_export_my_data()->'transactions') >= 5, 'export has transactions';
  perform neo_purge_my_data();
  assert (select count(*) from transactions) = 0 and (select count(*) from accounts) = 0, 'purged';
  raise notice 'PASS export and explicit purge';
end $$;
