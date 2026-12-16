-- ============================================================
-- BarryTech Repair Lab — students can fix and delete work sessions,
-- and the teacher sees every change.
--   * Any student on a ticket can change the date, times and note of
--     any session on it, or delete one. Changed dates and times pass the
--     same checks as a new session (up to today, inside their class,
--     nothing past 2:15 PM). A session stays on its ticket and with the
--     student who logged it.
--   * Every change a student makes is saved in time_log_changes with
--     what the session said before. Only the admin can read it, so the
--     site shows the teacher "Edited" and deleted sessions.
--   * Logging a new session is unchanged: only as yourself.
-- The admin (and the SQL Editor) can still fix anything.
-- Loosens the rule the live site uses, so it's safe to run before the
-- merge. Safe to re-run.
-- ============================================================

-- 1) The rule (from 043, with edits and deletes opened up) ------------------
create or replace function check_time_log()
returns trigger
language plpgsql
set search_path = public
as $$
declare
    v_now timestamp := now() at time zone 'America/New_York';
    v_group text := current_staff_group();
    v_from time := case v_group when 'AM' then '07:30' when 'PM' then '11:30' end;
    v_to time := case v_group when 'AM' then '10:30' when 'PM' then '14:15' end;
begin
    if current_staff_role() is distinct from 'tech' then
        return coalesce(new, old); -- the admin can fix anything
    end if;

    if tg_op in ('UPDATE', 'DELETE') and not exists (
        select 1 from repair_requests r
        where r.id = old.ticket_id and current_tech_id() = any(coalesce(r.assigned_tech_ids, '{}'))
    ) then
        raise exception 'Only students on this ticket can change its sessions.';
    end if;

    if tg_op = 'DELETE' then
        return old;
    end if;

    if tg_op = 'UPDATE' then
        if (new.ticket_id, new.tech_id) is distinct from (old.ticket_id, old.tech_id) then
            raise exception 'A session stays on its ticket and with the student who logged it.';
        end if;
        if (new.work_date, new.start_time, new.end_time) is not distinct from (old.work_date, old.start_time, old.end_time) then
            return new; -- only the note changed
        end if;
    elsif new.tech_id is distinct from current_tech_id() then
        raise exception 'You can only log your own work.';
    end if;

    if new.work_date is null or new.work_date > v_now::date then
        raise exception 'Pick a date up to today.';
    end if;
    if new.end_time > '14:15' then
        raise exception 'Sessions can''t go past 2:15 PM.';
    end if;
    if v_from is not null and (new.start_time < v_from or new.end_time > v_to) then
        raise exception 'Log time during your class (% to %).', to_char(v_from, 'FMHH12:MI AM'), to_char(v_to, 'FMHH12:MI AM');
    end if;
    if new.work_date = v_now::date and new.end_time > (v_now + interval '15 minutes')::time then
        raise exception 'That session ends later than now.';
    end if;
    return new;
end;
$$;

-- 2) Change history ----------------------------------------------------------
create table if not exists time_log_changes (
    id bigint generated always as identity primary key,
    log_id bigint not null,
    ticket_id bigint not null,
    action text not null check (action in ('edit', 'delete')),
    changed_by bigint references techs(id) on delete set null,
    changed_at timestamptz not null default now(),
    before jsonb not null
);
create index if not exists time_log_changes_ticket_idx on time_log_changes (ticket_id);
alter table time_log_changes enable row level security;

drop policy if exists "time_log_changes_admin_read" on time_log_changes;
create policy "time_log_changes_admin_read" on time_log_changes
    for select using ((select current_staff_role()) = 'admin');

-- Runs as its owner so it can write the history nobody else can.
create or replace function record_time_log_change()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
    if current_staff_role() is distinct from 'tech' then
        return null;
    end if;
    if tg_op = 'UPDATE' and new is not distinct from old then
        return null;
    end if;
    insert into time_log_changes (log_id, ticket_id, action, changed_by, before)
    values (old.id, old.ticket_id, case tg_op when 'DELETE' then 'delete' else 'edit' end, current_tech_id(), to_jsonb(old));
    return null;
end;
$$;

drop trigger if exists record_time_log_change on time_logs;
create trigger record_time_log_change
    after update or delete on time_logs
    for each row execute function record_time_log_change();

notify pgrst, 'reload schema';
