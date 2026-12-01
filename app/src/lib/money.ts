import type { Guia, LineaExtra } from './types';

/** Redondea a 2 decimales eliminando el ruido de punto flotante (1.005 -> 1.01). */
export function redondear2(n: number): number {
  if (!isFinite(n)) return 0;
  const signo = n < 0 ? -1 : 1;
  // Se limpia el ruido de flotante también después de multiplicar por 100 (1.005 * 100 = 100.49999999999999).
  const centavos = Number((Math.abs(n) * 100).toPrecision(12));
  return (signo * Math.round(centavos)) / 100;
}

/** Monto de la guía = peso_kg × precio_por_kg, a 2 decimales. */
export function calcularMonto(pesoKg: number, precioPorKg: number): number {
  return redondear2(pesoKg * precioPorKg);
}

/** Subtotal de una línea de extras (cantidad × precio por pieza), a 2 decimales. Sin precio vale 0. */
export function subtotal(cantidad: number | null | undefined, precio: number | null | undefined): number {
  // El precio se guarda en la base con 2 decimales (numeric(10,2)): se redondea antes de multiplicar, igual que en SQL.
  return redondear2(Number(cantidad ?? 0) * redondear2(Number(precio ?? 0)));
}

/** Monto de una lista de renglones (suma de cantidad × precio por pieza, cada subtotal a 2 decimales). */
export function montoLineas(lineas: readonly LineaExtra[] | null | undefined): number {
  return redondear2((lineas ?? []).reduce((a, l) => a + subtotal(l.cantidad, l.precio), 0));
}

/** Total de piezas de una lista de renglones. */
export function piezasLineas(lineas: readonly LineaExtra[] | null | undefined): number {
  return (lineas ?? []).reduce((a, l) => a + Number(l.cantidad ?? 0), 0);
}

/** Total de la guía = flete (pendiente = 0) + monto de documentos + monto de medicinas, a 2 decimales. Debe coincidir con private.total_guia. */
export function totalGuia(
  flete: number | null | undefined,
  montoDocumentos: number | null | undefined,
  montoMedicinas: number | null | undefined,
): number {
  return redondear2(Number(flete ?? 0) + Number(montoDocumentos ?? 0) + Number(montoMedicinas ?? 0));
}

/** Renglones de una guía: el detalle; si viene vacío (guías anteriores) y hay piezas, un solo renglón cantidad × precio. */
export function lineasDeGuia(
  detalle: readonly LineaExtra[] | null | undefined,
  cantidad: number | null | undefined,
  precio: number | null | undefined,
): LineaExtra[] {
  if (Array.isArray(detalle) && detalle.length > 0) return detalle.map((l) => {
    const nombre = typeof l.nombre === 'string' ? l.nombre.trim() : '';
    return nombre ? { nombre, cantidad: Number(l.cantidad), precio: Number(l.precio) } : { cantidad: Number(l.cantidad), precio: Number(l.precio) };
  });
  const c = Number(cantidad ?? 0);
  return c > 0 ? [{ cantidad: c, precio: Number(precio ?? 0) }] : [];
}

/** Monto de documentos o medicinas de una guía: la columna `*_monto` si viene; si no (guía de una versión anterior), se calcula. */
export function montoGuia(
  monto: number | string | null | undefined,
  detalle: readonly LineaExtra[] | null | undefined,
  cantidad: number | null | undefined,
  precio: number | null | undefined,
): number {
  return monto != null ? Number(monto) : montoLineas(lineasDeGuia(detalle, cantidad, precio));
}

/** «3 × $50.00 = $150.00» o «3 × $50.00 + 1 × $120.00 = $270.00». Vacío si no hay renglones. */
export function textoLineas(lineas: readonly LineaExtra[]): string {
  if (lineas.length === 0) return '';
  return `${lineas.map((l) => `${l.cantidad} × ${fmtMXN(l.precio)}`).join(' + ')} = ${fmtMXN(montoLineas(lineas))}`;
}

