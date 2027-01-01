-- =============================================================================
-- PRD-09 (ADR-301): consulta de saldo de una gift card por código.
--
-- gift_card_lookup(p_code) devuelve el estado de UNA gift card del negocio
-- (monto, estado efectivo con el vencimiento, vence, vendida, canjeada) a
-- partir del código completo. No devuelve el código (quien consulta ya lo
-- tiene) y no lista: sin el código exacto (80 bits al azar, ADR-296) no hay
-- nada que enumerar.
--
--   · Quién: miembro activo del negocio con rol dueño, encargado o cajero (no
--     solo lectura ni repartidor). Corte de rol ANTES de buscar (ADR-267).
--   · Formato: GC-XXXX-XXXX-XXXX-XXXX (se aceptan minúsculas, espacios y sin
--     guiones). Otro formato → gift_card_invalid_code, sin tocar la tabla.
--   · Tope: 20 consultas por minuto por usuario y negocio (rate_limited). Se
--     cuenta sobre la propia auditoría con un advisory lock por usuario, así
--     dos consultas en paralelo no se saltean el tope.
--   · Auditoría: cada consulta (encontrada o no) deja gift_card_lookup en
--     audit_logs con code_hash (sha256 del código normalizado), code_last4 y
--     found. Nunca el código en claro.
--   · El canje NO cambia: redeem_store_credit_voucher (ADR-296) acredita el
--     monto como saldo a favor del cliente.
--   · Sin feature gate: igual que el canje, una gift card vendida se consulta
--     aunque el negocio baje de plan.
--
-- No toca create_sale, ni objetos de fidelización o seña.
-- =============================================================================

create or replace function gift_card_lookup(p_code text)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public, extensions, pg_temp
as $$
declare
  v_tenant uuid := current_tenant_id();
  v_role   text;
  v_raw    text;
  v_code   text;
  v_hits   int;
  v_v      record;
  v_status text;
begin
  -- Rol antes de mirar el código o la tabla (ADR-267).
  if auth.uid() is null or v_tenant is null then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  v_role := member_role_in(v_tenant);
  if v_role is null or v_role not in ('owner', 'manager', 'cashier') then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  if coalesce(is_driver_member(), false) then
    raise exception 'forbidden' using errcode = '42501';
  end if;

  -- Normaliza: sólo letras y números, en mayúsculas; GC + 16 símbolos.
  v_raw := upper(regexp_replace(coalesce(p_code, ''), '[^A-Za-z0-9]', '', 'g'));
  if v_raw !~ '^GC[A-HJ-NP-Z2-9]{16}$' then
    raise exception 'gift_card_invalid_code';
  end if;
  v_code := 'GC-' || substr(v_raw, 3, 4) || '-' || substr(v_raw, 7, 4) || '-'
            || substr(v_raw, 11, 4) || '-' || substr(v_raw, 15, 4);

  -- Tope por usuario y negocio: 20 por minuto.
  perform pg_advisory_xact_lock(hashtextextended('gift_card_lookup:' || auth.uid()::text, 0));
  select count(*) into v_hits
    from audit_logs a
   where a.actor_user_id = auth.uid()
     and a.tenant_id = v_tenant
     and a.action = 'gift_card_lookup'
     and a.created_at > now() - interval '1 minute';
  if v_hits >= 20 then
    raise exception 'rate_limited';
  end if;

  select v.id, v.amount, v.status, v.expires_at, v.created_at, v.redeemed_at,
         v.voided_at, v.sale_id, v.code_last4
    into v_v
    from store_credit_vouchers v
   where v.tenant_id = v_tenant
     and v.origin = 'gift_card'
     and v.code = v_code;

  insert into audit_logs (tenant_id, actor_user_id, entity_type, entity_id, action, after_data)
  values (v_tenant, auth.uid(), 'store_credit_vouchers', v_v.id, 'gift_card_lookup',
          jsonb_build_object('code_hash', encode(extensions.digest(v_code, 'sha256'), 'hex'),
                             'code_last4', right(v_code, 4),
                             'found', v_v.id is not null));

  if v_v.id is null then
    return null;
  end if;

  v_status := case
    when v_v.status <> 'active' then v_v.status
    when v_v.expires_at is not null and v_v.expires_at < now() then 'expired'
    else 'active' end;

  return jsonb_build_object(
    'id', v_v.id,
    'code_last4', v_v.code_last4,
    'amount', v_v.amount,
    'status', v_status,
    'expires_at', v_v.expires_at,
    'sold_at', v_v.created_at,
    'redeemed_at', v_v.redeemed_at,
    'voided_at', v_v.voided_at,
    'sale_id', v_v.sale_id
  );
end;
$$;
revoke all on function gift_card_lookup(text) from public, anon;
grant execute on function gift_card_lookup(text) to authenticated;

comment on function gift_card_lookup(text) is
  'ADR-301 (PRD-09): estado y saldo de una gift card por su código completo. Dueño, encargado o cajero; 20 por minuto; audita hash + últimos 4, nunca el código.';
