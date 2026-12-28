-- =============================================================================
-- SEC-66 · ADR-222: dos hallazgos de la matriz RPC × rol (OPS-27, ADR-219).
--
-- 1) internal_save_plan tenía dos sobrecargas: la vieja de 9 argumentos
--    (20260608110000, reescrita por 20260608420000_email_autosend) y la de 12
--    (20260608170000_save_plan_extended, con secondary_name / image_url /
--    is_recommended). El front (modules/internal/api.ts → savePlan) siempre
--    manda los 12 argumentos con nombre; ninguna Edge Function ni script llama
--    a la de 9. Con 9 argumentos PostgREST contesta PGRST203 (ambigua: los 3
--    extra tienen default). Se borra la de 9: código muerto con grant a
--    `authenticated` y superficie de ataque sin uso.
--
-- 2) internal_staff_delete_bank_account buscaba la cuenta ANTES del guard:
--    cualquiera (incluso un usuario sin staff) distinguía account_not_found de
--    forbidden → oráculo de existencia de IDs de cuentas de cobro. Ahora:
--      · primero el guard de staff (dueño o persona del staff con scope);
--      · después la búsqueda, YA filtrada por lo que el que llama puede tocar,
--        así una cuenta ajena y una inexistente contestan lo mismo
--        (account_not_found).
--    El resto del cuerpo (baja lógica, reasignar la predeterminada, auditoría
--    con staff_audit) queda igual a 20261116300000_staff_participacion
--    (md5 de prosrc en prod = repo, verificado antes de escribir esto).
--
-- Compatible hacia atrás: el código de main ya llama la firma de 12 y el
-- cambio de orden sólo altera el error que ve un no autorizado.
-- =============================================================================

drop function if exists public.internal_save_plan(uuid, text, text, text, text, numeric, integer, jsonb, boolean);

create or replace function public.internal_staff_delete_bank_account(p_id uuid)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_acc staff_bank_accounts%rowtype;
begin
  -- Guard primero: sin staff no se consulta nada (SEC-66).
  if not (staff_is_owner() or exists (select 1 from staff_my_member_ids())) then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  -- Ajena o inexistente: misma respuesta.
  select * into v_acc
    from staff_bank_accounts
   where id = p_id
     and deleted_at is null
     and (staff_is_owner() or member_id in (select staff_my_member_ids()));
  if not found then
    raise exception 'account_not_found' using errcode = 'P0002';
  end if;
  update staff_bank_accounts set deleted_at = now(), is_default = false, updated_at = now() where id = p_id;
  -- Si era la predeterminada, pasa a la más nueva que quede.
  if v_acc.is_default then
    update staff_bank_accounts set is_default = true, updated_at = now()
     where id = (select id from staff_bank_accounts where member_id = v_acc.member_id and deleted_at is null
                  order by created_at desc limit 1);
  end if;
  perform staff_audit('staff_bank_account', p_id, 'staff_bank_account_deleted', to_jsonb(v_acc), null, 'Cuenta de cobro del staff');
end;
$$;

revoke all on function public.internal_staff_delete_bank_account(uuid) from public, anon;
grant execute on function public.internal_staff_delete_bank_account(uuid) to authenticated;
