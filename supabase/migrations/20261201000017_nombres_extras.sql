-- ENVCA migración 17: nombre de cada documento o medicina (por renglón) + lista guardada de nombres comunes.
--
-- Cada renglón del detalle pasa a ser {"nombre": "Acta de nacimiento", "cantidad": 2, "precio": 50}.
-- El nombre es opcional en la base (guías anteriores y la app publicada no lo mandan); la app nueva lo exige.
-- Los nombres que se escriben en una guía se guardan solos en public.catalogo_extras para elegirlos la próxima vez.
-- No cambia cobros, flete, vistas ni los demás triggers.

-- 1) Lista guardada de nombres.
create table if not exists public.catalogo_extras (
  id uuid primary key default gen_random_uuid(),
  tipo text not null check (tipo in ('documento', 'medicina')),
  nombre text not null check (length(btrim(nombre)) between 2 and 120),
  activo boolean not null default true,
  creado_por uuid default auth.uid() references auth.users (id) on delete set null,
  creado_en timestamptz not null default now()
);

create unique index if not exists catalogo_extras_tipo_nombre_uq
  on public.catalogo_extras (tipo, lower(btrim(nombre)));
create index if not exists catalogo_extras_creado_por_idx on public.catalogo_extras (creado_por);

alter table public.catalogo_extras enable row level security;
revoke all on public.catalogo_extras from anon, authenticated;
grant select, insert, update on public.catalogo_extras to authenticated;   -- sin DELETE: los nombres se quitan con activo = false

-- Leen administrador y sucursal (admin_n2 y rutero no ven nada).
drop policy if exists catalogo_extras_leer on public.catalogo_extras;
create policy catalogo_extras_leer on public.catalogo_extras for select to authenticated
  using ((select private.mi_rol()) in ('administrador', 'sucursal'));

drop policy if exists catalogo_extras_insertar on public.catalogo_extras;
create policy catalogo_extras_insertar on public.catalogo_extras for insert to authenticated
  with check ((select private.mi_rol()) in ('administrador', 'sucursal')
              and creado_por = (select auth.uid()));

drop policy if exists catalogo_extras_actualizar on public.catalogo_extras;
create policy catalogo_extras_actualizar on public.catalogo_extras for update to authenticated
  using ((select private.es_admin())) with check ((select private.es_admin()));

drop policy if exists catalogo_extras_borrar on public.catalogo_extras;

-- 2) Validación del detalle: igual que en la migración 15, con `nombre` opcional.
--    Salida: {nombre?, cantidad, precio}. El nombre se guarda sin espacios sobrantes (también los repetidos del medio);
--    más de 120 caracteres es error 23514; vacío (o null) se omite.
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
  n text;
  renglon jsonb;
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

    n := null;
    if el ? 'nombre' and jsonb_typeof(el -> 'nombre') <> 'null' then
      if jsonb_typeof(el -> 'nombre') <> 'string' then
        raise exception 'El nombre de cada documento o medicina debe ser texto' using errcode = '23514';
      end if;
      n := btrim(regexp_replace(el ->> 'nombre', '\s+', ' ', 'g'));
      if length(n) > 120 then
        raise exception 'El nombre de cada documento o medicina puede tener máximo 120 caracteres' using errcode = '23514';
      end if;
      if n = '' then n := null; end if;
    end if;

    renglon := jsonb_build_object('cantidad', c::integer, 'precio', round(p, 2));
    if n is not null then
      renglon := jsonb_build_object('nombre', n) || renglon;
    end if;
    salida := salida || jsonb_build_array(renglon);
  end loop;
  return salida;
end $$;
revoke all on function private.normalizar_extras(jsonb) from public, anon;
grant execute on function private.normalizar_extras(jsonb) to authenticated;

-- 3) Al guardar una guía, sus nombres pasan a la lista (sin repetir, sin reactivar los quitados).
--    SECURITY DEFINER: la sucursal puede crear guías aunque no pueda editar la lista.
--    Se omiten nombres de menos de 2 letras (la tabla no los admite) para no tumbar el guardado de la guía.
create or replace function private.registrar_catalogo_extras()
returns trigger
language plpgsql security definer
set search_path = ''
as $$
begin
  insert into public.catalogo_extras (tipo, nombre, creado_por)
  select distinct on (t.tipo, lower(btrim(t.nombre))) t.tipo, btrim(t.nombre), (select auth.uid())
    from (
      select 'documento'::text as tipo, r ->> 'nombre' as nombre
        from jsonb_array_elements(coalesce(new.documentos_detalle, '[]'::jsonb)) r
      union all
      select 'medicina'::text, r ->> 'nombre'
        from jsonb_array_elements(coalesce(new.medicinas_detalle, '[]'::jsonb)) r
    ) t
   where t.nombre is not null and length(btrim(t.nombre)) between 2 and 120
  on conflict (tipo, lower(btrim(nombre))) do nothing;
  return null;
end $$;
revoke all on function private.registrar_catalogo_extras() from public, anon, authenticated;

drop trigger if exists guias_registrar_catalogo_extras on public.guias;
create trigger guias_registrar_catalogo_extras
  after insert or update of documentos_detalle, medicinas_detalle on public.guias
  for each row execute function private.registrar_catalogo_extras();
