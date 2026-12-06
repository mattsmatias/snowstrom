-- 003: only the game server (service_role) may use the tables and functions; browsers (anon / authenticated) get nothing.
-- (The project was created with "grant API access to new tables automatically" turned off.)
grant usage on schema public to service_role;
grant select, insert, update, delete on all tables in schema public to service_role;
grant usage, select on all sequences in schema public to service_role;
grant execute on function public.award(bigint, integer, text, text) to service_role;
grant execute on function public.buy_item(bigint, text, text, integer, text) to service_role;
grant execute on function public.match_reward(text, text, integer, integer, bigint, smallint, text, integer, integer, text, text) to service_role;
grant execute on function public.use_pouch(bigint) to service_role;
alter default privileges in schema public grant select, insert, update, delete on tables to service_role;
alter default privileges in schema public grant usage, select on sequences to service_role;
revoke all on all tables in schema public from anon, authenticated;
