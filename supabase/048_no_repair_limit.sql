-- ============================================================
-- BarryTech Repair Lab: no limit on open tickets. The "max 20 active
-- repairs" trigger (010) only skipped 'completed', so picked-up
-- devices (031) still filled the 20 and blocked new tickets on
-- 2026-12-16. The user asked for unlimited tickets, so the trigger
-- and its function are dropped. Safe to re-run.
-- ============================================================

drop trigger if exists enforce_repair_limit on repair_requests;
drop function if exists check_repair_limit();
