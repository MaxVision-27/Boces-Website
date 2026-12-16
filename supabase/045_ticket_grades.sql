-- ============================================================
-- BarryTech Repair Lab — the teacher grades each finished repair.
--   * One grade (0 to 100) and an optional note per ticket. Everyone on
--     the ticket gets the same grade.
--   * Only the admin gives or changes a grade. The students on the
--     ticket can read it; other students can't (it's its own table so it
--     never rides along with the tickets every student loads).
-- New table only, nothing else changes. Safe to re-run.
-- ============================================================

create table if not exists ticket_grades (
    ticket_id bigint primary key references repair_requests(id) on delete cascade,
    grade smallint not null check (grade between 0 and 100),
    note text,
    graded_at timestamptz not null default now()
);
alter table ticket_grades enable row level security;

drop policy if exists "ticket_grades_admin_all" on ticket_grades;
create policy "ticket_grades_admin_all" on ticket_grades
    for all using ((select current_staff_role()) = 'admin')
    with check ((select current_staff_role()) = 'admin');

drop policy if exists "ticket_grades_student_read" on ticket_grades;
create policy "ticket_grades_student_read" on ticket_grades
    for select using (exists (
        select 1 from repair_requests r
        where r.id = ticket_grades.ticket_id
          and (select current_tech_id()) = any(coalesce(r.assigned_tech_ids, '{}'))
    ));
