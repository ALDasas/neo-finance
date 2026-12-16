-- NEO core schema. Money is always bigint minor units + ISO currency (never float/numeric math in app code).
-- Liability accounts hold NEGATIVE balances (you owe); net worth = sum of balances.
-- The ledger is append-only: UPDATE/DELETE on transactions, postings and audit_log are blocked by triggers.

create extension if not exists pgcrypto;

-- ---------- enums ----------
create type account_kind as enum ('cash','bank','wallet','crypto','other_asset','loan','debt','installment');
create type tx_type as enum ('income','expense','transfer','adjustment','reversal','opening_balance');
create type tx_source as enum ('chat','manual','system');

-- ---------- tables ----------
create table user_settings (
  user_id uuid primary key default auth.uid() references auth.users(id) on delete cascade,
  default_currency char(3) not null default 'EGP',
  language text not null default 'ar' check (language in ('ar','en')),
  timezone text not null default 'Africa/Cairo',
  default_account_id uuid,
  emergency_months smallint not null default 3 check (emergency_months between 1 and 24),
  created_at timestamptz not null default now()
);

create table accounts (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  name text not null check (length(btrim(name)) > 0),
  kind account_kind not null,
  currency char(3) not null check (currency in ('EGP','USD','EUR','GBP','SAR','AED','KWD','BHD')),
  allow_negative boolean not null default false,
  aliases text[] not null default '{}',
  archived_at timestamptz,
  created_at timestamptz not null default now(),
  unique (user_id, name),
  unique (id, user_id)
);

create table transactions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  type tx_type not null,
  category text,
  description text not null default '',
  note text,
  occurred_at timestamptz not null,
  created_at timestamptz not null default now(),
  reverses_id uuid references transactions(id),
  corrects_id uuid references transactions(id),
  idempotency_key text,
  source tx_source not null default 'manual',
  attachment_path text,
  unique (id, user_id),
  unique (user_id, idempotency_key),
  unique (reverses_id)                       -- a transaction can be reversed at most once
);
create index transactions_user_time on transactions (user_id, occurred_at desc);

create table postings (
  id bigint generated always as identity primary key,
  transaction_id uuid not null,
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  account_id uuid not null,
  amount_minor bigint not null check (amount_minor <> 0),
  foreign key (transaction_id, user_id) references transactions (id, user_id),
  foreign key (account_id, user_id) references accounts (id, user_id)   -- a posting can only touch the owner's accounts
);
create index postings_account on postings (account_id);
create index postings_tx on postings (transaction_id);

create table audit_log (
  id bigint generated always as identity primary key,
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  at timestamptz not null default now(),
  action text not null check (action in ('account_created','post','reverse','correct','purge_requested','export')),
  transaction_id uuid,
  detail text not null default ''
);

create table goals (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  name text not null,
  currency char(3) not null default 'EGP',
  target_minor bigint not null check (target_minor > 0),
  saved_minor bigint not null default 0 check (saved_minor >= 0),
  target_date date,
  created_at timestamptz not null default now(),
  completed_at timestamptz
);

create table recurring_rules (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  account_id uuid not null,
  name text not null,
  amount_minor bigint not null check (amount_minor > 0),
  category text not null default 'subscriptions',
  frequency text not null check (frequency in ('weekly','monthly','yearly')),
  next_due date not null,
  active boolean not null default true,
  created_at timestamptz not null default now(),
  foreign key (account_id, user_id) references accounts (id, user_id)
);

create table chat_messages (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  role text not null check (role in ('user','assistant')),
  content text not null,
  transaction_id uuid,
  created_at timestamptz not null default now()
);

-- ---------- immutability ----------
create or replace function neo_block_mutation() returns trigger
language plpgsql as $$
begin
  -- neo_purge_my_data() sets this for its own transaction only (user-requested full deletion).
  if current_setting('neo.allow_purge', true) = 'on' then
    if tg_op = 'DELETE' then return old; end if;
    return new;
  end if;
  raise exception 'NEO ledger is append-only: % on % is not allowed (post a reversal instead)', tg_op, tg_table_name
    using errcode = 'restrict_violation';
end $$;

create trigger transactions_immutable before update or delete on transactions
  for each row execute function neo_block_mutation();
create trigger postings_immutable before update or delete on postings
  for each row execute function neo_block_mutation();
create trigger audit_immutable before update or delete on audit_log
  for each row execute function neo_block_mutation();

-- ---------- balances ----------
create view account_balances with (security_invoker = true) as
select a.id as account_id, a.user_id, a.name, a.kind, a.currency,
       coalesce(sum(p.amount_minor), 0)::bigint as balance_minor
from accounts a
left join postings p on p.account_id = a.id
group by a.id;

