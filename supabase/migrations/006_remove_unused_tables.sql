-- 006 (Pixeltown cleanup, step 1; already run in production 2026-12-12): remove Snowstorm tables that nothing uses.
-- Checked: no server code (src/) and no database function refers to these three tables.
-- Run only after the backup step (see docs/PIXELTOWN_CLEANUP.md). The script refuses to drop a table that has rows:
-- a table with data is reported and kept, so nothing is lost by surprise.
do $$
declare t text; n bigint;
begin
  foreach t in array array['badges', 'owned_skins', 'owned_effects'] loop
    if to_regclass('public.' || t) is null then raise notice '% already gone', t; continue; end if;
    execute format('select count(*) from public.%I', t) into n;
    if n > 0 then raise notice '% has % rows: KEPT (decide separately)', t, n; continue; end if;
    execute format('drop table public.%I', t);
    raise notice '% dropped (it was empty)', t;
  end loop;
end $$;
