-- BarryTech Repair Lab: a part can have no link (the student ticks
-- No link and just names it). The https check from 044 still applies
-- to any link that is given. Safe to re-run.
alter table ticket_parts alter column url drop not null;
notify pgrst, 'reload schema';
