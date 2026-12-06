-- 005: ranks. 1 = player, 2 = moderator, 3 = admin (owner). players.mod stays in step (mod = rank >= 2).
alter table public.players add column rank smallint not null default 1 check (rank between 1 and 3);
update public.players set rank = 2 where mod and rank = 1;
