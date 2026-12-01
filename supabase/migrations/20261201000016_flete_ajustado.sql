-- ENVCA migración 16: flete ajustado a mano (opcional) con nombre obligatorio de quien lo modificó.
--
-- Con una tarifa de precio fijo, el flete normal es peso × tarifa por kg. La caja puede, solo AL CREAR la guía,
-- cambiar ese monto; entonces el sistema exige el nuevo monto y el nombre de quien modificó el precio.
--   flete_calculado    = peso × tarifa que daba el sistema (NULL si no hay tarifa con precio o aún no hay peso)
--   flete_ajustado     = true si el flete se fijó a mano sobre una tarifa con precio
--   flete_ajustado_por = nombre de quien modificó el precio (obligatorio si flete_ajustado)
-- Con tarifa «por definir» o sin tarifa el monto ya es manual: no es un ajuste y no pide nombre.
-- Un flete ajustado NO se recalcula al capturar el peso después. Solo un administrador puede cambiarlo o quitarlo luego.

-- 1) Columnas nuevas (aditivas). El CHECK se agrega aparte, con nombre, para que sea idempotente.
alter table public.guias add column if not exists flete_calculado numeric(10,2);
alter table public.guias add column if not exists flete_ajustado boolean not null default false;
alter table public.guias add column if not exists flete_ajustado_por text;

do $$
begin
  if not exists (select 1 from pg_constraint where conrelid = 'public.guias'::regclass and conname = 'guias_flete_ajustado_requiere_nombre') then
    alter table public.guias add constraint guias_flete_ajustado_requiere_nombre
      check (not flete_ajustado or (flete is not null and length(btrim(coalesce(flete_ajustado_por, ''))) >= 2));
  end if;
end $$;

-- 2) Respaldo: en las guías existentes con tarifa y peso, flete_calculado = peso × tarifa.
--    Se apagan los triggers de usuario (sin bitácora, sin modificada_en, sin recálculo): `pago` y `flete` no cambian.
alter table public.guias disable trigger guias_bitacora_trg;
alter table public.guias disable trigger guias_proteger_caja;
alter table public.guias disable trigger guias_modificada;
update public.guias
   set flete_calculado = round(peso_kg * tarifa_por_kg, 2)
 where tarifa_por_kg is not null and peso_kg is not null and flete_calculado is null;
alter table public.guias enable trigger guias_bitacora_trg;
alter table public.guias enable trigger guias_proteger_caja;
alter table public.guias enable trigger guias_modificada;

-- 3) Cobro al crear la guía (BEFORE INSERT). Parte de la versión de la migración 15.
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

  new.flete_ajustado := coalesce(new.flete_ajustado, false);

  if precio is not null then
    -- Tarifa con precio: el sistema calcula peso × precio (sin peso queda pendiente).
    new.flete_calculado := case when new.peso_kg is null then null else round(new.peso_kg * precio, 2) end;
    if new.flete_ajustado then
      -- Ajuste manual: exige monto y nombre de quien modificó el precio.
      if new.flete is null or new.flete < 0 then
        raise exception 'Escribe el monto del flete ajustado' using errcode = '23514';
      end if;
      if length(btrim(coalesce(new.flete_ajustado_por, ''))) < 2 then
        raise exception 'Escribe el nombre de quien modificó el precio del flete' using errcode = '23514';
      end if;
      new.flete := round(new.flete, 2);
      new.flete_ajustado_por := btrim(new.flete_ajustado_por);
    else
      new.flete := new.flete_calculado;
      new.flete_ajustado_por := null;
    end if;
  else
    -- Sin tarifa o «por definir»: monto manual, que no es un ajuste. Una versión anterior de la app solo manda `pago`;
    -- sin extras, ese `pago` es el flete.
    new.flete_ajustado := false;
    new.flete_ajustado_por := null;
    new.flete_calculado := null;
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

-- 4) Cobro al modificar la guía (BEFORE UPDATE). No es security definer: corre con el usuario.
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
    -- La caja no ajusta ni quita el ajuste del flete después de crear la guía.
    new.flete_ajustado := old.flete_ajustado;
    new.flete_ajustado_por := old.flete_ajustado_por;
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

  new.flete_ajustado := coalesce(new.flete_ajustado, false);

  if precio is not null then
    new.flete_calculado := case when new.peso_kg is null then null else round(new.peso_kg * precio, 2) end;
    if admin then
      if new.flete_ajustado then
        if new.flete is null or new.flete < 0 then
          raise exception 'Escribe el monto del flete ajustado' using errcode = '23514';
        end if;
        if length(btrim(coalesce(new.flete_ajustado_por, ''))) < 2 then
          raise exception 'Escribe el nombre de quien modificó el precio del flete' using errcode = '23514';
        end if;
        new.flete := round(new.flete, 2);
        new.flete_ajustado_por := btrim(new.flete_ajustado_por);
      else
        new.flete := new.flete_calculado;
        new.flete_ajustado_por := null;
      end if;
    elsif new.flete_ajustado then
      new.flete := old.flete;               -- capturar el peso no pisa un flete ajustado
    else
      new.flete := new.flete_calculado;
    end if;
  else
    -- Sin precio (sin tarifa o «por definir»): monto manual, no es un ajuste.
    new.flete_calculado := null;
    if admin then
      new.flete_ajustado := false;
      new.flete_ajustado_por := null;
      new.flete := new.flete;               -- el administrador puede fijar el monto manual
    else
      -- La caja no cambia montos manuales ni puede borrar el registro de un ajuste (p. ej. cambiando la tarifa).
      new.flete := old.flete;
      new.flete_ajustado := old.flete_ajustado;
      new.flete_ajustado_por := old.flete_ajustado_por;
    end if;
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

comment on column public.guias.flete_calculado is 'Peso × tarifa por kg que calculó el sistema (MXN). NULL si no hay tarifa con precio o aún no hay peso.';
comment on column public.guias.flete_ajustado is 'true si el flete se fijó a mano sobre una tarifa con precio (exige nombre en flete_ajustado_por).';
comment on column public.guias.flete_ajustado_por is 'Nombre de quien modificó el precio del flete. Obligatorio si flete_ajustado.';
