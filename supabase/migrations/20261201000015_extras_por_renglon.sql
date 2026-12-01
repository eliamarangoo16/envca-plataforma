-- ENVCA migración 15: documentos y medicinas por renglón (cada renglón con su propio precio por pieza).
--
-- Modelo de cobro de una guía:
--   pago (total)      = flete + documentos_monto + medicinas_monto
--   documentos_detalle = [{"cantidad": 3, "precio": 50}, {"cantidad": 1, "precio": 120}]   (precio POR PIEZA)
--   documentos_cantidad = total de piezas del detalle        (la calcula la base)
--   documentos_monto    = suma de round(cantidad × precio, 2) (la calcula la base)
--   documentos_precio   = precio único si todos los renglones cuestan lo mismo; si no, NULL (compatibilidad)
--   (igual para medicinas)
-- El cliente no decide cantidad, monto, precio único ni total: los fija la base.

-- 1) Columnas nuevas (aditivas). Los CHECK se agregan aparte, con nombre, para que sean idempotentes.
alter table public.guias add column if not exists documentos_detalle jsonb not null default '[]'::jsonb;
alter table public.guias add column if not exists medicinas_detalle jsonb not null default '[]'::jsonb;
alter table public.guias add column if not exists documentos_monto numeric(10,2) not null default 0;
alter table public.guias add column if not exists medicinas_monto numeric(10,2) not null default 0;

do $$
begin
  if not exists (select 1 from pg_constraint where conrelid = 'public.guias'::regclass and conname = 'guias_documentos_monto_no_negativo') then
    alter table public.guias add constraint guias_documentos_monto_no_negativo check (documentos_monto >= 0);
  end if;
  if not exists (select 1 from pg_constraint where conrelid = 'public.guias'::regclass and conname = 'guias_medicinas_monto_no_negativo') then
    alter table public.guias add constraint guias_medicinas_monto_no_negativo check (medicinas_monto >= 0);
  end if;
  if not exists (select 1 from pg_constraint where conrelid = 'public.guias'::regclass and conname = 'guias_documentos_detalle_es_arreglo') then
    alter table public.guias add constraint guias_documentos_detalle_es_arreglo check (jsonb_typeof(documentos_detalle) = 'array');
  end if;
  if not exists (select 1 from pg_constraint where conrelid = 'public.guias'::regclass and conname = 'guias_medicinas_detalle_es_arreglo') then
    alter table public.guias add constraint guias_medicinas_detalle_es_arreglo check (jsonb_typeof(medicinas_detalle) = 'array');
  end if;
end $$;

-- 2) Con varios precios, documentos_precio puede quedar vacío aunque haya piezas: se quitan los CHECK de la migración 14.
alter table public.guias drop constraint if exists guias_documentos_requiere_precio;
alter table public.guias drop constraint if exists guias_medicinas_requiere_precio;

-- 3) Respaldo de las guías existentes: su cobro por pieza pasa a ser un solo renglón.
--    Se apagan los triggers de usuario (sin bitácora, sin modificada_en, sin recálculo): `pago` y lo demás no cambian.
--    Al repetir la migración solo se llenan las que aún tienen el detalle vacío.
alter table public.guias disable trigger guias_bitacora_trg;
alter table public.guias disable trigger guias_proteger_caja;
alter table public.guias disable trigger guias_modificada;
update public.guias
   set documentos_detalle = jsonb_build_array(jsonb_build_object('cantidad', documentos_cantidad, 'precio', documentos_precio)),
       documentos_monto   = round(documentos_cantidad * documentos_precio, 2)
 where documentos_cantidad > 0 and documentos_precio is not null and documentos_detalle = '[]'::jsonb;
update public.guias
   set medicinas_detalle = jsonb_build_array(jsonb_build_object('cantidad', medicinas_cantidad, 'precio', medicinas_precio)),
       medicinas_monto   = round(medicinas_cantidad * medicinas_precio, 2)
 where medicinas_cantidad > 0 and medicinas_precio is not null and medicinas_detalle = '[]'::jsonb;
alter table public.guias enable trigger guias_bitacora_trg;
alter table public.guias enable trigger guias_proteger_caja;
alter table public.guias enable trigger guias_modificada;

