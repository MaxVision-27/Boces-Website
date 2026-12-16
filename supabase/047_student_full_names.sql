-- ============================================================
-- BarryTech Repair Lab — students' full names for paperwork.
-- The site shows the short name (Justin J.) on screen and in "Working
-- with"; the Hours sheets, Help Desk Ticket and Service Log print the
-- full name. Empty full_name falls back to the short name.
-- Additive: run it before merging the site update. Safe to re-run.
-- ============================================================
alter table techs add column if not exists full_name text
    check (full_name is null or length(full_name) between 1 and 100);

notify pgrst, 'reload schema';