-- ---------- atomic posting ----------
-- p_tx = {
--   "type": "income|expense|transfer|adjustment|reversal|opening_balance",
--   "category": "...", "description": "...", "note": "...", "occurred_at": "ISO", "source": "chat|manual|system",
--   "idempotency_key": "...", "reverses_id": "uuid", "corrects_id": "uuid",
--   "postings": [ {"account_id": "uuid", "amount_minor": 12345}, ... ]
-- }
-- The app's TypeScript engine builds and validates postings; this function re-checks the invariants that
-- must never be violated even by a buggy client: ownership (via RLS + composite FKs), same-currency
-- transfers net to zero, funds rules, one reversal per transaction, exact-negation reversals.
create or replace function neo_post_transaction(p_tx jsonb) returns uuid
language plpgsql security invoker as $$
declare
  v_uid uuid := auth.uid();
  v_id uuid;
  v_existing uuid;
  v_type tx_type := (p_tx->>'type')::tx_type;
  v_post jsonb;
  v_acct accounts%rowtype;
  v_bal bigint;
  v_amt bigint;
  v_count int := 0;
  v_currencies int;
  v_sum bigint;
begin
  if v_uid is null then raise exception 'not authenticated' using errcode = '28000'; end if;
  if jsonb_typeof(p_tx->'postings') <> 'array' or jsonb_array_length(p_tx->'postings') = 0 then
    raise exception 'transaction needs at least one posting';
  end if;

  -- idempotent retry (offline queue): same key returns the original transaction
  if p_tx->>'idempotency_key' is not null then
    select id into v_existing from transactions
      where user_id = v_uid and idempotency_key = p_tx->>'idempotency_key';
    if found then return v_existing; end if;
  end if;

  -- serialize concurrent posts per user so funds checks cannot race
  perform pg_advisory_xact_lock(hashtextextended(v_uid::text, 0));

  insert into transactions (user_id, type, category, description, note, occurred_at, reverses_id, corrects_id, idempotency_key, source)
  values (v_uid, v_type, p_tx->>'category', coalesce(p_tx->>'description',''), p_tx->>'note',
          coalesce((p_tx->>'occurred_at')::timestamptz, now()),
          nullif(p_tx->>'reverses_id','')::uuid, nullif(p_tx->>'corrects_id','')::uuid,
          p_tx->>'idempotency_key', coalesce((p_tx->>'source')::tx_source, 'manual'))
  returning id into v_id;

  for v_post in select * from jsonb_array_elements(p_tx->'postings') loop
    v_amt := (v_post->>'amount_minor')::bigint;
    select * into v_acct from accounts where id = (v_post->>'account_id')::uuid;   -- RLS hides other users' accounts
    if not found then raise exception 'unknown account %', v_post->>'account_id'; end if;

    insert into postings (transaction_id, user_id, account_id, amount_minor) values (v_id, v_uid, v_acct.id, v_amt);
    v_count := v_count + 1;

    -- funds rules (reversals and adjustments are always allowed: history repair must not be blocked)
    if v_type not in ('reversal','adjustment') and not v_acct.allow_negative then
      select coalesce(sum(amount_minor),0) into v_bal from postings where account_id = v_acct.id;  -- includes the row just inserted
      if v_acct.kind not in ('loan','debt','installment') and v_amt < 0 and v_bal < 0 then
        raise exception 'INSUFFICIENT_FUNDS: %', v_acct.name using errcode = 'check_violation';
      elsif v_acct.kind in ('loan','debt','installment') and v_amt > 0 and v_bal > 0 then
        raise exception 'OVERPAYMENT: %', v_acct.name using errcode = 'check_violation';
      end if;
    end if;
  end loop;

  -- same-currency transfers must conserve money
  if v_type = 'transfer' then
    select count(distinct a.currency), coalesce(sum(p.amount_minor),0)
      into v_currencies, v_sum
      from postings p join accounts a on a.id = p.account_id where p.transaction_id = v_id;
    if v_count <> 2 then raise exception 'a transfer has exactly two postings'; end if;
    if v_currencies = 1 and v_sum <> 0 then raise exception 'transfer does not net to zero'; end if;
  elsif v_type in ('income','expense','adjustment','opening_balance') and v_count <> 1 then
    raise exception '% has exactly one posting', v_type;
  end if;

  -- reversals must exactly negate the original
  if v_type = 'reversal' then
    if p_tx->>'reverses_id' is null then raise exception 'reversal needs reverses_id'; end if;
    if exists (
      select 1 from (
        select account_id, amount_minor from postings where transaction_id = (p_tx->>'reverses_id')::uuid
        union all
        select account_id, amount_minor from postings where transaction_id = v_id
      ) x group by account_id having sum(amount_minor) <> 0
    ) or (select count(*) from postings where transaction_id = (p_tx->>'reverses_id')::uuid) <> v_count then
      raise exception 'reversal must exactly negate the original postings';
    end if;
  end if;

  insert into audit_log (user_id, action, transaction_id, detail)
  values (v_uid,
          case when v_type = 'reversal' then 'reverse' when p_tx->>'corrects_id' is not null then 'correct' else 'post' end,
          v_id, v_type::text || ' ' || coalesce(p_tx->>'description',''));
  return v_id;
