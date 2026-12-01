import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link, useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { supabase } from '../lib/supabase';
import { q, traerTodo } from '../lib/api';
import { aCSV, descargarCSV } from '../lib/csv';
import { useQuery, useDebounced } from '../lib/hooks';
import { useAuth } from '../lib/auth';
import { nuevoId } from '../lib/ids';
import { borrarBorrador, cargarBorrador, guardarBorrador } from '../lib/borrador';
import { esConflictoId } from '../lib/errors';
import { calcularMonto, contenidoCompleto, csvLineas, fmtMXN, fmtNum3, lineasConNombre, lineasDeGuia, montoGuia, montoLineas, num2, parseNumero, piezasLineas, redondear2, subtotal, textoLineas, totalGuia } from '../lib/money';
import { fechaHoraLocal, fechaHoraMX, fechaLarga, fechaMX, proximoEnvio, timestampMX } from '../lib/time';
import { ESTADOS_PAGO, METODOS_PAGO, type ConfigGuia, type Guia, type ItemCatalogo, type LineaExtra, type Tarifa, type TipoExtra } from '../lib/types';
import { Aviso, AutoTexto, Campo, Cargando, Confirmar, ErrorCaja, Pagina, Vacio } from '../components/ui';
import { GuiaHoja } from '../components/GuiaHoja';
import { Icon } from '../components/Icon';

// ------------------------------------------------------------ Nueva guía
interface RenglonForm { nombre: string; cant: string; precio: string }

interface Form {
  tarifaId: string; destino: string;
  remitente: string; remitente_telefono: string; remitente_id: string; remitente_municipio: string; remitente_direccion: string;
  destinatario: string; destinatario_telefonos: string; direccion_eeuu: string; ciudad: string; estado: string; zip: string;
  contenido: string; bultos: string; peso: string; perecedero: boolean; valor: string;
  montoManual: string;
  /** Cambiar el flete (solo con tarifa de precio fijo): casilla, monto y nombre de quien modifica el precio. */
  ajustar: boolean; montoAjustado: string; ajustadoPor: string;
  metodo: string; estadoPago: string; fechaEnvio: string;
  recibe: string; punto: string; notas: string;
  /** Renglones de documentos y medicinas (texto tal como se escribe). Vacío = no hay. */
  docs: RenglonForm[]; meds: RenglonForm[];
}

const VACIO: Form = {
  tarifaId: '', destino: '', remitente: '', remitente_telefono: '', remitente_id: '', remitente_municipio: '', remitente_direccion: '',
  destinatario: '', destinatario_telefonos: '', direccion_eeuu: '', ciudad: '', estado: '', zip: '', contenido: '', bultos: '1', peso: '',
  perecedero: false, valor: '', montoManual: '', ajustar: false, montoAjustado: '', ajustadoPor: '', metodo: 'Efectivo', estadoPago: 'Pagado', fechaEnvio: '', recibe: '', punto: '', notas: '',
  docs: [], meds: [],
};

/** Resultado de leer los renglones de un rubro: los válidos (para los totales) y un mensaje por cada renglón con error. */
interface EvaluacionLineas { lineas: LineaExtra[]; errores: (string | null)[]; mensaje: string | null }

/** Lee los renglones. Un renglón totalmente vacío se ignora; si no, necesita nombre (2 o más letras), cantidad entera ≥ 1 y precio ≥ 0. */
function evaluarLineas(rubro: string, filas: RenglonForm[]): EvaluacionLineas {
  const lineas: LineaExtra[] = [];
  const errores = filas.map((r, i): string | null => {
    if (!renglonConDatos(r)) return null;
    const nombre = r.nombre.trim().replace(/\s+/g, ' ');
    if (nombre.length < 2) return `${rubro}, renglón ${i + 1}: escribe el nombre.`;
    if (nombre.length > 120) return `${rubro}, renglón ${i + 1}: el nombre es demasiado largo (máximo 120 caracteres).`;
    const c = parseNumero(r.cant);
    if (c === null || !Number.isInteger(c) || c < 1) return `${rubro}, renglón ${i + 1}: la cantidad debe ser un número entero de 1 en adelante.`;
    const p = r.precio.trim() === '' ? null : parseNumero(r.precio);
    if (p === null || p < 0) return `${rubro}, renglón ${i + 1}: escribe el precio por pieza (0 o más).`;
    lineas.push({ nombre, cantidad: c, precio: redondear2(p) });
    return null;
  });
  return { lineas, errores, mensaje: errores.find((e) => e !== null) ?? null };
}

/** Un borrador anterior guardaba una sola cantidad y un solo precio: se convierte en un renglón. */
function formDeBorrador(guardado: Record<string, unknown> | undefined): Partial<Form> {
  if (!guardado) return {};
  const { docCant, docPrecio, medCant, medPrecio, ...resto } = guardado as Record<string, unknown> & { docCant?: string; docPrecio?: string; medCant?: string; medPrecio?: string };
  const renglones = (nuevo: unknown, cant: unknown, precio: unknown): RenglonForm[] => {
    if (Array.isArray(nuevo)) return nuevo.map((r) => ({ nombre: String((r as Partial<RenglonForm>)?.nombre ?? ''), cant: String((r as RenglonForm)?.cant ?? ''), precio: String((r as RenglonForm)?.precio ?? '') }));
    const c = parseNumero(String(cant ?? ''));
    return c !== null && c > 0 ? [{ nombre: '', cant: String(cant).trim(), precio: String(precio ?? '').trim() }] : [];
  };
  return { ...(resto as Partial<Form>), docs: renglones(resto.docs, docCant, docPrecio), meds: renglones(resto.meds, medCant, medPrecio) };
}

/** Un renglón sin nada escrito (nombre, cantidad y precio vacíos) se ignora. */
const renglonConDatos = (r: RenglonForm) => !(r.nombre.trim() === '' && r.cant.trim() === '' && r.precio.trim() === '');

