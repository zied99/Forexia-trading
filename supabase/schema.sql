-- Forexia : base de données en ligne (Supabase).
-- À exécuter une seule fois : Supabase → SQL Editor → New query → coller ce fichier → Run.
-- Chaque compte ne peut lire et modifier que ses propres lignes (Row Level Security).
-- Le script peut être relancé sans risque (aucune donnée n'est effacée).

create table if not exists public.strategies (
  user_id    uuid        not null default auth.uid() references auth.users (id) on delete cascade,
  name       text        not null check (char_length(name) between 1 and 120),
  data       jsonb       not null,
  updated_at timestamptz not null default now(),
  primary key (user_id, name)
);

create table if not exists public.simulations (
  user_id uuid        not null default auth.uid() references auth.users (id) on delete cascade,
  key     text        not null check (char_length(key) between 1 and 300),
  at      timestamptz not null,
  name    text,
  pair    text,
  data    jsonb       not null,
  primary key (user_id, key)
);
create index if not exists simulations_user_at on public.simulations (user_id, at);

create table if not exists public.events (
  id      bigint generated always as identity primary key,
  user_id uuid        not null default auth.uid() references auth.users (id) on delete cascade,
  at      timestamptz not null default now(),
  type    text        not null check (char_length(type) between 1 and 60),
  summary text,
  data    jsonb
);
create index if not exists events_user_id on public.events (user_id, id desc);

create table if not exists public.settings (
  user_id    uuid primary key default auth.uid() references auth.users (id) on delete cascade,
  data       jsonb       not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);

-- Sécurité : accès réservé au propriétaire de chaque ligne.
alter table public.strategies  enable row level security;
alter table public.simulations enable row level security;
alter table public.events      enable row level security;
alter table public.settings    enable row level security;

drop policy if exists "Forexia : mes stratégies"  on public.strategies;
drop policy if exists "Forexia : mes simulations" on public.simulations;
drop policy if exists "Forexia : mon journal"     on public.events;
drop policy if exists "Forexia : mes réglages"    on public.settings;

create policy "Forexia : mes stratégies"  on public.strategies  for all to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());
create policy "Forexia : mes simulations" on public.simulations for all to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());
create policy "Forexia : mon journal"     on public.events      for all to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());
create policy "Forexia : mes réglages"    on public.settings    for all to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());

-- Aucun accès sans être connecté.
revoke all on public.strategies, public.simulations, public.events, public.settings from anon;
grant select, insert, update, delete on public.strategies, public.simulations, public.events, public.settings to authenticated;

-- Demande à l'API de Supabase de prendre en compte les nouvelles tables tout de suite.
notify pgrst, 'reload schema';

-- Plans d'investissement publiés pour la page client (« ⭐ Mettre en avant » dans Forexia).
-- Lecture : tout compte connecté (les clients) voit les plans publiés ; écriture : seulement le compte qui les a publiés.
create table if not exists public.plans (
  id         text primary key check (char_length(id) between 1 and 120),
  owner      uuid        not null default auth.uid() references auth.users (id) on delete cascade,
  data       jsonb       not null,
  published  boolean     not null default true,
  updated_at timestamptz not null default now()
);
alter table public.plans enable row level security;
drop policy if exists "Forexia : plans publiés (lecture)" on public.plans;
drop policy if exists "Forexia : mes plans (écriture)"     on public.plans;
create policy "Forexia : plans publiés (lecture)" on public.plans for select to authenticated using (published or owner = auth.uid());
create policy "Forexia : mes plans (écriture)"     on public.plans for all    to authenticated using (owner = auth.uid()) with check (owner = auth.uid());
revoke all on public.plans from anon;
grant select, insert, update, delete on public.plans to authenticated;

-- ============================================================================
-- Trading réel (étape 1 : observation). Le PC Windows fait tourner l'agent Forexia (bridge/forexia_agent.py),
-- qui lit MT5 et dépose ici l'état du compte et chaque opération. L'agent a son propre compte Supabase :
-- il ne voit que sa machine, et la machine n'apparaît chez vous qu'après saisie de son code d'appairage
-- dans la page admin (admin.html).
-- ============================================================================
create table if not exists public.machines (
  id         text primary key check (char_length(id) between 6 and 40),
  agent      uuid        not null default auth.uid() references auth.users (id) on delete cascade,
  owner      uuid        references auth.users (id) on delete cascade,
  pair_code  text,
  pair_until timestamptz,
  name       text        check (char_length(name) <= 80),
  info       jsonb       not null default '{}'::jsonb,   -- compte MT5 : solde, marge, mode hedging…
  positions  jsonb       not null default '[]'::jsonb,   -- positions ouvertes
  seen_at    timestamptz,
  created_at timestamptz not null default now()
);

