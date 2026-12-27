-- TEMPORAL (OPS-27): demuestra que una RPC nueva sin clasificar hace fallar
-- tests/integration/rpc-matriz-roles.test.ts. Se revierte en el mismo PR.
create or replace function public.ops27_probe_unclassified()
returns void
language sql
volatile
security invoker
set search_path = public, pg_temp
as $$ select 1; $$;
revoke execute on function public.ops27_probe_unclassified() from public, anon;
grant execute on function public.ops27_probe_unclassified() to authenticated;