/** Lista de renglones (nombre + cantidad + precio por pieza) de un rubro: documentos o medicinas. */
function ListaRenglones({ rubro, singular, filas, onCambiar, evaluacion, prueba, sugerencias, listaId, etiquetaNombre }: {
  rubro: string; singular: string; filas: RenglonForm[]; onCambiar: (f: RenglonForm[]) => void; evaluacion: EvaluacionLineas; prueba: string;
  /** Nombres guardados para el autocompletado (vacío si no se pudo cargar: el campo sigue siendo texto libre). */
  sugerencias: string[]; listaId: string; etiquetaNombre: string;
}) {
  const cambiar = (i: number, k: keyof RenglonForm, v: string) => onCambiar(filas.map((r, j) => (j === i ? { ...r, [k]: v } : r)));
  const quitar = (i: number) => onCambiar(filas.filter((_, j) => j !== i));
  return (
    <div className="col" style={{ gap: '.6rem' }}>
      <h3 style={{ margin: 0 }}>{rubro}</h3>
      <datalist id={listaId}>{sugerencias.map((n) => <option key={n} value={n} />)}</datalist>
      {filas.map((r, i) => {
        const c = parseNumero(r.cant);
        const p = r.precio.trim() === '' ? null : parseNumero(r.precio);
        const sub = c !== null && Number.isInteger(c) && c >= 1 && p !== null && p >= 0 ? subtotal(c, p) : null;
        return (
          <div key={i} className="tarjeta panel col" style={{ gap: '.5rem' }} data-testid={`${prueba}-renglon`}>
            <Campo etiqueta={`${etiquetaNombre} (${i + 1})`}>
              <input type="text" list={listaId} value={r.nombre} onChange={(e) => cambiar(i, 'nombre', e.target.value)} autoComplete="off" maxLength={120} placeholder={`Elige de la lista o escribe uno nuevo`} data-testid={`${prueba}-nombre`} />
            </Campo>
            <div className="grid2">
              <Campo etiqueta={`${rubro} ${i + 1}: cantidad`}><input type="text" inputMode="numeric" value={r.cant} onChange={(e) => cambiar(i, 'cant', e.target.value)} placeholder="1" /></Campo>
              <Campo etiqueta="Precio por pieza (MXN)"><input type="text" inputMode="decimal" value={r.precio} onChange={(e) => cambiar(i, 'precio', e.target.value)} placeholder="0.00" /></Campo>
            </div>
            <div className="fila entre">
              <span className="peq muted" data-testid={`${prueba}-sub`}>Subtotal: <b>{sub !== null ? fmtMXN(sub) : '—'}</b></span>
              <button className="btn chico" type="button" onClick={() => quitar(i)} aria-label={`Quitar ${singular} ${i + 1}`}>Quitar</button>
            </div>
            {evaluacion.errores[i] && <Aviso tipo="warn">{evaluacion.errores[i]}</Aviso>}
          </div>
        );
      })}
      <button className="btn bloque" type="button" onClick={() => onCambiar([...filas, { nombre: '', cant: '1', precio: '' }])}>+ Agregar {singular}</button>
      <div className="peq muted" data-testid={`${prueba}-total`}>Total {rubro.toLowerCase()}: {piezasLineas(evaluacion.lineas)} {piezasLineas(evaluacion.lineas) === 1 ? 'pieza' : 'piezas'} · <b>{fmtMXN(montoLineas(evaluacion.lineas))}</b></div>
    </div>
  );
}