alter table public.machines add column if not exists pair_until timestamptz;

-- opérations MT5 (une ligne par transaction ; le ticket MT5 garantit qu'aucune n'est comptée deux fois)
create table if not exists public.trade_ops (
  machine_id  text        not null references public.machines (id) on delete cascade,
  ticket      bigint      not null,
  at          timestamptz not null,
  magic       bigint      not null default 0,
  symbol      text,
  kind        text,        -- achat, vente, solde, crédit, frais…
  entry       text,        -- in, out, inout, out_by
  volume      double precision,
  price       double precision,
  profit      double precision not null default 0,
  swap        double precision not null default 0,
  commission  double precision not null default 0,
  fee         double precision not null default 0,
  position_id bigint,
  order_id    bigint,
  comment     text,
  primary key (machine_id, ticket)
);
create index if not exists trade_ops_magic on public.trade_ops (machine_id, magic, at);
create index if not exists trade_ops_at on public.trade_ops (machine_id, at desc);

-- photos régulières du compte (courbe de valeur, future barre de progression)
create table if not exists public.trade_snaps (
  machine_id text        not null references public.machines (id) on delete cascade,
  at         timestamptz not null,
  data       jsonb       not null,
  primary key (machine_id, at)
);

-- plans en cours sur une machine (étape 1 : rattachement manuel d'un numéro magique à un plan)
create table if not exists public.activations (
  id         text primary key default gen_random_uuid()::text,
  owner      uuid        not null default auth.uid() references auth.users (id) on delete cascade,
  machine_id text        not null references public.machines (id) on delete cascade,
  magic      bigint      not null,
  plan_id    text,
  label      text        check (char_length(label) <= 120),
  capital    double precision,
  status     text        not null default 'manuel',
  started_at timestamptz not null default now(),
  data       jsonb       not null default '{}'::jsonb,
  unique (machine_id, magic)
);

create or replace function public.machine_role(mid text) returns text
language sql stable security definer set search_path = public as $$
  select case when m.owner = auth.uid() then 'owner' when m.agent = auth.uid() then 'agent' end
  from public.machines m where m.id = mid
$$;

-- La page admin rattache une machine à votre compte avec le code affiché par l'agent (valable 24 h, renouvelé par l'agent).
create or replace function public.claim_machine(code text) returns text
language plpgsql security definer set search_path = public as $$
declare mid text;
begin
  if auth.uid() is null then raise exception 'Non connecté.'; end if;
  update public.machines set owner = auth.uid(), pair_code = null, pair_until = null
   where pair_code = upper(trim(code)) and owner is null and pair_until > now()
   returning id into mid;
  if mid is null then raise exception 'Code inconnu ou expiré : relancez l''agent pour en obtenir un nouveau.'; end if;
  return mid;
end $$;

alter table public.machines    enable row level security;
alter table public.trade_ops   enable row level security;
alter table public.trade_snaps enable row level security;
alter table public.activations enable row level security;

drop policy if exists "Forexia : machines (lecture)"      on public.machines;
drop policy if exists "Forexia : machines (agent crée)"   on public.machines;
drop policy if exists "Forexia : machines (mise à jour)"  on public.machines;
drop policy if exists "Forexia : machines (suppression)"  on public.machines;
create policy "Forexia : machines (lecture)"     on public.machines for select to authenticated using (owner = auth.uid() or agent = auth.uid());
create policy "Forexia : machines (agent crée)"  on public.machines for insert to authenticated with check (agent = auth.uid() and owner is null);
create policy "Forexia : machines (mise à jour)" on public.machines for update to authenticated using (owner = auth.uid() or agent = auth.uid()) with check (owner = auth.uid() or agent = auth.uid());
create policy "Forexia : machines (suppression)" on public.machines for delete to authenticated using (owner = auth.uid());

