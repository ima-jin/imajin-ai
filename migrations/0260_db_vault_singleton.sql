-- owner: kernel
-- packages/db: a changed vault URL must not silently reuse a stale singleton.
-- Source-policy marker only. No database objects or rows are changed.
SELECT 1;