export function NuevaGuia() {
  const { perfil, userId } = useAuth();
  const nav = useNavigate();
  const tarifas = useQuery<Tarifa[]>(() => q(supabase.from('tarifas').select('id,destino,precio_por_kg,moneda,activa').order('destino')), []);
  // Nombres guardados de documentos y medicinas (autocompletado). Si la consulta falla, los campos siguen aceptando texto libre.
  const catalogo = useQuery<ItemCatalogo[]>(() => q(supabase.from('catalogo_extras').select('id,tipo,nombre,activo').eq('activo', true).order('nombre')), []);
  const sugerencias = useMemo(() => {
    const por = (t: TipoExtra) => (catalogo.error ? [] : (catalogo.data ?? []).filter((c) => c.tipo === t).map((c) => c.nombre));
    return { documento: por('documento'), medicina: por('medicina') };
  }, [catalogo.data, catalogo.error]);
  const uid = userId ?? 'sin-usuario';
  // El id y el formulario sobreviven a salir y volver mientras la guía no esté confirmada (mismo id en cada reintento).
  const [inicial] = useState(() => cargarBorrador<Form>(uid));
  const [f, setF] = useState<Form>(() => {
    const base: Form = { ...VACIO, fechaEnvio: proximoEnvio(), ...formDeBorrador(inicial?.form as unknown as Record<string, unknown> | undefined) };
    if (!base.fechaEnvio || base.fechaEnvio < fechaMX()) base.fechaEnvio = proximoEnvio();   // un borrador viejo no conserva una fecha pasada
    return base;
  });
  const [error, setError] = useState<string | null>(null);
  const [guardando, setGuardando] = useState(false);
  const [idGuia, setIdGuia] = useState(() => inicial?.id ?? nuevoId());
  const [intentado, setIntentado] = useState(inicial?.intentado ?? false);   // ya se mandó al servidor y no hubo confirmación
  useEffect(() => { guardarBorrador(uid, { id: idGuia, form: f, intentado }); }, [uid, idGuia, f, intentado]);
  const sucio = JSON.stringify({ ...f, fechaEnvio: '' }) !== JSON.stringify({ ...VACIO, fechaEnvio: '' });
  function descartarBorrador() {
    borrarBorrador(uid);
    setIdGuia(nuevoId()); setIntentado(false); setError(null);
    setF({ ...VACIO, fechaEnvio: proximoEnvio() });
  }

  const lista = (tarifas.data ?? []).filter((t) => t.activa !== false);
  const tarifa = lista.find((t) => t.id === f.tarifaId) ?? null;
  const precio = tarifa?.precio_por_kg ?? null;
  const pesoEscrito = f.peso.trim() !== '';
  const peso = parseNumero(f.peso);                       // null si está vacío o no es válido
  const pesoValido = peso !== null && peso > 0;
  const manual = !tarifa || precio === null;
  const montoManual = parseNumero(f.montoManual);
  // Flete: con tarifa de precio fijo = peso × precio (sin peso queda pendiente); si no, el monto manual.
  // Con tarifa de precio fijo, el flete puede cambiarse a mano (opcional); entonces la base exige el nombre de quien lo modificó.
  const ajustando = !manual && f.ajustar;
  const montoAjustado = parseNumero(f.montoAjustado);
  const calculado = !manual && pesoValido ? calcularMonto(peso!, precio!) : null;
  const flete = manual ? (montoManual !== null ? redondear2(montoManual) : null)
    : ajustando ? (montoAjustado !== null ? redondear2(montoAjustado) : null)
    : calculado;
  const fletePendiente = !manual && !ajustando && !pesoEscrito;
  const evalDocs = evaluarLineas('Documentos', f.docs);
  const evalMeds = evaluarLineas('Medicinas', f.meds);
  const montoDocs = montoLineas(evalDocs.lineas);
  const montoMeds = montoLineas(evalMeds.lineas);
  const extras = redondear2(montoDocs + montoMeds);
  // Vista previa del contenido impreso. Un renglón sin nombre todavía se muestra como «documento sin nombre».
  const vistaContenido = contenidoCompleto({
    contenido: f.contenido,
    documentos_detalle: f.docs.filter(renglonConDatos).map((r) => ({ nombre: r.nombre, cantidad: Number(parseNumero(r.cant) ?? 1), precio: 0 })),
    medicinas_detalle: f.meds.filter(renglonConDatos).map((r) => ({ nombre: r.nombre, cantidad: Number(parseNumero(r.cant) ?? 1), precio: 0 })),
  }, true);
  const monto = totalGuia(flete, montoDocs, montoMeds);   // total a cobrar

  const set = <K extends keyof Form>(k: K, v: Form[K]) => setF((x) => ({ ...x, [k]: v }));
  const inp = (k: keyof Form, props: Record<string, unknown> = {}) => ({ value: f[k] as string, onChange: (e: { target: { value: string } }) => set(k, e.target.value as never), ...props });

  function elegirTarifa(id: string) {
    const t = lista.find((x) => x.id === id);
    // Al cambiar de tarifa se quita el ajuste del flete: el monto escrito era para la tarifa anterior.
    setF((x) => ({ ...x, tarifaId: id, destino: t?.destino ?? '', ciudad: x.ciudad || t?.destino || '', ajustar: false, montoAjustado: '' }));
  }

  async function guardar() {
    setError(null);
    if (!userId || !perfil?.sucursal) { setError('Tu usuario no tiene sucursal asignada. Contacta a un administrador.'); return; }
    if (!f.remitente.trim()) return setError('Escribe el nombre del remitente.');
    if (!f.destinatario.trim()) return setError('Escribe el nombre del destinatario.');
    if (!f.direccion_eeuu.trim()) return setError('Escribe la dirección en EE. UU.');
    // Con documentos o medicinas, el contenido escrito puede quedar vacío: los nombres se agregan solos.
    const hayExtras = f.docs.some(renglonConDatos) || f.meds.some(renglonConDatos);
    if (!f.contenido.trim() && !hayExtras) return setError('Describe el contenido del paquete.');
    const bultos = parseNumero(f.bultos);
    if (bultos === null || bultos < 1 || !Number.isInteger(bultos)) return setError('Los bultos deben ser un número entero de 1 en adelante.');
    if (pesoEscrito && !pesoValido) return setError('El peso debe ser un número mayor a 0 (o déjalo vacío para capturarlo después).');
    if (manual && (flete === null || flete < 0)) return setError('Captura el monto a cobrar.');
    if (ajustando && (flete === null || flete < 0)) return setError('Escribe el monto del flete ajustado (0 o más).');
    if (ajustando && f.ajustadoPor.trim().length < 2) return setError('Escribe el nombre de quien modifica el precio del flete.');
    if (evalDocs.mensaje) return setError(evalDocs.mensaje);
    if (evalMeds.mensaje) return setError(evalMeds.mensaje);
    const valor = f.valor.trim() === '' ? null : parseNumero(f.valor);
    if (f.valor.trim() !== '' && (valor === null || valor < 0)) return setError('El valor declarado no es válido.');

    const fila = {
      id: idGuia, sucursal: perfil.sucursal, creada_por: userId,
      fecha_recepcion: timestampMX(), fecha_envio: f.fechaEnvio || null,
      remitente: f.remitente.trim(), remitente_telefono: f.remitente_telefono.trim() || null, remitente_id: f.remitente_id.trim() || null,
      remitente_municipio: f.remitente_municipio.trim() || null, remitente_direccion: f.remitente_direccion.trim() || null,
      destinatario: f.destinatario.trim(), destinatario_telefonos: f.destinatario_telefonos.trim() || null,
      direccion_eeuu: f.direccion_eeuu.trim(), ciudad: f.ciudad.trim() || null, estado: f.estado.trim() || null, zip: f.zip.trim() || null,
      contenido: f.contenido.trim(), bultos, peso_kg: pesoValido ? peso : null, valor_declarado_mxn: valor, perecedero: f.perecedero,
      pago: monto, moneda: 'MXN', estado_pago: f.estadoPago, metodo_pago: f.metodo,
      recibe: f.recibe.trim() || null, punto_recepcion: f.punto.trim() || null, notas: f.notas.trim() || null,
      tarifa_id: tarifa?.id ?? null,
      flete,
      flete_ajustado: ajustando,
      ...(ajustando ? { flete_ajustado_por: f.ajustadoPor.trim() } : {}),
      documentos_detalle: evalDocs.lineas, medicinas_detalle: evalMeds.lineas,
      // `folio` y `tarifa_por_kg` no se envían: los fija la base de datos. La base también calcula las piezas y montos de
      // documentos y medicinas (a partir de los renglones), `flete` (peso × tarifa) y `pago` (= total: flete + documentos + medicinas);
      // `flete` solo cuenta con tarifa «por definir» o sin tarifa.
    };
    setGuardando(true);
    setIntentado(true);   // desde aquí la guía pudo llegar al servidor aunque la respuesta se pierda
    const r = await q<Guia[]>(supabase.from('guias').insert(fila).select());
    if (r.error && esConflictoId(r.raw)) {
      // La guía ya se guardó en un intento anterior cuya respuesta no llegó: se muestra la existente.
      const ya = await q<{ id: string }[]>(supabase.from('guias').select('id').eq('id', idGuia).limit(1));
      setGuardando(false);
      if (ya.data?.length) { borrarBorrador(uid); nav(`/guia/${idGuia}/imprimir?nueva=1&ya=1`, { replace: true }); return; }
      return setError(ya.error ?? r.error);
    }
    setGuardando(false);
    if (r.error) {
      const incierto = r.clase === 'network' || r.clase === 'transient';
      return setError(incierto
        ? `${r.error} No se pudo confirmar si la guía se guardó. Puedes volver a pulsar «Guardar guía»: no se duplicará. (Antes de capturarla de nuevo, revisa «Mis guías».)`
        : r.error);
    }
    borrarBorrador(uid);
    // Se muestran los valores que devolvió la base (folio, pago, tarifa_por_kg), no los calculados aquí.
    const g = r.data?.[0];
    let diferencia: string | null = null;
    if (g) {
      const pagoDb = g.pago === null ? null : Number(g.pago);
      const tarifaDb = g.tarifa_por_kg === null || g.tarifa_por_kg === undefined ? null : Number(g.tarifa_por_kg);
      const difPago = pagoDb !== null && Math.abs(pagoDb - monto) > 0.005;
      const difTarifa = tarifa !== null && precio !== null && tarifaDb !== null && Math.abs(tarifaDb - precio) > 0.005;
      if (difPago || difTarifa) diferencia = `El sistema fijó el cobro en ${fmtMXN(pagoDb)}${tarifaDb !== null ? ` (${fmtMXN(tarifaDb)} por kg)` : ''}; en pantalla se había calculado ${fmtMXN(monto)}. Vale el monto del sistema, que es el que se imprime.`;
    }
    nav(`/guia/${idGuia}/imprimir?nueva=1`, { replace: true, state: { diferencia } });
  }

  if (tarifas.cargando) return <Cargando />;
  return (
    <Pagina titulo="Nueva guía">
      {tarifas.error && <ErrorCaja error={tarifas.error} onReintentar={tarifas.recargar} />}
      {error && <Aviso tipo="err">{error}</Aviso>}
      {inicial && sucio && <Aviso tipo="info">Se recuperó la guía que estabas capturando. {intentado ? 'Ya se intentó guardar; si vuelves a guardarla no se duplicará. ' : ''}<button className="btn chico" type="button" onClick={descartarBorrador}>Borrar y empezar otra</button></Aviso>}

      <div className="tarjeta col">
        <h2>Destino y tarifa</h2>
        <Campo etiqueta="Destino">
          <select value={f.tarifaId} onChange={(e) => elegirTarifa(e.target.value)}>
            <option value="">Sin tarifa (capturar el monto a mano)</option>
            {lista.map((t) => <option key={t.id} value={t.id}>{t.destino} · {t.precio_por_kg === null ? 'precio por definir' : `${fmtMXN(t.precio_por_kg)} por kg`}</option>)}
          </select>
        </Campo>
        {lista.length === 0 && !tarifas.error && <Aviso tipo="warn">No hay tarifas disponibles para tu usuario. Puedes capturar el monto a mano.</Aviso>}
        <Campo etiqueta="Fecha de envío"><input type="date" {...inp('fechaEnvio')} /></Campo>
        <p className="peq muted">Salidas aéreas: martes y jueves. Próxima: {fechaLarga(proximoEnvio())}.</p>
      </div>

      <div className="tarjeta col">
        <h2>Remitente</h2>
        <Campo etiqueta="Nombre completo"><AutoTexto {...inp('remitente', { autoComplete: 'off' })} /></Campo>
        <div className="grid2">
          <Campo etiqueta="Teléfono"><input type="tel" inputMode="tel" {...inp('remitente_telefono')} /></Campo>
          <Campo etiqueta="Identificación (opcional)"><AutoTexto {...inp('remitente_id')} /></Campo>
        </div>
        <div className="grid2">
          <Campo etiqueta="Municipio"><AutoTexto {...inp('remitente_municipio')} /></Campo>
          <Campo etiqueta="Dirección"><AutoTexto {...inp('remitente_direccion')} /></Campo>
        </div>
      </div>

      <div className="tarjeta col">
        <h2>Destinatario en EE. UU.</h2>
        <Campo etiqueta="Nombre completo"><AutoTexto {...inp('destinatario')} /></Campo>
        <Campo etiqueta="Teléfono(s)"><AutoTexto inputMode="tel" {...inp('destinatario_telefonos')} /></Campo>
        <Campo etiqueta="Dirección (calle y número)"><AutoTexto {...inp('direccion_eeuu')} /></Campo>
        <div className="grid2">
          <Campo etiqueta="Ciudad"><AutoTexto {...inp('ciudad')} /></Campo>
          <Campo etiqueta="Estado"><AutoTexto {...inp('estado')} /></Campo>
        </div>
        <Campo etiqueta="Código postal (ZIP)"><input type="text" inputMode="numeric" {...inp('zip')} /></Campo>
      </div>

      <div className="tarjeta col">
        <h2>Paquete</h2>
        <Campo etiqueta="Contenido"><AutoTexto minRows={3} {...inp('contenido')} placeholder="Ej. mole, tlayudas, ropa" /></Campo>
        {vistaContenido && <p className="peq muted" style={{ margin: 0 }} data-testid="vista-contenido">En la guía se imprimirá: <b>{vistaContenido}</b></p>}
        <div className="grid2">
          <Campo etiqueta="Bultos"><input type="text" inputMode="numeric" {...inp('bultos')} /></Campo>
          <Campo etiqueta="Peso (kg, opcional: se puede capturar después)"><input type="text" inputMode="decimal" {...inp('peso')} placeholder="0.0" /></Campo>
        </div>
        <label className={'check' + (f.perecedero ? ' on' : '')}><input type="checkbox" checked={f.perecedero} onChange={(e) => set('perecedero', e.target.checked)} /> Perecedero</label>
        <Campo etiqueta="Valor declarado (MXN, opcional)"><input type="text" inputMode="decimal" {...inp('valor')} /></Campo>
      </div>

      <div className="tarjeta col">
        <h2>Documentos y medicinas (opcional)</h2>
        <p className="peq muted" style={{ margin: 0 }}>Agrega un renglón por cada documento o medicina distinto. Si varios son iguales, usa un solo renglón con la cantidad.</p>
        <ListaRenglones rubro="Documentos" singular="documento" filas={f.docs} onCambiar={(x) => set('docs', x)} evaluacion={evalDocs} prueba="doc" sugerencias={sugerencias.documento} listaId="lista-nombres-documentos" etiquetaNombre="Nombre del documento" />
        <ListaRenglones rubro="Medicinas" singular="medicina" filas={f.meds} onCambiar={(x) => set('meds', x)} evaluacion={evalMeds} prueba="med" sugerencias={sugerencias.medicina} listaId="lista-nombres-medicinas" etiquetaNombre="Nombre de la medicina" />
        <p className="peq muted" style={{ margin: 0 }}>Los nombres se agregan solos al contenido de la guía y se guardan en la lista para la próxima vez.</p>
      </div>

      <div className="tarjeta col">
        <h2>Cobro</h2>
        {manual && (
          <>
            {tarifa && <Aviso tipo="warn">La tarifa de {tarifa.destino} está «por definir». Captura el monto a mano.</Aviso>}
            <Campo etiqueta="Monto del flete (MXN)"><input type="text" inputMode="decimal" {...inp('montoManual')} placeholder="0.00" /></Campo>
          </>
        )}
        {!manual && (
          <>
            <label className={'check' + (f.ajustar ? ' on' : '')}>
              <input type="checkbox" checked={f.ajustar} onChange={(e) => {
                const on = e.target.checked;
                setF((x) => ({ ...x, ajustar: on, montoAjustado: on && x.montoAjustado.trim() === '' && calculado !== null ? String(calculado) : x.montoAjustado }));
              }} /> Cambiar el monto del flete
            </label>
            {ajustando && (
              <>
                <p className="peq muted" style={{ margin: 0 }} data-testid="flete-calculado">
                  Calculado por el sistema: {pesoValido ? `${fmtNum3(peso)} kg × ${fmtMXN(precio)} = ${fmtMXN(calculado)}` : 'pendiente de peso'}
                </p>
                <Campo etiqueta="Monto del flete (MXN)"><input type="text" inputMode="decimal" {...inp('montoAjustado')} placeholder="0.00" /></Campo>
                <Campo etiqueta="Nombre de quien modifica el precio"><AutoTexto {...inp('ajustadoPor', { autoComplete: 'off' })} /></Campo>
              </>
            )}
          </>
        )}
        {fletePendiente && <Aviso tipo="info">El flete queda pendiente: se calcula cuando se capture el peso.</Aviso>}
        <div className="tarjeta panel col" style={{ gap: '.4rem' }}>
          <div className="fila entre"><span className="muted">Flete{!manual && !ajustando && pesoValido ? ` (${fmtNum3(peso)} kg × ${fmtMXN(precio)} por kg)` : ''}</span><b data-testid="flete">{flete !== null ? fmtMXN(flete) : 'pendiente'}</b></div>
          <div className="fila entre"><span className="muted">Documentos y medicinas</span><b>{fmtMXN(extras)}</b></div>
          <div className="fila entre" style={{ borderTop: '2px solid var(--line)', paddingTop: 6 }}><b>TOTAL a cobrar{flete === null ? ' (sin flete)' : ''}</b>
            <span className="kpi" style={{ border: 0, padding: 0, background: 'transparent' }}><span className="v" data-testid="monto">{fmtMXN(monto)}</span></span></div>
        </div>
        <div className="grid2">
          <Campo etiqueta="Método de pago"><select value={f.metodo} onChange={(e) => set('metodo', e.target.value)}>{METODOS_PAGO.map((m) => <option key={m}>{m}</option>)}</select></Campo>
          <Campo etiqueta="Estado del pago"><select value={f.estadoPago} onChange={(e) => set('estadoPago', e.target.value)}>{ESTADOS_PAGO.map((m) => <option key={m}>{m}</option>)}</select></Campo>
        </div>
      </div>

      <details className="tarjeta">
        <summary style={{ fontWeight: 800, cursor: 'pointer', minHeight: 40 }}>Otros datos (opcional)</summary>
        <div className="col" style={{ marginTop: 10 }}>
          <Campo etiqueta="Recibe"><AutoTexto {...inp('recibe')} /></Campo>
          <Campo etiqueta="Punto de recepción"><AutoTexto {...inp('punto')} /></Campo>
          <Campo etiqueta="Notas"><AutoTexto minRows={2} {...inp('notas')} /></Campo>
        </div>
      </details>

      <button className="btn primary bloque" style={{ minHeight: 64 }} onClick={() => void guardar()} disabled={guardando}>{guardando ? 'Guardando…' : 'Guardar guía'}</button>
    </Pagina>
  );
}