end $$;

create or replace function neo_create_account(p_name text, p_kind account_kind, p_currency char(3),
                                              p_allow_negative boolean default false, p_aliases text[] default '{}')
returns uuid language plpgsql security invoker as $$
declare v_id uuid;
begin
  insert into accounts (name, kind, currency, allow_negative, aliases)
  values (p_name, p_kind, p_currency, p_allow_negative, p_aliases) returning id into v_id;
  insert into audit_log (action, detail) values ('account_created', p_name);
  return v_id;
end $$;

-- ---------- privacy: export & purge ----------
create or replace function neo_export_my_data() returns jsonb
language sql security invoker stable as $$
  select jsonb_build_object(
    'accounts',     coalesce((select jsonb_agg(to_jsonb(a)) from accounts a), '[]'),
    'transactions', coalesce((select jsonb_agg(to_jsonb(t)) from transactions t), '[]'),
    'postings',     coalesce((select jsonb_agg(to_jsonb(p)) from postings p), '[]'),
    'goals',        coalesce((select jsonb_agg(to_jsonb(g)) from goals g), '[]'),
    'recurring',    coalesce((select jsonb_agg(to_jsonb(r)) from recurring_rules r), '[]'),
    'audit_log',    coalesce((select jsonb_agg(to_jsonb(l)) from audit_log l), '[]')
  );
$$;

-- Permanently deletes the caller's financial data. Only reachable when the user explicitly invokes it
-- (the app must show a confirmation first). Call this BEFORE deleting the auth user.
create or replace function neo_purge_my_data() returns void
language plpgsql security definer set search_path = public as $$
declare v_uid uuid := auth.uid();
begin
  if v_uid is null then raise exception 'not authenticated' using errcode = '28000'; end if;
  perform set_config('neo.allow_purge', 'on', true);          -- transaction-local
  delete from chat_messages where user_id = v_uid;
  delete from recurring_rules where user_id = v_uid;
  delete from goals where user_id = v_uid;
  delete from postings where user_id = v_uid;
  update transactions set reverses_id = null, corrects_id = null where user_id = v_uid;  -- break self-references
  delete from transactions where user_id = v_uid;
  delete from accounts where user_id = v_uid;
  delete from audit_log where user_id = v_uid;
  delete from user_settings where user_id = v_uid;
end $$;
revoke all on function neo_purge_my_data() from public;
grant execute on function neo_purge_my_data() to authenticated;

-- ---------- row level security ----------
alter table user_settings   enable row level security;
alter table accounts        enable row level security;
alter table transactions    enable row level security;
alter table postings        enable row level security;
alter table audit_log       enable row level security;
alter table goals           enable row level security;
alter table recurring_rules enable row level security;
alter table chat_messages   enable row level security;

create policy own_select on user_settings for select using (user_id = auth.uid());
create policy own_insert on user_settings for insert with check (user_id = auth.uid());
create policy own_update on user_settings for update using (user_id = auth.uid()) with check (user_id = auth.uid());

create policy own_select on accounts for select using (user_id = auth.uid());
create policy own_insert on accounts for insert with check (user_id = auth.uid());
create policy own_update on accounts for update using (user_id = auth.uid()) with check (user_id = auth.uid());
-- no delete policy on accounts: archive instead

create policy own_select on transactions for select using (user_id = auth.uid());
create policy own_insert on transactions for insert with check (user_id = auth.uid());
create policy own_select on postings for select using (user_id = auth.uid());
create policy own_insert on postings for insert with check (user_id = auth.uid());
create policy own_select on audit_log for select using (user_id = auth.uid());
create policy own_insert on audit_log for insert with check (user_id = auth.uid());
-- no update/delete policies on the ledger tables: combined with the triggers, history cannot be rewritten

create policy own_all on goals           for all using (user_id = auth.uid()) with check (user_id = auth.uid());
create policy own_all on recurring_rules for all using (user_id = auth.uid()) with check (user_id = auth.uid());
create policy own_all on chat_messages   for all using (user_id = auth.uid()) with check (user_id = auth.uid());

revoke all on all tables in schema public from anon;
