-- ENVCA migración 14: peso opcional (flete pendiente), cobro de documentos y medicinas por pieza.
--
-- Modelo de cobro de una guía:
--   pago (total) = flete + documentos_cantidad * documentos_precio + medicinas_cantidad * medicinas_precio
--   flete        = peso_kg * tarifa (o monto manual si la tarifa es «por definir» / no hay tarifa)
--   flete NULL   = flete pendiente (todavía no se pesó el paquete)
-- El total (`pago`) siempre lo calcula la base; el cliente no lo decide.

-- 1) Columnas nuevas (aditivas). Los CHECK se agregan aparte, con nombre, para que sean idempotentes.
alter table public.guias add column if not exists flete numeric(10,2);
alter table public.guias add column if not exists documentos_cantidad integer not null default 0;
alter table public.guias add column if not exists documentos_precio numeric(10,2);
alter table public.guias add column if not exists medicinas_cantidad integer not null default 0;
alter table public.guias add column if not exists medicinas_precio numeric(10,2);

do $$
begin
  if not exists (select 1 from pg_constraint where conrelid = 'public.guias'::regclass and conname = 'guias_flete_no_negativo') then
    alter table public.guias add constraint guias_flete_no_negativo check (flete >= 0);
  end if;
  if not exists (select 1 from pg_constraint where conrelid = 'public.guias'::regclass and conname = 'guias_documentos_cantidad_no_negativa') then
    alter table public.guias add constraint guias_documentos_cantidad_no_negativa check (documentos_cantidad >= 0);
  end if;
  if not exists (select 1 from pg_constraint where conrelid = 'public.guias'::regclass and conname = 'guias_documentos_precio_no_negativo') then
    alter table public.guias add constraint guias_documentos_precio_no_negativo check (documentos_precio >= 0);
  end if;
  if not exists (select 1 from pg_constraint where conrelid = 'public.guias'::regclass and conname = 'guias_medicinas_cantidad_no_negativa') then
    alter table public.guias add constraint guias_medicinas_cantidad_no_negativa check (medicinas_cantidad >= 0);
  end if;
  if not exists (select 1 from pg_constraint where conrelid = 'public.guias'::regclass and conname = 'guias_medicinas_precio_no_negativo') then
    alter table public.guias add constraint guias_medicinas_precio_no_negativo check (medicinas_precio >= 0);
  end if;
  if not exists (select 1 from pg_constraint where conrelid = 'public.guias'::regclass and conname = 'guias_documentos_requiere_precio') then
    alter table public.guias add constraint guias_documentos_requiere_precio check (documentos_cantidad = 0 or documentos_precio is not null);
  end if;
  if not exists (select 1 from pg_constraint where conrelid = 'public.guias'::regclass and conname = 'guias_medicinas_requiere_precio') then
    alter table public.guias add constraint guias_medicinas_requiere_precio check (medicinas_cantidad = 0 or medicinas_precio is not null);
  end if;
end $$;

-- 2) Respaldo de las guías existentes: su cobro por envío pasa a ser el flete.
--    Se apagan los triggers de usuario para no generar bitácora, ni tocar modificada_en, ni recalcular nada:
--    ningún otro valor de las filas cambia. (Al repetir la migración solo se llenan las que tienen peso y
--    flete vacío; las guías con flete pendiente legítimo —sin peso— no se tocan.)
alter table public.guias disable trigger guias_bitacora_trg;
alter table public.guias disable trigger guias_proteger_caja;
alter table public.guias disable trigger guias_modificada;
update public.guias set flete = pago where flete is null and peso_kg is not null;
alter table public.guias enable trigger guias_bitacora_trg;
alter table public.guias enable trigger guias_proteger_caja;
alter table public.guias enable trigger guias_modificada;

-- 3) Total de la guía. Función pura (no lee tablas), por eso es segura con SECURITY INVOKER:
--    proteger_guia_caja() NO es security definer y corre con los permisos del usuario, así que
--    `authenticated` necesita EXECUTE. No se da a anon ni a public.
create or replace function private.total_guia(flete numeric, dc integer, dp numeric, mc integer, mp numeric)
returns numeric
language sql
immutable
set search_path = ''
as $$
  select round(coalesce(flete, 0) + coalesce(dc, 0) * coalesce(dp, 0) + coalesce(mc, 0) * coalesce(mp, 0), 2)
$$;
revoke all on function private.total_guia(numeric, integer, numeric, integer, numeric) from public, anon;
grant execute on function private.total_guia(numeric, integer, numeric, integer, numeric) to authenticated;

-- 4) Cobro al crear la guía (BEFORE INSERT).
create or replace function private.fijar_cobro_guia()
returns trigger
language plpgsql security definer
set search_path = ''
as $$
declare
  precio numeric(10,2);