// ------------------------------------------------------------ Impresión
export function useConfigGuia() {
  return useQuery<ConfigGuia>(() => q(supabase.from('config_guia').select('id,encabezado,nota,ancho_mm,alto_mm').eq('id', 1).single()), []);
}

export function GuiaImprimir() {
  const { id } = useParams();
  const [sp] = useSearchParams();
  const g = useQuery<Guia>(() => q(supabase.from('guias').select('*').eq('id', id!).single()), [id]);
  const cfg = useConfigGuia();
  const { perfil } = useAuth();
  const dif = (useLocation().state as { diferencia?: string | null } | null)?.diferencia ?? null;
  const estiloPagina = useRef<HTMLStyleElement | null>(null);
  const hojaRef = useRef<HTMLDivElement>(null);
  const ancho = cfg.data?.ancho_mm ?? 101.6;
  const alto = cfg.data?.alto_mm ?? 152.4;
  const PAG_PEGATINAS = '@page { size: letter; margin: 10mm; }';
  // Alto real (mm) de la guía más larga. La hoja configurada es un mínimo: si el texto no cabe, la guía se alarga.
  const [largoMM, setLargoMM] = useState(0);
  const cargada = !g.cargando && !cfg.cargando && !!g.data;

  /** Mide lo que realmente ocupa cada .guia (px → mm). El rect ya incluye el `zoom` de la escala. */
  const medir = useCallback((): number => {
    const hoja = hojaRef.current;
    if (!hoja) return 0;
    let max = 0;
    hoja.querySelectorAll<HTMLElement>('.guia').forEach((el) => { max = Math.max(max, el.getBoundingClientRect().height * 25.4 / 96); });
    return max;
  }, []);
  /** Tamaño de página para la guía: el ancho configurado × el mayor entre el alto configurado y lo medido (+0.5 mm de holgura). */
  const paginaGuia = (largo: number) => `@page { size: ${ancho}mm ${Math.max(alto, Math.ceil((largo + 0.5) * 10) / 10)}mm; margin: 0; }`;

  useEffect(() => {
    const st = document.createElement('style');
    document.head.appendChild(st);
    estiloPagina.current = st;
    return () => { st.remove(); };
  }, []);

  // Mide tras renderizar y cada vez que cambie el tamaño de una guía (fuentes, ventana, configuración).
  useEffect(() => {
    const hoja = hojaRef.current;
    if (!cargada || !hoja) return;
    const actualizar = () => { if (hoja.dataset.modo !== 'pegatinas') setLargoMM(medir()); };
    actualizar();
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(actualizar) : null;
    hoja.querySelectorAll('.guia').forEach((el) => ro?.observe(el));
    window.addEventListener('resize', actualizar);
    void document.fonts?.ready.then(actualizar);
    return () => { ro?.disconnect(); window.removeEventListener('resize', actualizar); };
  }, [cargada, medir, ancho, alto, g.data, cfg.data]);

  // Tamaño de página en reposo (también para Ctrl+P); imprimir() lo recalcula al momento.
  useEffect(() => { if (estiloPagina.current) estiloPagina.current.textContent = paginaGuia(largoMM); }, [largoMM, ancho, alto]);  

  /** Imprime la guía (original y copia, cada una una página) o las pegatinas (hoja carta) cambiando el tamaño de página solo durante la impresión. */
  function imprimir(modo: 'guia' | 'pegatinas') {
    const st = estiloPagina.current;
    const hoja = hojaRef.current;
    if (hoja) hoja.dataset.modo = modo;
    const largo = modo === 'guia' ? medir() : largoMM;   // medición fresca, con las guías visibles
    if (st) st.textContent = modo === 'guia' ? paginaGuia(largo) : PAG_PEGATINAS;
    window.print();
    if (hoja) hoja.dataset.modo = 'guia';
    if (st) st.textContent = paginaGuia(largo);
  }

  if (g.cargando || cfg.cargando) return <Cargando />;
  if (g.error) return <ErrorCaja error={g.error} onReintentar={g.recargar} />;
  if (!g.data) return <Vacio>No se encontró la guía.</Vacio>;
  const volver = perfil?.rol === 'administrador' ? `/guia/${g.data.id}` : '/mis-guias';
  // La guía va en el primer bulto; hay una pegatina por cada bulto restante.
  const pegatinas = Math.max(0, (g.data.bultos ?? 1) - 1);
  const pueblo = g.data.ciudad ?? '';
  return (
    <div className="col">
      <div className="no-print col">
        {sp.get('nueva') && (
          <Aviso tipo="ok">
            {sp.get('ya') ? 'Esta guía ya estaba guardada' : 'Guía guardada'} con folio <b>{g.data.folio}</b> · {g.data.flete === null ? 'total (flete pendiente) ' : 'total '}<b>{fmtMXN(g.data.pago)}</b>
            {g.data.tarifa_por_kg != null ? <> · tarifa <b>{fmtMXN(g.data.tarifa_por_kg)}</b> por kg</> : null}.
            {sp.get('ya') ? ' Se muestran los datos que ya estaban guardados; si algo está mal, pide la corrección a un administrador.' : ''}
          </Aviso>
        )}
        {dif && <Aviso tipo="warn">{dif}</Aviso>}
        {cfg.error && <Aviso tipo="warn">No se pudo cargar el encabezado de la guía ({cfg.error}). Se imprimirá con el encabezado básico.</Aviso>}
        <div className="acciones">
          <button className="btn primary" onClick={() => imprimir('guia')}><Icon n="imprimir" /> Imprimir (original y copia)</button>
          {pegatinas > 0 && <button className="btn" onClick={() => imprimir('pegatinas')}><Icon n="etiqueta" /> Imprimir pegatinas ({pegatinas})</button>}
          <Link className="btn" to={volver}>Listo</Link>
          {perfil?.rol === 'sucursal' && <Link className="btn accent" to="/guia/nueva">Nueva guía</Link>}
        </div>
        {largoMM > alto + 0.5 && <Aviso tipo="warn">Esta guía mide {Math.round(largoMM)} mm de largo (la hoja es de {alto} mm) porque el texto es largo: imprímela en papel de rollo continuo.</Aviso>}
        <p className="peq muted">Se imprimen dos hojas de {ancho} × {alto} mm: original y copia del cliente. Si el texto es largo, la hoja se alarga para que no se corte nada.</p>
      </div>
      <div className="hoja-wrap" ref={hojaRef} data-modo="guia">
        <GuiaHoja guia={g.data} config={cfg.data} etiqueta="ORIGINAL" />
        <GuiaHoja guia={g.data} config={cfg.data} etiqueta="COPIA CLIENTE" />
        <div className="pegatinas">
          {Array.from({ length: pegatinas }, (_, i) => (
            <div className="pegatina" key={i}><span><b>{g.data!.destinatario}</b> - {pueblo}</span></div>
          ))}
        </div>
      </div>
    </div>
  );
}