/** «3×50.00 + 1×120.00» para CSV (sin símbolo de moneda). Con nombre: «Acta de nacimiento: 3×50.00». */
export function csvLineas(lineas: readonly LineaExtra[]): string {
  return lineas.map((l) => `${l.nombre?.trim() ? `${l.nombre.trim()}: ` : ''}${l.cantidad}×${num2(l.precio)}`).join(' + ');
}

/** Un renglón por línea, con nombre: «Acta de nacimiento: 2 × $50.00 = $100.00». Sin nombre: «2 × $50.00 = $100.00». */
export function lineasConNombre(lineas: readonly LineaExtra[]): string[] {
  return lineas.map((l) => `${l.nombre?.trim() ? `${l.nombre.trim()}: ` : ''}${l.cantidad} × ${fmtMXN(l.precio)} = ${fmtMXN(subtotal(l.cantidad, l.precio))}`);
}

/** «Acta de nacimiento ×2, INE»: ×N solo si la cantidad es mayor a 1; sin nombre usa «<singular> sin nombre». */
export function nombresLineas(lineas: readonly LineaExtra[], sinNombre: string): string {
  return lineas.map((l) => {
    const n = l.nombre?.trim() || sinNombre;
    return Number(l.cantidad) > 1 ? `${n} ×${l.cantidad}` : n;
  }).join(', ');
}

type GuiaContenido = Pick<Guia, 'contenido' | 'documentos_detalle' | 'documentos_cantidad' | 'documentos_precio' | 'medicinas_detalle' | 'medicinas_cantidad' | 'medicinas_precio'>;

/**
 * Contenido que se imprime: lo escrito + « · Documentos: Acta de nacimiento ×2, INE» + « · Medicinas: Paracetamol ×3».
 * Solo agrega renglones con nombre (las guías anteriores, sin nombres, se imprimen igual que antes).
 * Con `conSinNombre` (vista previa de la captura) los renglones sin nombre aparecen como «documento sin nombre».
 */
export function contenidoCompleto(guia: Partial<GuiaContenido>, conSinNombre = false): string {
  const filtrar = (ls: LineaExtra[]) => (conSinNombre ? ls : ls.filter((l) => (l.nombre ?? '').trim() !== ''));
  const docs = filtrar(lineasDeGuia(guia.documentos_detalle, guia.documentos_cantidad, guia.documentos_precio));
  const meds = filtrar(lineasDeGuia(guia.medicinas_detalle, guia.medicinas_cantidad, guia.medicinas_precio));
  return [
    (guia.contenido ?? '').trim(),
    docs.length ? `Documentos: ${nombresLineas(docs, 'documento sin nombre')}` : '',
    meds.length ? `Medicinas: ${nombresLineas(meds, 'medicina sin nombre')}` : '',
  ].filter(Boolean).join(' · ');
}

const fmt = new Intl.NumberFormat('es-MX', { style: 'currency', currency: 'MXN', minimumFractionDigits: 2, maximumFractionDigits: 2 });
export function fmtMXN(n: number | null | undefined): string {
  return fmt.format(redondear2(Number(n ?? 0)));
}

const fmtNum = new Intl.NumberFormat('es-MX', { minimumFractionDigits: 0, maximumFractionDigits: 3 });
export function fmtNum3(n: number | null | undefined): string {
  return fmtNum.format(Number(n ?? 0));
}

/** Acepta "12,5" o "12.5". Devuelve null si no es un número válido. */
export function parseNumero(s: string): number | null {
  const t = String(s ?? '').trim().replace(/\s/g, '').replace(',', '.');
  if (t === '' || !/^-?\d*\.?\d+$|^-?\d+\.$/.test(t)) return null;
  const n = Number(t);
  return isFinite(n) ? n : null;
}

/** Número con 2 decimales para CSV (sin símbolo de moneda). */
export function num2(n: number | null | undefined): string {
  return redondear2(Number(n ?? 0)).toFixed(2);
}