-- 4) Validación y normalización del detalle. Función pura (no lee tablas): segura con SECURITY INVOKER.
--    proteger_guia_caja() NO es security definer, así que `authenticated` necesita EXECUTE en todo lo que llame.
--    No se da a anon ni a public.
create or replace function private.normalizar_extras(detalle jsonb)
returns jsonb
language plpgsql
immutable
set search_path = ''
as $$
declare
  el jsonb;
  c numeric;
  p numeric;
  salida jsonb := '[]'::jsonb;
begin
  if detalle is null or detalle = 'null'::jsonb then
    return '[]'::jsonb;
  end if;
  if jsonb_typeof(detalle) <> 'array' then
    raise exception 'El detalle de documentos o medicinas debe ser una lista de renglones' using errcode = '23514';
  end if;
  if jsonb_array_length(detalle) > 50 then
    raise exception 'Máximo 50 renglones de documentos o medicinas' using errcode = '23514';
  end if;

  for el in select value from jsonb_array_elements(detalle) loop
    if jsonb_typeof(el) <> 'object' then
      raise exception 'Cada renglón de documentos o medicinas debe tener cantidad y precio' using errcode = '23514';
    end if;
    if jsonb_typeof(el -> 'cantidad') is distinct from 'number' or jsonb_typeof(el -> 'precio') is distinct from 'number' then
      raise exception 'Cada renglón de documentos o medicinas debe tener cantidad y precio numéricos' using errcode = '23514';
    end if;
    c := (el ->> 'cantidad')::numeric;
    p := (el ->> 'precio')::numeric;
    if c <> trunc(c) or c < 1 or c > 100000 then
      raise exception 'La cantidad de cada renglón debe ser un entero de 1 a 100000' using errcode = '23514';
    end if;
    if p < 0 or p > 1000000 then
      raise exception 'El precio de cada renglón debe estar entre 0 y 1,000,000' using errcode = '23514';
    end if;
    salida := salida || jsonb_build_array(jsonb_build_object('cantidad', c::integer, 'precio', round(p, 2)));
  end loop;
  return salida;
end $$;
revoke all on function private.normalizar_extras(jsonb) from public, anon;
grant execute on function private.normalizar_extras(jsonb) to authenticated;

-- 5) Resumen de un detalle ya normalizado: piezas, monto y precio único (NULL si hay precios distintos o no hay renglones).
create or replace function private.resumen_extras(detalle jsonb)
returns table (piezas integer, monto numeric, precio_unico numeric)
language sql
immutable
set search_path = ''
as $$
  select
    coalesce(sum((r ->> 'cantidad')::integer), 0)::integer,
    coalesce(sum(round((r ->> 'cantidad')::numeric * (r ->> 'precio')::numeric, 2)), 0)::numeric,
    case when count(distinct (r ->> 'precio')::numeric) = 1 then min((r ->> 'precio')::numeric) else null end
  from jsonb_array_elements(detalle) r
$$;
revoke all on function private.resumen_extras(jsonb) from public, anon;
grant execute on function private.resumen_extras(jsonb) to authenticated;

-- 6) Aplica los extras de un rubro. `etiqueta` es para el mensaje de error («los documentos», «las medicinas»).
--    Compatibilidad con la app anterior: si no hay detalle pero sí cantidad (+ precio), el detalle es un solo renglón.
create or replace function private.aplicar_extras(etiqueta text, p_detalle jsonb, p_cantidad integer, p_precio numeric)
returns table (detalle jsonb, cantidad integer, precio numeric, monto numeric)
language plpgsql
immutable
set search_path = ''
as $$
declare
  d jsonb := case when p_detalle is null or p_detalle = 'null'::jsonb then '[]'::jsonb else p_detalle end;
  r record;
begin
  if d = '[]'::jsonb and coalesce(p_cantidad, 0) > 0 then
    if p_precio is null then
      raise exception 'Falta el precio de %', etiqueta using errcode = '23514';
    end if;
    d := jsonb_build_array(jsonb_build_object('cantidad', p_cantidad, 'precio', p_precio));
  end if;
  d := private.normalizar_extras(d);
  select * into r from private.resumen_extras(d);
  if r.monto > 9999999.99 then
    raise exception 'El monto de % es demasiado grande', etiqueta using errcode = '23514';
  end if;
  return query select d, r.piezas, r.precio_unico, r.monto;
