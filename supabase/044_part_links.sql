-- ============================================================
-- BarryTech Repair Lab — parts are links.
--   * ticket_parts: each part the customer has to buy, as a link and a
--     name. Anyone on the ticket (and the admin) can add, rename, remove
--     or bring back a part. Removing only hides it (removed_at): nobody
--     can delete a part, so none is ever lost.
--   * The customer's tracker gets the links of the parts to buy while the
--     ticket is Waiting for part.
-- repair_requests.parts_used stays, written by the site as the parts'
-- names, so the Service Log, hours sheets and emails keep working.
-- Additive: run it before merging the site update. Safe to re-run.
-- ============================================================

create table if not exists ticket_parts (
    id bigint generated always as identity primary key,
    ticket_id bigint not null references repair_requests(id) on delete restrict,
    url text not null check (url ~ '^https?://' and length(url) <= 2000),
    name text not null check (length(name) between 1 and 300),
    added_by bigint references techs(id) on delete set null,
    created_at timestamptz not null default now(),
    removed_at timestamptz,
    removed_by bigint references techs(id) on delete set null
);
create index if not exists ticket_parts_ticket_idx on ticket_parts (ticket_id);
alter table ticket_parts enable row level security;

-- The admin, or a student on the ticket.
create or replace function can_work_on_ticket(p_ticket bigint)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
    select current_staff_role() = 'admin' or exists (
        select 1 from repair_requests r
        where r.id = p_ticket and current_tech_id() = any(coalesce(r.assigned_tech_ids, '{}')))
$$;
grant execute on function can_work_on_ticket(bigint) to anon, authenticated;

drop policy if exists "ticket_parts_staff_read" on ticket_parts;
create policy "ticket_parts_staff_read" on ticket_parts
    for select using ((select is_staff()));

drop policy if exists "ticket_parts_add" on ticket_parts;
create policy "ticket_parts_add" on ticket_parts
    for insert with check (can_work_on_ticket(ticket_id));

drop policy if exists "ticket_parts_change" on ticket_parts;
create policy "ticket_parts_change" on ticket_parts
    for update using (can_work_on_ticket(ticket_id)) with check (can_work_on_ticket(ticket_id));
-- No delete policy: removing a part sets removed_at.

-- The tracker (from 030), plus the parts to buy.
drop function if exists track_repair(text);
create function track_repair(p_code text)
returns table (device text, status text, created_at timestamptz, history text[], part text, parts jsonb)
language sql
stable
security definer
set search_path = public
as $$
    select r.device::text, r.status::text, r.created_at, r.status_history,
           case when r.status = 'waiting_part' then r.parts_used end,
           case when r.status = 'waiting_part' then (
               select jsonb_agg(jsonb_build_object('name', p.name, 'url', p.url) order by p.created_at)
               from ticket_parts p where p.ticket_id = r.id and p.removed_at is null) end
    from repair_requests r
    where r.tracking_code = upper(trim(p_code))
      and r.deleted_at is null
$$;
grant execute on function track_repair(text) to anon, authenticated;

notify pgrst, 'reload schema';