drop policy if exists "Forexia : opérations (lecture)"   on public.trade_ops;
drop policy if exists "Forexia : opérations (agent)"     on public.trade_ops;
drop policy if exists "Forexia : opérations (agent maj)" on public.trade_ops;
drop policy if exists "Forexia : opérations (suppression)" on public.trade_ops;
create policy "Forexia : opérations (lecture)"     on public.trade_ops for select to authenticated using (public.machine_role(machine_id) is not null);
create policy "Forexia : opérations (agent)"       on public.trade_ops for insert to authenticated with check (public.machine_role(machine_id) = 'agent');
create policy "Forexia : opérations (agent maj)"   on public.trade_ops for update to authenticated using (public.machine_role(machine_id) = 'agent') with check (public.machine_role(machine_id) = 'agent');
create policy "Forexia : opérations (suppression)" on public.trade_ops for delete to authenticated using (public.machine_role(machine_id) = 'owner');

drop policy if exists "Forexia : photos (lecture)"   on public.trade_snaps;
drop policy if exists "Forexia : photos (agent)"     on public.trade_snaps;
drop policy if exists "Forexia : photos (agent maj)" on public.trade_snaps;
drop policy if exists "Forexia : photos (suppression)" on public.trade_snaps;
create policy "Forexia : photos (lecture)"     on public.trade_snaps for select to authenticated using (public.machine_role(machine_id) is not null);
create policy "Forexia : photos (agent)"       on public.trade_snaps for insert to authenticated with check (public.machine_role(machine_id) = 'agent');
create policy "Forexia : photos (agent maj)"   on public.trade_snaps for update to authenticated using (public.machine_role(machine_id) = 'agent') with check (public.machine_role(machine_id) = 'agent');
create policy "Forexia : photos (suppression)" on public.trade_snaps for delete to authenticated using (public.machine_role(machine_id) = 'owner');

drop policy if exists "Forexia : activations (propriétaire)" on public.activations;
drop policy if exists "Forexia : activations (agent lit)"    on public.activations;
create policy "Forexia : activations (propriétaire)" on public.activations for all to authenticated
  using (owner = auth.uid() and public.machine_role(machine_id) = 'owner') with check (owner = auth.uid() and public.machine_role(machine_id) = 'owner');
create policy "Forexia : activations (agent lit)" on public.activations for select to authenticated using (public.machine_role(machine_id) = 'agent');

revoke all on public.machines, public.trade_ops, public.trade_snaps, public.activations from anon;
revoke all on public.machines from authenticated;
grant select, insert, delete on public.machines to authenticated;
-- personne ne change « agent » ni « owner » directement (le rattachement passe par claim_machine)
grant update (name, info, positions, seen_at, pair_code, pair_until) on public.machines to authenticated;
grant select, insert, update, delete on public.trade_ops, public.trade_snaps, public.activations to authenticated;
revoke all on function public.claim_machine(text) from public, anon;
grant execute on function public.claim_machine(text) to authenticated;
grant execute on function public.machine_role(text) to authenticated;

notify pgrst, 'reload schema';

-- ============================================================================
-- Trading réel, étape 2 : lancement automatique des plans par l'agent.
-- Le client active un plan (activations.mode = 'auto') ; l'agent vérifie les conditions, compile l'EA du plan
-- (table plan_eas, remplie par « ⭐ Mettre en avant »), l'ouvre sur un graphique MT5 et rend compte (agent_report).
-- « desired » est ce qui est demandé (run / pause / stop), « status » ce que l'agent constate.
-- ============================================================================
alter table public.activations add column if not exists mode       text        not null default 'manuel';
alter table public.activations add column if not exists desired    text        not null default 'run';
alter table public.activations add column if not exists reason     text;
alter table public.activations add column if not exists approved_at timestamptz;
alter table public.activations add column if not exists close_at   timestamptz;  -- demande de fermeture des positions
alter table public.activations add column if not exists agent_state jsonb      not null default '{}'::jsonb;
alter table public.activations add column if not exists updated_at timestamptz not null default now();
alter table public.activations alter column magic drop not null;
do $$ begin
  alter table public.activations add constraint activations_desired check (desired in ('run', 'pause', 'stop'));
exception when duplicate_object then null; end $$;

-- numéro magique attribué automatiquement aux plans lancés par l'agent (à partir de 5001, jamais déjà utilisé)
create or replace function public.activation_magic() returns trigger
language plpgsql security definer set search_path = public as $$
declare m bigint;
begin
  if new.magic is null then
    select greatest(coalesce(max(a.magic), 5000), 5000) + 1 into m from public.activations a where a.machine_id = new.machine_id and a.magic >= 5000;
    while exists (select 1 from public.activations a where a.machine_id = new.machine_id and a.magic = m)
       or exists (select 1 from public.trade_ops o where o.machine_id = new.machine_id and o.magic = m) loop
      m := m + 1;
    end loop;
    new.magic := m;
  end if;
  return new;