end $$;
revoke all on function private.aplicar_extras(text, jsonb, integer, numeric) from public, anon;
grant execute on function private.aplicar_extras(text, jsonb, integer, numeric) to authenticated;

-- 7) Total de la guía (firma nueva). Se reemplazan primero los triggers que la usan y después se elimina la firma vieja.
create or replace function private.total_guia(flete numeric, documentos_monto numeric, medicinas_monto numeric)
returns numeric
language sql
immutable
set search_path = ''
as $$
  select round(coalesce(flete, 0) + coalesce(documentos_monto, 0) + coalesce(medicinas_monto, 0), 2)
$$;
revoke all on function private.total_guia(numeric, numeric, numeric) from public, anon;
grant execute on function private.total_guia(numeric, numeric, numeric) to authenticated;

-- 8) Cobro al crear la guía (BEFORE INSERT).
create or replace function private.fijar_cobro_guia()
returns trigger
language plpgsql security definer
set search_path = ''
as $$
declare
  precio numeric(10,2);
  x record;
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

  -- Extras: la base fija piezas, monto y precio único a partir del detalle.
  select * into x from private.aplicar_extras('los documentos', new.documentos_detalle, new.documentos_cantidad, new.documentos_precio);
  new.documentos_detalle := x.detalle; new.documentos_cantidad := x.cantidad; new.documentos_precio := x.precio; new.documentos_monto := x.monto;
  select * into x from private.aplicar_extras('las medicinas', new.medicinas_detalle, new.medicinas_cantidad, new.medicinas_precio);
  new.medicinas_detalle := x.detalle; new.medicinas_cantidad := x.cantidad; new.medicinas_precio := x.precio; new.medicinas_monto := x.monto;

  if precio is not null then
    -- Tarifa con precio: flete = peso × precio; sin peso queda pendiente.
    new.flete := case when new.peso_kg is null then null else round(new.peso_kg * precio, 2) end;
  else
    -- Sin tarifa o «por definir»: monto manual. Una versión anterior de la app solo manda `pago`;
    -- sin extras, ese `pago` es el flete.
    new.flete := coalesce(
      new.flete,
      case when new.documentos_cantidad = 0 and new.medicinas_cantidad = 0 then new.pago end
    );
  end if;

  new.pago := private.total_guia(new.flete, new.documentos_monto, new.medicinas_monto);
  return new;
end $$;
revoke all on function private.fijar_cobro_guia() from public, anon, authenticated;

create or replace trigger guias_cobro
  before insert on public.guias
  for each row execute function private.fijar_cobro_guia();

-- 9) Cobro al modificar la guía (BEFORE UPDATE). No es security definer: corre con el usuario.
--    El total se recalcula SIEMPRE (también para administradores).
create or replace function private.proteger_guia_caja()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
  precio numeric(10,2);
  admin boolean := private.es_admin();
  x record;