// ------------------------------------------------------------ Listas
export function ListaGuias({ admin }: { admin: boolean }) {
  const [texto, setTexto] = useState('');
  const buscar = useDebounced(texto.trim());
  const [pagina, setPagina] = useState(1);
  const [filas, setFilas] = useState<Guia[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [cargando, setCargando] = useState(true);
  const [hayMas, setHayMas] = useState(false);
  const TAM = 30;
  const [nonce, setNonce] = useState(0);

  useEffect(() => { setPagina(1); }, [buscar]);
  useEffect(() => {
    let vivo = true;
    setCargando(true);
    let qy = supabase.from('guias').select('id,folio,sucursal,creada_en,anulada,remitente,destinatario,ciudad,peso_kg,pago,metodo_pago,estado_pago,bultos,flete_ajustado');
    if (buscar) {
      const s = buscar.replace(/[,()%*]/g, ' ');
      qy = qy.or(`folio.ilike.%${s}%,remitente.ilike.%${s}%,destinatario.ilike.%${s}%`);
    }
    q<Guia[]>(qy.order('creada_en', { ascending: false }).order('id').range(0, pagina * TAM - 1) as never).then((r) => {
      if (!vivo) return;
      setCargando(false);
      if (r.error) { setError(r.error); return; }
      setError(null);
      setFilas(r.data ?? []);
      setHayMas((r.data ?? []).length === pagina * TAM);
    });
    return () => { vivo = false; };
  }, [buscar, pagina, nonce]);

  return (
    <Pagina titulo={admin ? 'Guías' : 'Mis guías'} acciones={admin ? <ExportarGuias /> : undefined}>
      <input type="search" placeholder="Buscar por folio, remitente o destinatario…" value={texto} onChange={(e) => setTexto(e.target.value)} aria-label="Buscar guías" />
      {error && <ErrorCaja error={error} onReintentar={() => setNonce((n) => n + 1)} />}
      {cargando && filas.length === 0 ? <Cargando /> : filas.length === 0 && !error ? <Vacio>No hay guías{buscar ? ' que coincidan' : ' todavía'}.</Vacio> : (
        <div className="lista">
          {filas.map((g) => (
            <Link key={g.id} to={`/guia/${g.id}`} className="item" style={{ textDecoration: 'none', color: 'inherit' }}>
              <div className="fila entre"><span className="t">{g.folio}</span><b>{fmtMXN(g.pago)}</b></div>
              <div>{g.remitente} → {g.destinatario}</div>
              <div className="peq muted">{fechaHoraMX(g.creada_en)} · {g.sucursal} · {g.metodo_pago} · {g.estado_pago}</div>
              {g.anulada && <span className="pill err">Anulada</span>}
              {g.peso_kg == null && !g.anulada && <span className="pill warn">Sin peso</span>}
              {admin && g.flete_ajustado && !g.anulada && <span className="pill">Flete ajustado</span>}
            </Link>
          ))}
        </div>
      )}
      {hayMas && <button className="btn bloque" onClick={() => setPagina((p) => p + 1)} disabled={cargando}>{cargando ? 'Cargando…' : 'Cargar más'}</button>}
    </Pagina>
  );
}

function ExportarGuias() {
  const [ocupado, setOcupado] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function exportar() {
    setOcupado(true); setError(null);
    const r = await traerTodo<Guia>((a, b) => supabase.from('guias').select('*').order('creada_en', { ascending: false }).order('id').range(a, b));
    setOcupado(false);
    if (r.error) { setError(r.error); return; }
    const csv = aCSV(r.data!, [
      { titulo: 'Folio', valor: (g) => g.folio }, { titulo: 'Sucursal', valor: (g) => g.sucursal },
      { titulo: 'Creada (UTC)', valor: (g) => g.creada_en }, { titulo: 'Fecha recepción (MX)', valor: (g) => g.fecha_recepcion },
      { titulo: 'Fecha envío', valor: (g) => g.fecha_envio }, { titulo: 'Anulada', valor: (g) => (g.anulada ? 'Sí' : 'No') },
      { titulo: 'Remitente', valor: (g) => g.remitente }, { titulo: 'Tel. remitente', valor: (g) => g.remitente_telefono },
      { titulo: 'Municipio remitente', valor: (g) => g.remitente_municipio },
      { titulo: 'Destinatario', valor: (g) => g.destinatario }, { titulo: 'Tel. destinatario', valor: (g) => g.destinatario_telefonos },
      { titulo: 'Dirección EE. UU.', valor: (g) => g.direccion_eeuu }, { titulo: 'Ciudad', valor: (g) => g.ciudad },
      { titulo: 'Estado', valor: (g) => g.estado }, { titulo: 'ZIP', valor: (g) => g.zip },
      { titulo: 'Contenido', valor: (g) => g.contenido }, { titulo: 'Contenido completo', valor: (g) => contenidoCompleto(g) }, { titulo: 'Bultos', valor: (g) => g.bultos },
      { titulo: 'Peso kg', valor: (g) => g.peso_kg }, { titulo: 'Perecedero', valor: (g) => (g.perecedero ? 'Sí' : 'No') },
      { titulo: 'Valor declarado MXN', valor: (g) => (g.valor_declarado_mxn != null ? num2(g.valor_declarado_mxn) : '') },
      { titulo: 'Tarifa por kg MXN', valor: (g) => (g.tarifa_por_kg != null ? num2(g.tarifa_por_kg) : '') },
      { titulo: 'Flete MXN', valor: (g) => (g.flete != null ? num2(g.flete) : '') },
      { titulo: 'Flete calculado MXN', valor: (g) => (g.flete_calculado != null ? num2(g.flete_calculado) : '') },
      { titulo: 'Flete ajustado', valor: (g) => (g.flete_ajustado ? 'Sí' : 'No') },
      { titulo: 'Ajustado por', valor: (g) => g.flete_ajustado_por },
      { titulo: 'Documentos', valor: (g) => g.documentos_cantidad ?? 0 },
      { titulo: 'Detalle documentos', valor: (g) => csvLineas(lineasDeGuia(g.documentos_detalle, g.documentos_cantidad, g.documentos_precio)) },
      { titulo: 'Documentos MXN', valor: (g) => num2(montoGuia(g.documentos_monto, g.documentos_detalle, g.documentos_cantidad, g.documentos_precio)) },
      { titulo: 'Medicinas', valor: (g) => g.medicinas_cantidad ?? 0 },
      { titulo: 'Detalle medicinas', valor: (g) => csvLineas(lineasDeGuia(g.medicinas_detalle, g.medicinas_cantidad, g.medicinas_precio)) },
      { titulo: 'Medicinas MXN', valor: (g) => num2(montoGuia(g.medicinas_monto, g.medicinas_detalle, g.medicinas_cantidad, g.medicinas_precio)) },
      { titulo: 'Monto MXN', valor: (g) => num2(g.pago) }, { titulo: 'Método de pago', valor: (g) => g.metodo_pago },
      { titulo: 'Estado de pago', valor: (g) => g.estado_pago }, { titulo: 'Notas', valor: (g) => g.notas },
    ]);
    descargarCSV(`guias-envca-${fechaMX()}.csv`, csv);
  }
  return <>
    <button className="btn chico" onClick={() => void exportar()} disabled={ocupado}><Icon n="descarga" /> {ocupado ? 'Exportando…' : 'Exportar CSV'}</button>
    {error && <Aviso tipo="err">{error}</Aviso>}
  </>;
}

// ------------------------------------------------------------ Detalle
/** Renglones para el detalle: con nombre, uno por línea («Acta de nacimiento: 2 × $50.00 = $100.00»); sin nombres, el texto resumido de siempre. */
function renglonesDetalle(lineas: LineaExtra[]): ReactNode {
  if (lineas.length === 0) return '';
  if (!lineas.some((l) => l.nombre)) return textoLineas(lineas);
  return lineasConNombre(lineas).map((t, i) => <div key={i}>{t}</div>);
}

export function GuiaDetalle() {
  const { id } = useParams();
  const { perfil } = useAuth();
  const nav = useNavigate();
  const g = useQuery<Guia>(() => q(supabase.from('guias').select('*').eq('id', id!).single()), [id]);
  const [anular, setAnular] = useState(false);
  const [ocupado, setOcupado] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [aviso, setAviso] = useState<string | null>(null);
  const [capturando, setCapturando] = useState(false);
  const [pesoTxt, setPesoTxt] = useState('');
  const [errorPeso, setErrorPeso] = useState<string | null>(null);
  const admin = perfil?.rol === 'administrador';

  async function guardarPeso() {
    setErrorPeso(null);
    const p = parseNumero(pesoTxt);
    if (p === null || p <= 0) { setErrorPeso('Escribe el peso en kilogramos (mayor a 0).'); return; }
    setOcupado(true);
    // La base recalcula flete y total al guardar el peso; la RLS decide quién puede.
    const ajustado = g.data?.flete_ajustado === true;
    const r = await q<{ id: string; pago: number | null }[]>(supabase.from('guias').update({ peso_kg: p }).eq('id', id!).select('id,pago,peso_kg,flete'));
    setOcupado(false);
    if (r.error) { setErrorPeso(r.error); return; }
    if (!r.data?.length) { setErrorPeso('No se guardó el peso: no tienes permiso o la guía ya no existe.'); return; }
    setCapturando(false); setPesoTxt(''); setAviso(`Peso guardado (${fmtNum3(p)} kg). ${ajustado && admin ? `El flete ajustado se mantiene; total de la guía: ${fmtMXN(r.data[0].pago)}.` : `${ajustado ? 'Total' : 'Nuevo total'} de la guía: ${fmtMXN(r.data[0].pago)}.`} Reimprime la guía para que lleve el peso y el total correctos.`);
    g.recargar();
  }

  async function hacerAnular() {
    setOcupado(true); setError(null);
    const r = await q(supabase.from('guias').update({ anulada: true }).eq('id', id!).select('id'));
    setOcupado(false);
    if (r.error) { setError(r.error); setAnular(false); return; }
    if (!(r.data as unknown[] | null)?.length) { setError('No se pudo anular: no tienes permiso o la guía ya no existe.'); setAnular(false); return; }
    setAnular(false); g.recargar();
  }

  if (g.cargando) return <Cargando />;
  if (g.error) return <ErrorCaja error={g.error} onReintentar={g.recargar} />;
  const x = g.data;
  if (!x) return <Vacio>No se encontró la guía (o no tienes permiso para verla).</Vacio>;
  const fila = (k: string, v: ReactNode) => v === null || v === undefined || v === '' ? null : <div className="fila entre" style={{ borderBottom: '1px solid #dde2ea', padding: '6px 0' }}><span className="muted">{k}</span><b style={{ textAlign: 'right' }}>{v}</b></div>;
  return (
    <Pagina titulo={`Guía ${x.folio}`}>
      {error && <Aviso tipo="err">{error}</Aviso>}
      {aviso && <Aviso tipo="ok">{aviso}</Aviso>}
      {x.anulada && <Aviso tipo="err">Esta guía está ANULADA.</Aviso>}
      {x.peso_kg == null && !x.anulada && <Aviso tipo="warn">Falta el peso de esta guía{x.flete == null ? ': el flete está pendiente y el total solo incluye documentos y medicinas' : ''}.</Aviso>}
      <div className="acciones">
        <Link className="btn primary" to={`/guia/${x.id}/imprimir`}><Icon n="imprimir" /> Reimprimir</Link>
        {x.peso_kg == null && !x.anulada && <button className="btn accent" onClick={() => { setErrorPeso(null); setPesoTxt(''); setCapturando(true); }}>Capturar peso</button>}
        {admin && !x.anulada && <button className="btn danger" onClick={() => setAnular(true)}>Anular guía</button>}
        <button className="btn" onClick={() => nav(-1)}>Volver</button>
      </div>
      <div className="tarjeta">
        <h2>Cobro</h2>
        {fila('Flete', x.flete === null ? 'Pendiente: falta pesar' : x.flete !== undefined ? fmtMXN(x.flete) : '')}
        {admin && x.flete_ajustado && <div className="peq muted" data-testid="flete-ajustado" style={{ padding: '4px 0' }}>Flete: {fmtMXN(x.flete)} (ajustado por {x.flete_ajustado_por}; el sistema calculaba {x.flete_calculado != null ? fmtMXN(x.flete_calculado) : 'pendiente de peso'})</div>}
        {fila('Documentos', renglonesDetalle(lineasDeGuia(x.documentos_detalle, x.documentos_cantidad, x.documentos_precio)))}
        {fila('Medicinas', renglonesDetalle(lineasDeGuia(x.medicinas_detalle, x.medicinas_cantidad, x.medicinas_precio)))}
        {fila('Total', fmtMXN(x.pago))}{fila('Tarifa por kg', x.tarifa_por_kg != null ? fmtMXN(x.tarifa_por_kg) : '')}
        {fila('Método', x.metodo_pago)}{fila('Estado del pago', x.estado_pago)}
      </div>
      <div className="tarjeta">
        <h2>Paquete</h2>
        {fila('Contenido', contenidoCompleto(x))}{fila('Bultos', x.bultos)}{fila('Peso', x.peso_kg != null ? `${fmtNum3(x.peso_kg)} kg` : 'Pendiente')}
        {fila('Perecedero', x.perecedero ? 'Sí' : 'No')}{fila('Valor declarado', x.valor_declarado_mxn ? fmtMXN(x.valor_declarado_mxn) : '')}
        {fila('Recepción', fechaHoraLocal(x.fecha_recepcion))}{fila('Envío', x.fecha_envio ? fechaLarga(x.fecha_envio) : '')}{fila('Sucursal', x.sucursal)}
        {fila('Notas', x.notas)}
      </div>
      <div className="tarjeta">
        <h2>Remitente</h2>
        {fila('Nombre', x.remitente)}{fila('Teléfono', x.remitente_telefono)}{fila('Identificación', x.remitente_id)}{fila('Municipio', x.remitente_municipio)}{fila('Dirección', x.remitente_direccion)}
      </div>
      <div className="tarjeta">
        <h2>Destinatario</h2>
        {fila('Nombre', x.destinatario)}{fila('Teléfono(s)', x.destinatario_telefonos)}{fila('Dirección', x.direccion_eeuu)}{fila('Ciudad', x.ciudad)}{fila('Estado', x.estado)}{fila('ZIP', x.zip)}
        {fila('Recibe', x.recibe)}{fila('Punto de recepción', x.punto_recepcion)}
      </div>
      {capturando && (
        <Confirmar titulo="Capturar peso" textoOk="Guardar peso" ocupado={ocupado} onOk={() => void guardarPeso()} onCancelar={() => setCapturando(false)}
          texto={<div className="col">
            {errorPeso && <Aviso tipo="err">{errorPeso}</Aviso>}
            <p>Guía <b>{x.folio}</b>. Al guardar el peso se calcula el flete y el total.</p>
            <Campo etiqueta="Peso (kg)"><input type="text" inputMode="decimal" autoFocus value={pesoTxt} onChange={(e) => setPesoTxt(e.target.value)} placeholder="0.0" /></Campo>
          </div>} />
      )}
      {anular && <Confirmar titulo="Anular guía" peligro textoOk="Sí, anular" ocupado={ocupado} texto={<p>La guía <b>{x.folio}</b> dejará de contar en los cierres y los tableros. Esta acción no se puede deshacer desde la app.</p>} onOk={() => void hacerAnular()} onCancelar={() => setAnular(false)} />}
    </Pagina>
  );
}

// ------------------------------------------------------------ Cierre
export interface FilaCierre {
  fecha: string; sucursal: string; metodo_pago: string | null; estado_pago: string | null; guias: number; bultos: number; peso_kg: number; monto: number;
  // Nuevas en la vista (migración 14). Pueden llegar como texto: usar Number().
  documentos?: number | string; documentos_monto?: number | string; medicinas?: number | string; medicinas_monto?: number | string;
  flete?: number | string; flete_pendiente?: number | string;
}

export function TablaCierre({ filas }: { filas: FilaCierre[] }) {
  const tot = useMemo(() => filas.reduce((a, r) => ({
    guias: a.guias + Number(r.guias), bultos: a.bultos + Number(r.bultos), peso: a.peso + Number(r.peso_kg), monto: a.monto + Number(r.monto),
    docs: a.docs + Number(r.documentos ?? 0), docsMonto: a.docsMonto + Number(r.documentos_monto ?? 0),
    meds: a.meds + Number(r.medicinas ?? 0), medsMonto: a.medsMonto + Number(r.medicinas_monto ?? 0),
    sinPeso: a.sinPeso + Number(r.flete_pendiente ?? 0),
  }), { guias: 0, bultos: 0, peso: 0, monto: 0, docs: 0, docsMonto: 0, meds: 0, medsMonto: 0, sinPeso: 0 }), [filas]);
  const pagado = filas.filter((r) => r.estado_pago === 'Pagado').reduce((a, r) => a + Number(r.monto), 0);
  const porMetodo = useMemo(() => {
    const m = new Map<string, { guias: number; monto: number }>();
    for (const r of filas) { const k = r.metodo_pago ?? 'Sin método'; const c = m.get(k) ?? { guias: 0, monto: 0 }; c.guias += Number(r.guias); c.monto += Number(r.monto); m.set(k, c); }
    return [...m.entries()];
  }, [filas]);
  if (!filas.length) return <Vacio>Sin guías en este cierre.</Vacio>;
  return (
    <div className="col">
      <div className="kpis">
        <div className="kpi"><div className="v">{tot.guias}</div><div className="l">Guías</div></div>
        <div className="kpi"><div className="v">{fmtNum3(tot.peso)}</div><div className="l">Kilogramos</div></div>
        <div className="kpi"><div className="v">{fmtMXN(tot.monto)}</div><div className="l">Monto total</div></div>
        <div className="kpi"><div className="v">{fmtMXN(pagado)}</div><div className="l">Pagado (por cobrar: {fmtMXN(tot.monto - pagado)})</div></div>
        <div className="kpi"><div className="v" data-testid="kpi-docs">{tot.docs}</div><div className="l">Documentos · {fmtMXN(tot.docsMonto)}</div></div>
        <div className="kpi"><div className="v" data-testid="kpi-meds">{tot.meds}</div><div className="l">Medicinas · {fmtMXN(tot.medsMonto)}</div></div>
      </div>
      {tot.sinPeso > 0 && <Aviso tipo="warn">{tot.sinPeso} {tot.sinPeso === 1 ? 'guía sin peso: su flete no está incluido' : 'guías sin peso: su flete no está incluido'} en el monto.</Aviso>}
      <div className="tabla-w"><table>
        <thead><tr><th>Método</th><th className="num">Guías</th><th className="num">Monto</th></tr></thead>
        <tbody>{porMetodo.map(([k, v]) => <tr key={k}><td>{k}</td><td className="num">{v.guias}</td><td className="num">{fmtMXN(v.monto)}</td></tr>)}</tbody>
        <tfoot><tr><td>Total</td><td className="num">{tot.guias}</td><td className="num">{fmtMXN(tot.monto)}</td></tr></tfoot>
      </table></div>
      <div className="tabla-w"><table>
        <thead><tr><th>Método</th><th>Estado de pago</th><th className="num">Guías</th><th className="num">Bultos</th><th className="num">Kg</th><th className="num">Monto</th></tr></thead>
        <tbody>{filas.map((r, i) => <tr key={i}><td>{r.metodo_pago ?? '—'}</td><td>{r.estado_pago ?? '—'}</td><td className="num">{r.guias}</td><td className="num">{r.bultos}</td><td className="num">{fmtNum3(Number(r.peso_kg))}</td><td className="num">{fmtMXN(Number(r.monto))}</td></tr>)}</tbody>
      </table></div>
    </div>
  );
}

export function CierreTurno() {
  const { perfil } = useAuth();
  const hoy = fechaMX();
  const r = useQuery<FilaCierre[]>(() => q(supabase.from('v_cierre_diario').select('*').eq('fecha', hoy).eq('sucursal', perfil?.sucursal ?? '')), [hoy, perfil?.sucursal]);
  return (
    <Pagina titulo="Cierre de mi turno">
      <div className="tarjeta panel"><b>{fechaLarga(hoy)}</b> · {perfil?.sucursal} · solo tus guías (no anuladas)</div>
      {r.cargando ? <Cargando /> : r.error ? <ErrorCaja error={r.error} onReintentar={r.recargar} /> : <TablaCierre filas={r.data ?? []} />}
      <button className="btn bloque" onClick={() => r.recargar()}><Icon n="sync" /> Actualizar</button>
    </Pagina>
  );
}