end $$;
drop trigger if exists activations_magic on public.activations;
create trigger activations_magic before insert on public.activations for each row execute function public.activation_magic();

-- l'agent rend compte d'une activation de sa machine (il ne peut changer que l'état constaté, ou arrêter le plan)
create or replace function public.agent_report(p_id text, p_status text, p_reason text, p_state jsonb, p_stop boolean default false) returns void
language plpgsql security definer set search_path = public as $$
begin
  update public.activations a
     set status = left(p_status, 30), reason = left(p_reason, 500), agent_state = coalesce(p_state, a.agent_state), updated_at = now(),
         desired = case when p_stop then 'stop' else a.desired end
   where a.id = p_id and public.machine_role(a.machine_id) = 'agent';
  if not found then raise exception 'Activation inconnue pour cet agent.'; end if;
end $$;
revoke all on function public.agent_report(text, text, text, jsonb, boolean) from public, anon;
grant execute on function public.agent_report(text, text, text, jsonb, boolean) to authenticated;

-- réglages d'une machine (page admin) : compte réel autorisé, validation manuelle, arrêt d'urgence
create table if not exists public.machine_settings (
  machine_id        text primary key references public.machines (id) on delete cascade,
  allow_real        boolean     not null default false,
  manual_validation boolean     not null default false,
  halt              boolean     not null default false,
  updated_at        timestamptz not null default now()
);
-- mise à jour de l'agent demandée depuis la page admin
alter table public.machine_settings add column if not exists update_request timestamptz;
alter table public.machine_settings enable row level security;
drop policy if exists "Forexia : réglages machine (propriétaire)" on public.machine_settings;
drop policy if exists "Forexia : réglages machine (agent lit)"    on public.machine_settings;
create policy "Forexia : réglages machine (propriétaire)" on public.machine_settings for all to authenticated
  using (public.machine_role(machine_id) = 'owner') with check (public.machine_role(machine_id) = 'owner');
create policy "Forexia : réglages machine (agent lit)" on public.machine_settings for select to authenticated using (public.machine_role(machine_id) = 'agent');
revoke all on public.machine_settings from anon;
grant select, insert, update, delete on public.machine_settings to authenticated;

-- EA de chaque plan publié : lisible par son auteur et par les agents de ses machines, jamais par les clients
create table if not exists public.plan_eas (
  plan_id    text primary key references public.plans (id) on delete cascade,
  owner      uuid        not null default auth.uid() references auth.users (id) on delete cascade,
  ea         jsonb       not null,
  updated_at timestamptz not null default now()
);
alter table public.plan_eas enable row level security;
drop policy if exists "Forexia : EA des plans (auteur)" on public.plan_eas;
drop policy if exists "Forexia : EA des plans (agent)"  on public.plan_eas;
create policy "Forexia : EA des plans (auteur)" on public.plan_eas for all to authenticated using (owner = auth.uid()) with check (owner = auth.uid());
create policy "Forexia : EA des plans (agent)"  on public.plan_eas for select to authenticated
  using (exists (select 1 from public.machines m where m.agent = auth.uid() and m.owner = plan_eas.owner));
revoke all on public.plan_eas from anon;
grant select, insert, update, delete on public.plan_eas to authenticated;

-- État du suiveur de chaque plan publié (contrôlé dans la page Forexia ou par l'agent) : auteur seulement, jamais les clients
create table if not exists public.plan_status (
  plan_id    text primary key references public.plans (id) on delete cascade,
  owner      uuid        not null default auth.uid() references auth.users (id) on delete cascade,
  tracker    jsonb       not null,
  updated_at timestamptz not null default now()
);
alter table public.plan_status enable row level security;
drop policy if exists "Forexia : suiveur des plans (auteur)" on public.plan_status;
create policy "Forexia : suiveur des plans (auteur)" on public.plan_status for all to authenticated using (owner = auth.uid()) with check (owner = auth.uid());
revoke all on public.plan_status from anon;
grant select, insert, update, delete on public.plan_status to authenticated;

notify pgrst, 'reload schema';

-- ============================================================================
-- Demandes des clients : un plan activé dans la page client arrive SANS compte de trading (machine_id vide,
-- statut « à attribuer ») ; l'admin l'attribue à un compte (machine), ce qui le valide et le lance.
-- Le numéro magique est attribué à ce moment-là.
-- ============================================================================
alter table public.activations alter column machine_id drop not null;
drop policy if exists "Forexia : activations (propriétaire)" on public.activations;
create policy "Forexia : activations (propriétaire)" on public.activations for all to authenticated
  using (owner = auth.uid() and (machine_id is null or public.machine_role(machine_id) = 'owner'))
  with check (owner = auth.uid() and (machine_id is null or public.machine_role(machine_id) = 'owner'));
create or replace function public.activation_magic() returns trigger
language plpgsql security definer set search_path = public as $$
declare m bigint;
begin
  if new.magic is null and new.machine_id is not null then
    select greatest(coalesce(max(a.magic), 5000), 5000) + 1 into m from public.activations a where a.machine_id = new.machine_id and a.magic >= 5000;
    while exists (select 1 from public.activations a where a.machine_id = new.machine_id and a.magic = m)
       or exists (select 1 from public.trade_ops o where o.machine_id = new.machine_id and o.magic = m) loop
      m := m + 1;
    end loop;
    new.magic := m;
  end if;
  return new;
end $$;
drop trigger if exists activations_magic on public.activations;
create trigger activations_magic before insert or update of machine_id on public.activations for each row execute function public.activation_magic();

notify pgrst, 'reload schema';

-- ============================================================================
-- Étape 3 : alertes (page admin, onglet « Alertes ») et envoi par e-mail.
-- Les alertes viennent de l'agent (plan lancé, arrêté, en erreur, bloqué, taille minimale, marge basse…), de la base
-- (nouvelle demande d'un client, machine silencieuse) ou de la page admin (test). Chaque alerte a une clé : la même
-- clé n'est enregistrée qu'une fois (pas de doublons). E-mail : via Resend (clé dans Supabase Vault), voir l'onglet Alertes.
-- ============================================================================
create table if not exists public.alerts (
  id         bigint generated always as identity primary key,
  owner      uuid        not null default auth.uid() references auth.users (id) on delete cascade,
  machine_id text        references public.machines (id) on delete cascade,
  activation_id text,
  key        text        not null,
  kind       text        not null,
  level      text        not null default 'info' check (level in ('info', 'warn', 'bad')),
  title      text        not null check (char_length(title) <= 200),
  body       text        check (char_length(body) <= 2000),
  at         timestamptz not null default now(),
  read_at    timestamptz,
  emailed_at timestamptz,
  unique (owner, key)
);
create index if not exists alerts_owner_at on public.alerts (owner, at desc);

create table if not exists public.admin_prefs (
  owner        uuid primary key default auth.uid() references auth.users (id) on delete cascade,
  email        text check (char_length(email) <= 200),
  email_on     boolean not null default false,
  email_levels text[]  not null default '{bad,warn}',
  updated_at   timestamptz not null default now()
);

alter table public.alerts      enable row level security;
alter table public.admin_prefs enable row level security;
drop policy if exists "Forexia : mes alertes"   on public.alerts;
drop policy if exists "Forexia : mes préférences admin" on public.admin_prefs;
create policy "Forexia : mes alertes" on public.alerts for all to authenticated using (owner = auth.uid()) with check (owner = auth.uid());
create policy "Forexia : mes préférences admin" on public.admin_prefs for all to authenticated using (owner = auth.uid()) with check (owner = auth.uid());
revoke all on public.alerts, public.admin_prefs from anon;
grant select, insert, update, delete on public.alerts, public.admin_prefs to authenticated;

-- l'agent signale un évènement de sa machine (l'alerte appartient au propriétaire de la machine)
create or replace function public.agent_alert(p_key text, p_kind text, p_level text, p_title text, p_body text, p_activation text default null) returns void
language plpgsql security definer set search_path = public as $$
declare m public.machines;
begin
  select * into m from public.machines where agent = auth.uid() and owner is not null order by created_at limit 1;
  if m.id is null then return; end if;
  insert into public.alerts (owner, machine_id, activation_id, key, kind, level, title, body)
  values (m.owner, m.id, p_activation, left(m.id || ':' || p_key, 300), left(p_kind, 40),
          case when p_level in ('info', 'warn', 'bad') then p_level else 'info' end, left(p_title, 200), left(p_body, 2000))
  on conflict (owner, key) do nothing;
end $$;
revoke all on function public.agent_alert(text, text, text, text, text, text) from public, anon;
grant execute on function public.agent_alert(text, text, text, text, text, text) to authenticated;

-- nouvelle demande d'un client (plan activé sans compte) → alerte pour l'admin
create or replace function public.alert_new_request() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.machine_id is null and new.mode = 'auto' then
    insert into public.alerts (owner, activation_id, key, kind, level, title, body)
    values (new.owner, new.id, 'request:' || new.id, 'demande', 'warn', 'Nouvelle demande : ' || coalesce(new.label, new.plan_id, 'plan'),
            'Capital ' || coalesce(new.capital::text, '?') || ' €. À attribuer à un compte de trading dans la page admin.')
    on conflict (owner, key) do nothing;
  end if;
  return new;
end $$;
drop trigger if exists activations_alert on public.activations;
create trigger activations_alert after insert on public.activations for each row execute function public.alert_new_request();

-- machines silencieuses (PC éteint, Internet coupé) : contrôle toutes les 5 minutes par pg_cron
create or replace function public.check_silent_machines() returns void
language plpgsql security definer set search_path = public as $$
begin
  insert into public.alerts (owner, machine_id, key, kind, level, title, body)
  select m.owner, m.id, 'silent:' || m.id || ':' || coalesce(m.seen_at::text, 'jamais'), 'silence', 'bad',
         'Machine silencieuse : ' || coalesce(m.name, m.id),
         'Dernier relevé de l''agent : ' || coalesce(to_char(m.seen_at at time zone 'Europe/Paris', 'DD/MM HH24:MI'), 'jamais') ||
         '. Le PC, Internet ou l''agent est arrêté : les plans de ce compte ne sont plus surveillés.'
    from public.machines m
   where m.owner is not null and m.seen_at < now() - interval '5 minutes'
  on conflict (owner, key) do nothing;
end $$;

-- envoi par e-mail (Resend) : la clé est dans Supabase Vault sous le nom « resend_api_key »
create or replace function public.alert_email() returns trigger
language plpgsql security definer set search_path = public as $$
declare p public.admin_prefs; k text;
begin
  select * into p from public.admin_prefs where owner = new.owner;
  if p.owner is null or not p.email_on or coalesce(p.email, '') = '' or not (new.level = any (p.email_levels)) then return new; end if;
  begin
    execute 'select decrypted_secret from vault.decrypted_secrets where name = ''resend_api_key'' limit 1' into k;
    if k is null then return new; end if;
    execute 'select net.http_post(url := $1, headers := $2, body := $3)' using
      'https://api.resend.com/emails',
      jsonb_build_object('Authorization', 'Bearer ' || k, 'Content-Type', 'application/json'),
      jsonb_build_object('from', 'Forexia <onboarding@resend.dev>', 'to', jsonb_build_array(p.email),
        'subject', 'Forexia · ' || new.title,
        'text', new.title || E'\n\n' || coalesce(new.body, '') || E'\n\nPage admin : https://zied99.github.io/Forexia-trading/admin.html');
    update public.alerts set emailed_at = now() where id = new.id;
  exception when others then
    null;  -- pas d'e-mail possible (extension pg_net ou Vault absente) : l'alerte reste dans la page admin
  end;
  return new;
end $$;
drop trigger if exists alerts_email on public.alerts;
create trigger alerts_email after insert on public.alerts for each row execute function public.alert_email();

-- extensions de Supabase (ignorées si absentes)
do $$ begin
  if exists (select 1 from pg_available_extensions where name = 'pg_net') then create extension if not exists pg_net with schema extensions; end if;
  if exists (select 1 from pg_available_extensions where name = 'pg_cron') then
    create extension if not exists pg_cron;
    perform cron.unschedule(jobid) from cron.job where jobname = 'forexia-silence';
    perform cron.schedule('forexia-silence', '*/5 * * * *', 'select public.check_silent_machines()');
  end if;
exception when others then raise notice 'Extensions pg_net / pg_cron non activées : %', sqlerrm;
end $$;

notify pgrst, 'reload schema';

-- demande d'arrêt d'un client (activations.data.stopRequest) → alerte pour l'admin
create or replace function public.alert_stop_request() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.data ? 'stopRequest' and (new.data -> 'stopRequest' ->> 'refused') is null
     and (old.data -> 'stopRequest' ->> 'at') is distinct from (new.data -> 'stopRequest' ->> 'at') then
    insert into public.alerts (owner, machine_id, activation_id, key, kind, level, title, body)
    values (new.owner, new.machine_id, new.id, 'stopreq:' || new.id || ':' || coalesce(new.data -> 'stopRequest' ->> 'at', ''), 'demande', 'warn',
            'Demande d''arrêt : ' || coalesce(new.label, new.plan_id, 'plan'),
            coalesce(nullif(new.data -> 'stopRequest' ->> 'reason', ''), 'Sans motif') || '. À accepter ou refuser dans la page admin.')
    on conflict (owner, key) do nothing;
  end if;
  return new;
end $$;
drop trigger if exists activations_stop_request on public.activations;
create trigger activations_stop_request after update of data on public.activations for each row execute function public.alert_stop_request();

notify pgrst, 'reload schema';

-- portefeuille du client (plans choisis), en ligne : le même sur tous ses appareils
create table if not exists public.client_portfolio (
  id            text primary key check (char_length(id) between 1 and 60),
  owner         uuid        not null default auth.uid() references auth.users (id) on delete cascade,
  plan_id       text        not null,
  amount        double precision not null,
  activation_id text,
  plan          jsonb,
  at            timestamptz not null default now()
);
alter table public.client_portfolio enable row level security;
drop policy if exists "Forexia : mon portefeuille" on public.client_portfolio;
create policy "Forexia : mon portefeuille" on public.client_portfolio for all to authenticated using (owner = auth.uid()) with check (owner = auth.uid());
revoke all on public.client_portfolio from anon;
grant select, insert, update, delete on public.client_portfolio to authenticated;
notify pgrst, 'reload schema';

-- ============================================================================
-- Ajout simplifié d'un compte MT5 (ajouter-compte.bat) : tous les agents d'un PC partagent le même compte d'agent.
-- Une nouvelle machine de cet agent est rattachée d'office au propriétaire de ses autres machines (pas de code).
-- ============================================================================
create or replace function public.agent_link_machine(p_machine text) returns boolean
language plpgsql security definer set search_path = public as $$
declare o uuid;
begin
  select owner into o from public.machines where agent = auth.uid() and owner is not null and id <> p_machine order by created_at limit 1;
  if o is null then return false; end if;
  update public.machines set owner = o, pair_code = null, pair_until = null where id = p_machine and agent = auth.uid() and owner is null;
  return found;
end $$;
revoke all on function public.agent_link_machine(text) from public, anon;
grant execute on function public.agent_link_machine(text) to authenticated;

-- alertes de l'agent : avec plusieurs machines par agent, l'alerte va à la machine indiquée
drop function if exists public.agent_alert(text, text, text, text, text, text);
create or replace function public.agent_alert(p_key text, p_kind text, p_level text, p_title text, p_body text,
                                              p_activation text default null, p_machine text default null) returns void
language plpgsql security definer set search_path = public as $$
declare m public.machines;
begin
  select * into m from public.machines where agent = auth.uid() and owner is not null and (p_machine is null or id = p_machine)
   order by created_at limit 1;
  if m.id is null then return; end if;
  insert into public.alerts (owner, machine_id, activation_id, key, kind, level, title, body)
  values (m.owner, m.id, p_activation, left(m.id || ':' || p_key, 300), left(p_kind, 40),
          case when p_level in ('info', 'warn', 'bad') then p_level else 'info' end, left(p_title, 200), left(p_body, 2000))
  on conflict (owner, key) do nothing;
end $$;
revoke all on function public.agent_alert(text, text, text, text, text, text, text) from public, anon;
grant execute on function public.agent_alert(text, text, text, text, text, text, text) to authenticated;

notify pgrst, 'reload schema';

-- ============================================================================
-- Données de Forexia (FX, batchs, époques, notes…) : une ligne par clé.
-- Avant, tout était dans une seule ligne « settings » de plusieurs Mo, réécrite en entier à chaque envoi : la base
-- dépassait son délai (statement timeout) et PostgREST passait « unhealthy ». La page y déplace l'ancien contenu.
-- ============================================================================
create table if not exists public.user_kv (
  owner      uuid        not null default auth.uid() references auth.users (id) on delete cascade,
  key        text        not null,
  data       jsonb,
  updated_at timestamptz not null default now(),
  primary key (owner, key)
);
alter table public.user_kv enable row level security;
drop policy if exists "Forexia : mes données" on public.user_kv;
create policy "Forexia : mes données" on public.user_kv for all to authenticated
  using (owner = auth.uid()) with check (owner = auth.uid());
revoke all on public.user_kv from anon;
grant select, insert, update, delete on public.user_kv to authenticated;

-- ============================================================================
-- Cluster : gardiens des PC (bridge/forexia_gardien.py) et alertes Telegram.
-- Le gardien publie l'état de son PC dans user_kv (clé cluster.host.<PC>) et lit les commandes de l'admin
-- (clé cluster.cmd.<PC>). La base remarque un PC qui ne donne plus de nouvelles (éteint, Internet coupé).
-- ============================================================================
alter table public.admin_prefs add column if not exists tg_on     boolean not null default false;
alter table public.admin_prefs add column if not exists tg_chat   text check (char_length(tg_chat) <= 40);
alter table public.admin_prefs add column if not exists tg_levels text[]  not null default '{bad,warn}';
alter table public.alerts      add column if not exists tg_at     timestamptz;

-- envoi Telegram : le jeton du bot du gardien est dans Supabase Vault sous le nom « telegram_bot_token ».
-- Les alertes du gardien lui-même (kind = cluster) ne sont pas renvoyées : il les envoie déjà sur Telegram.
create or replace function public.alert_telegram() returns trigger
language plpgsql security definer set search_path = public as $$
declare p public.admin_prefs; k text; ic text;
begin
  if new.kind = 'cluster' then return new; end if;
  select * into p from public.admin_prefs where owner = new.owner;
  if p.owner is null or not p.tg_on or coalesce(p.tg_chat, '') = '' or not (new.level = any (p.tg_levels)) then return new; end if;
  ic := case new.level when 'bad' then '🔴 ' when 'warn' then '🟠 ' else 'ℹ️ ' end;
  begin
    execute 'select decrypted_secret from vault.decrypted_secrets where name = ''telegram_bot_token'' limit 1' into k;
    if k is null then return new; end if;
    execute 'select net.http_post(url := $1, body := $2, headers := $3)' using
      'https://api.telegram.org/bot' || k || '/sendMessage',
      jsonb_build_object('chat_id', p.tg_chat, 'text', ic || new.title || E'\n' || coalesce(new.body, '') || E'\n\nAdmin : https://zied99.github.io/Forexia-trading/admin.html'),
      jsonb_build_object('Content-Type', 'application/json');
    update public.alerts set tg_at = now() where id = new.id;
  exception when others then
    null;  -- pas de Telegram possible (pg_net ou Vault absent) : l'alerte reste dans la page admin
  end;
  return new;
end $$;
drop trigger if exists alerts_telegram on public.alerts;
create trigger alerts_telegram after insert on public.alerts for each row execute function public.alert_telegram();

-- machines (agents MT5) et PC (gardiens) silencieux : contrôle toutes les 5 minutes par pg_cron
create or replace function public.check_silent_machines() returns void
language plpgsql security definer set search_path = public as $$
begin
  insert into public.alerts (owner, machine_id, key, kind, level, title, body)
  select m.owner, m.id, 'silent:' || m.id || ':' || coalesce(m.seen_at::text, 'jamais'), 'silence', 'bad',
         'Machine silencieuse : ' || coalesce(m.name, m.id),
         'Dernier relevé de l''agent : ' || coalesce(to_char(m.seen_at at time zone 'Europe/Paris', 'DD/MM HH24:MI'), 'jamais') ||
         '. Le PC, Internet ou l''agent est arrêté : les plans de ce compte ne sont plus surveillés.'
    from public.machines m
   where m.owner is not null and m.seen_at < now() - interval '5 minutes'
  on conflict (owner, key) do nothing;
  insert into public.alerts (owner, key, kind, level, title, body)
  select k.owner, 'pcsilent:' || k.key || ':' || k.updated_at::text, 'silence', 'bad',
         'PC injoignable : ' || coalesce(k.data ->> 'name', substr(k.key, 14)),
         'Le gardien de ce PC ne donne plus de nouvelles depuis ' || to_char(k.updated_at at time zone 'Europe/Paris', 'DD/MM HH24:MI') ||
         '. Le PC est éteint, a redémarré ou n''a plus Internet. Les positions ouvertes restent chez le courtier avec leurs stops ; les EA ne tournent plus.'
    from public.user_kv k
   where k.key like 'cluster.host.%' and k.updated_at < now() - interval '5 minutes'
     and coalesce((k.data ->> 'retired')::boolean, false) = false
  on conflict (owner, key) do nothing;
end $$;

notify pgrst, 'reload schema';