begin
  if not admin then
    new.creada_por := old.creada_por;
    new.sucursal := old.sucursal;
    new.folio := old.folio;
    new.creada_en := old.creada_en;
    -- La caja tampoco cambia los cobros de documentos y medicinas ya registrados.
    new.documentos_detalle := old.documentos_detalle;
    new.documentos_cantidad := old.documentos_cantidad;
    new.documentos_precio := old.documentos_precio;
    new.documentos_monto := old.documentos_monto;
    new.medicinas_detalle := old.medicinas_detalle;
    new.medicinas_cantidad := old.medicinas_cantidad;
    new.medicinas_precio := old.medicinas_precio;
    new.medicinas_monto := old.medicinas_monto;
    -- Una vez capturado el peso, la caja no puede borrarlo (dejaría el flete fuera del cobro).
    if old.peso_kg is not null and new.peso_kg is null then
      new.peso_kg := old.peso_kg;
    end if;
  else
    -- Administrador. Si cambió el detalle, vale el detalle (vaciarlo = sin piezas). Si NO lo tocó pero sí cambió
    -- cantidad o precio (cliente anterior), el detalle se reconstruye como un solo renglón (o queda vacío si la cantidad es 0).
    if new.documentos_detalle is distinct from old.documentos_detalle then
      if new.documentos_detalle is null or new.documentos_detalle = '[]'::jsonb then new.documentos_cantidad := 0; end if;
    elsif new.documentos_cantidad is distinct from old.documentos_cantidad or new.documentos_precio is distinct from old.documentos_precio then
      new.documentos_detalle := '[]'::jsonb;
    end if;
    if new.medicinas_detalle is distinct from old.medicinas_detalle then
      if new.medicinas_detalle is null or new.medicinas_detalle = '[]'::jsonb then new.medicinas_cantidad := 0; end if;
    elsif new.medicinas_cantidad is distinct from old.medicinas_cantidad or new.medicinas_precio is distinct from old.medicinas_precio then
      new.medicinas_detalle := '[]'::jsonb;
    end if;
  end if;

  -- Con detalle vacío, aplicar_extras reconstruye un renglón desde cantidad/precio (si hay cantidad).
  select * into x from private.aplicar_extras('los documentos', new.documentos_detalle, new.documentos_cantidad, new.documentos_precio);
  new.documentos_detalle := x.detalle; new.documentos_cantidad := x.cantidad; new.documentos_precio := x.precio; new.documentos_monto := x.monto;
  select * into x from private.aplicar_extras('las medicinas', new.medicinas_detalle, new.medicinas_cantidad, new.medicinas_precio);
  new.medicinas_detalle := x.detalle; new.medicinas_cantidad := x.cantidad; new.medicinas_precio := x.precio; new.medicinas_monto := x.monto;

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

  new.pago := private.total_guia(new.flete, new.documentos_monto, new.medicinas_monto);
  return new;
end;
$$;
-- (la función conserva su dueño y permisos previos; el trigger la invoca como siempre)

drop trigger if exists guias_proteger_caja on public.guias;
create trigger guias_proteger_caja
  before update on public.guias
  for each row execute function private.proteger_guia_caja();

-- 10) Ya nadie usa la firma vieja de total_guia (los dos triggers están reemplazados arriba).
drop function if exists private.total_guia(numeric, integer, numeric, integer, numeric);

-- 11) Cierre diario: mismas columnas y orden que la migración 14; los montos salen de las columnas nuevas.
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
  coalesce(sum(g.documentos_monto), 0)::numeric(12,2) as documentos_monto,
  coalesce(sum(g.medicinas_cantidad), 0)::bigint as medicinas,
  coalesce(sum(g.medicinas_monto), 0)::numeric(12,2) as medicinas_monto,
  coalesce(sum(g.flete), 0)::numeric(12,2) as flete,
  (count(*) filter (where g.flete is null))::int as flete_pendiente
from public.guias g
where not g.anulada
group by 1, 2, 3, 4;

revoke all on public.v_cierre_diario from anon;
grant select on public.v_cierre_diario to authenticated;

comment on column public.guias.documentos_detalle is 'Renglones de documentos: [{"cantidad": entero >= 1, "precio": por pieza}]. Lo normaliza la base.';
comment on column public.guias.medicinas_detalle is 'Renglones de medicinas: [{"cantidad": entero >= 1, "precio": por pieza}]. Lo normaliza la base.';
comment on column public.guias.documentos_monto is 'Suma de cantidad × precio de los renglones de documentos (MXN). Lo calcula la base.';
comment on column public.guias.medicinas_monto is 'Suma de cantidad × precio de los renglones de medicinas (MXN). Lo calcula la base.';
comment on column public.guias.documentos_cantidad is 'Total de piezas de documentos (suma del detalle). Lo calcula la base.';
comment on column public.guias.medicinas_cantidad is 'Total de piezas de medicinas (suma del detalle). Lo calcula la base.';
comment on column public.guias.documentos_precio is 'Precio por pieza de documentos si todos los renglones cuestan lo mismo; NULL si hay precios distintos (compatibilidad).';
comment on column public.guias.medicinas_precio is 'Precio por pieza de medicinas si todos los renglones cuestan lo mismo; NULL si hay precios distintos (compatibilidad).';