begin
  if new.tarifa_id is not null then
    select t.precio_por_kg into precio from public.tarifas t where t.id = new.tarifa_id;
    if not found then
      raise exception 'La tarifa seleccionada no existe' using errcode = '23503';
    end if;
  else
    precio := null;
  end if;
  new.tarifa_por_kg := precio;

  if new.peso_kg is not null and new.peso_kg <= 0 then
    raise exception 'El peso debe ser mayor a cero' using errcode = '23514';
  end if;

  if precio is not null then
    -- Tarifa con precio: flete = peso × precio; sin peso queda pendiente.
    new.flete := case when new.peso_kg is null then null else round(new.peso_kg * precio, 2) end;
  else
    -- Sin tarifa o «por definir»: monto manual. Una versión anterior de la app solo manda `pago`;
    -- sin extras, ese `pago` es el flete.
    new.flete := coalesce(
      new.flete,
      case when coalesce(new.documentos_cantidad, 0) = 0 and coalesce(new.medicinas_cantidad, 0) = 0 then new.pago end
    );
  end if;

  new.pago := private.total_guia(new.flete, new.documentos_cantidad, new.documentos_precio, new.medicinas_cantidad, new.medicinas_precio);
  return new;
end $$;
revoke all on function private.fijar_cobro_guia() from public, anon, authenticated;

create or replace trigger guias_cobro
  before insert on public.guias
  for each row execute function private.fijar_cobro_guia();

-- 5) Cobro al modificar la guía (BEFORE UPDATE). No es security definer: corre con el usuario.
--    El total se recalcula SIEMPRE (también para administradores), así al capturar el peso después
--    el flete y el total se completan solos.
create or replace function private.proteger_guia_caja()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
  precio numeric(10,2);
  admin boolean := private.es_admin();
begin
  if not admin then
    new.creada_por := old.creada_por;
    new.sucursal := old.sucursal;
    new.folio := old.folio;
    new.creada_en := old.creada_en;
    -- La caja tampoco cambia los cobros de documentos y medicinas ya registrados.
    new.documentos_cantidad := old.documentos_cantidad;
    new.documentos_precio := old.documentos_precio;
    new.medicinas_cantidad := old.medicinas_cantidad;
    new.medicinas_precio := old.medicinas_precio;
    -- Una vez capturado el peso, la caja no puede borrarlo (dejaría el flete fuera del cobro).
    if old.peso_kg is not null and new.peso_kg is null then
      new.peso_kg := old.peso_kg;
    end if;
  end if;

  if new.tarifa_id is distinct from old.tarifa_id then
    if new.tarifa_id is null then
      precio := null;
    else
      select t.precio_por_kg into precio from public.tarifas t where t.id = new.tarifa_id;
      if not found then
        raise exception 'La tarifa seleccionada no existe' using errcode = '23503';
      end if;
    end if;
  elsif admin then
    precio := new.tarifa_por_kg;
  else
    precio := old.tarifa_por_kg;
  end if;
  new.tarifa_por_kg := precio;

  if new.peso_kg is not null and new.peso_kg <= 0 then
    raise exception 'El peso debe ser mayor a cero' using errcode = '23514';
  end if;

  if precio is not null then
    new.flete := case when new.peso_kg is null then null else round(new.peso_kg * precio, 2) end;
  elsif admin then
    new.flete := new.flete;                 -- el administrador puede fijar el monto manual
  else
    new.flete := old.flete;                 -- la caja no cambia montos manuales
  end if;

  new.pago := private.total_guia(new.flete, new.documentos_cantidad, new.documentos_precio, new.medicinas_cantidad, new.medicinas_precio);
  return new;
end;
$$;
-- (la función conserva su dueño y permisos previos; el trigger la invoca como siempre)

drop trigger if exists guias_proteger_caja on public.guias;
create trigger guias_proteger_caja
  before update on public.guias
  for each row execute function private.proteger_guia_caja();

-- 6) Cierre diario: mismas columnas y orden; al final, documentos, medicinas y flete.
create or replace view public.v_cierre_diario with (security_invoker = true) as
select
  (g.creada_en at time zone 'America/Mexico_City')::date as fecha,
  g.sucursal,
  g.metodo_pago,
  g.estado_pago,
  count(*)::int as guias,
  coalesce(sum(g.bultos), 0)::bigint as bultos,
  coalesce(sum(g.peso_kg), 0) as peso_kg,
  coalesce(sum(g.pago), 0) as monto,
  coalesce(sum(g.documentos_cantidad), 0)::bigint as documentos,
  coalesce(sum(g.documentos_cantidad * coalesce(g.documentos_precio, 0)), 0)::numeric(12,2) as documentos_monto,
  coalesce(sum(g.medicinas_cantidad), 0)::bigint as medicinas,
  coalesce(sum(g.medicinas_cantidad * coalesce(g.medicinas_precio, 0)), 0)::numeric(12,2) as medicinas_monto,
  coalesce(sum(g.flete), 0)::numeric(12,2) as flete,
  (count(*) filter (where g.flete is null))::int as flete_pendiente
from public.guias g
where not g.anulada
group by 1, 2, 3, 4;

revoke all on public.v_cierre_diario from anon;
grant select on public.v_cierre_diario to authenticated;

comment on column public.guias.flete is 'Cobro por envío (peso × tarifa o monto manual). NULL = flete pendiente (falta pesar).';
comment on column public.guias.documentos_precio is 'Precio por pieza de documentos (MXN).';
comment on column public.guias.medicinas_precio is 'Precio por pieza de medicinas (MXN).';
