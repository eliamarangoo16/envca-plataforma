import { describe, expect, it } from 'vitest';
import { calcularMonto, contenidoCompleto, csvLineas, lineasConNombre, fmtMXN, lineasDeGuia, montoLineas, parseNumero, piezasLineas, redondear2, subtotal, textoLineas, totalGuia } from '../src/lib/money';
import { aCSV } from '../src/lib/csv';
import { clasificarError, mensajeError } from '../src/lib/errors';
import { diaSemana, fechaMX, proximoEnvio, sumarDias, timestampMX } from '../src/lib/time';
import { nuevoId } from '../src/lib/ids';

describe('dinero', () => {
  it('redondea a 2 decimales sin ruido de flotante', () => {
    expect(redondear2(1.005)).toBe(1.01);
    expect(redondear2(2.675)).toBe(2.68);
    expect(calcularMonto(2.35, 240)).toBe(564);
    expect(calcularMonto(0.333, 240)).toBe(79.92);
    expect(calcularMonto(1.234, 240.5)).toBe(296.78);
  });
  it('subtotal y total de la guía (flete + documentos + medicinas)', () => {
    expect(subtotal(3, 50)).toBe(150);
    expect(subtotal(0, null)).toBe(0);
    expect(subtotal(3, 10.005)).toBe(30.03);   // la base guarda 10.01 por pieza
    expect(totalGuia(564, 150, 51)).toBe(765);
    expect(totalGuia(null, 150, 0)).toBe(150);   // flete pendiente: solo extras
    expect(totalGuia(null, 0, 0)).toBe(0);
    expect(totalGuia(100.1, 0, 0.2)).toBe(100.3);
  });
  it('renglones con precios distintos', () => {
    const docs = [{ cantidad: 3, precio: 50 }, { cantidad: 1, precio: 120 }];
    expect(montoLineas(docs)).toBe(270);
    expect(piezasLineas(docs)).toBe(4);
    expect(montoLineas([])).toBe(0);
    expect(montoLineas(null)).toBe(0);
    expect(montoLineas([{ cantidad: 2, precio: 10.005 }])).toBe(20.02);   // 2 × 10.01
    expect(totalGuia(564, montoLineas(docs), montoLineas([{ cantidad: 2, precio: 25.5 }]))).toBe(885);
    expect(textoLineas([{ cantidad: 3, precio: 50 }])).toMatch(/^3 × \$50\.00 = \$150\.00$/);
    expect(textoLineas(docs)).toMatch(/^3 × \$50\.00 \+ 1 × \$120\.00 = \$270\.00$/);
    expect(textoLineas([])).toBe('');
    expect(csvLineas(docs)).toBe('3×50.00 + 1×120.00');
  });
  it('guías anteriores sin detalle caen a cantidad × precio', () => {
    expect(lineasDeGuia([], 3, 50)).toEqual([{ cantidad: 3, precio: 50 }]);
    expect(lineasDeGuia(undefined, 0, null)).toEqual([]);
    expect(lineasDeGuia([{ cantidad: 1, precio: 120 }], 9, 1)).toEqual([{ cantidad: 1, precio: 120 }]);
  });
  it('formatea MXN con 2 decimales', () => { expect(fmtMXN(1234.5)).toMatch(/1,234\.50/); });
  it('parsea coma o punto decimal', () => {
    expect(parseNumero('12,5')).toBe(12.5);
    expect(parseNumero(' 3.25 ')).toBe(3.25);
    expect(parseNumero('abc')).toBeNull();
    expect(parseNumero('')).toBeNull();
  });
});

describe('fechas de México', () => {
  it('una captura a las 23:30 en CDMX (05:30Z del día siguiente) cuenta como el día local', () => {
    expect(fechaMX(new Date('2026-11-17T05:30:00Z'))).toBe('2026-11-16');
    expect(fechaMX(new Date('2026-11-17T06:30:00Z'))).toBe('2026-11-17');
    expect(timestampMX(new Date('2026-11-17T05:30:00Z'))).toBe('2026-11-16T23:30:00');
  });
  it('días de la semana y próxima salida (martes/jueves)', () => {
    expect(diaSemana('2026-11-16')).toBe(1);        // lunes
    expect(proximoEnvio('2026-11-16')).toBe('2026-11-17');
    expect(proximoEnvio('2026-11-17')).toBe('2026-11-17');
    expect(proximoEnvio('2026-11-18')).toBe('2026-11-19');
    expect(proximoEnvio('2026-11-20')).toBe('2026-11-24');
    expect(sumarDias('2026-12-31', 1)).toBe('2027-01-01');
  });
});

describe('csv', () => {
  it('lleva BOM, escapa comillas y comas, y neutraliza fórmulas', () => {
    const s = aCSV([{ a: 'hola, "mundo"', b: '=SUMA(1)', c: -3 }], [{ titulo: 'A', valor: (x) => x.a }, { titulo: 'B', valor: (x) => x.b }, { titulo: 'C', valor: (x) => x.c }]);
    expect(s.charCodeAt(0)).toBe(0xfeff);
    expect(s).toBe('﻿A,B,C\r\n"hola, ""mundo""",\'=SUMA(1),-3\r\n');
  });
});

describe('clasificación de errores', () => {
  it('distingue red, sesión, transitorio y datos', () => {
    expect(clasificarError({ message: 'TypeError: Failed to fetch', code: '' }, 0)).toBe('network');
    expect(clasificarError({ message: 'x' })).toBe('network');
    expect(clasificarError({ name: 'AuthRetryableFetchError', message: 'x' }, 0)).toBe('network');
    expect(clasificarError({ message: 'JWT expired', code: 'PGRST301' }, 401)).toBe('auth');
    expect(clasificarError({ message: 'x' }, 503)).toBe('transient');
    expect(clasificarError({ message: 'x' }, 429)).toBe('transient');
    expect(clasificarError({ message: 'x', code: '23505' }, 409)).toBe('permanent');
    expect(clasificarError({ message: 'x', code: '42501' }, 403)).toBe('permanent');
    expect(clasificarError({ message: 'x', code: '23514' })).toBe('permanent');
  });
  it('mensajes en español', () => {
    expect(mensajeError({ message: 'new row violates row-level security policy for table "x"', code: '42501' }, 403)).toMatch(/permiso/);
    expect(mensajeError({ message: 'Failed to fetch' }, 0)).toMatch(/Sin conexión/);
  });
});

describe('ids', () => { it('genera uuid v4 únicos', () => { const a = nuevoId(), b = nuevoId(); expect(a).not.toBe(b); expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/); }); });

describe('nombres de documentos y medicinas', () => {
  const docs = [{ nombre: 'Acta de nacimiento', cantidad: 2, precio: 50 }, { nombre: 'INE', cantidad: 1, precio: 120 }];
  it('contenidoCompleto suma los nombres al contenido escrito', () => {
    expect(contenidoCompleto({ contenido: 'mole', documentos_detalle: docs, medicinas_detalle: [{ nombre: 'Paracetamol', cantidad: 3, precio: 10 }] }))
      .toBe('mole · Documentos: Acta de nacimiento ×2, INE · Medicinas: Paracetamol ×3');
  });
  it('omite partes vacías y no deja separadores sueltos', () => {
    expect(contenidoCompleto({ contenido: 'mole' })).toBe('mole');
    expect(contenidoCompleto({ contenido: '  ', documentos_detalle: docs })).toBe('Documentos: Acta de nacimiento ×2, INE');
    expect(contenidoCompleto({ contenido: null, medicinas_detalle: [{ nombre: 'Aspirina', cantidad: 1, precio: 5 }] })).toBe('Medicinas: Aspirina');
    expect(contenidoCompleto({ contenido: null })).toBe('');
  });
  it('renglones sin nombre y guías anteriores', () => {
    // En la guía solo se agregan renglones con nombre: las guías anteriores se imprimen igual que antes.
    expect(contenidoCompleto({ contenido: 'ropa', documentos_detalle: [{ cantidad: 3, precio: 50 }], medicinas_detalle: [{ nombre: '  ', cantidad: 1, precio: 5 }] })).toBe('ropa');
    expect(contenidoCompleto({ contenido: 'ropa', documentos_detalle: [], documentos_cantidad: 2, documentos_precio: 50 })).toBe('ropa');
    // Vista previa de la captura: los que faltan se ven como «sin nombre».
    expect(contenidoCompleto({ contenido: 'ropa', documentos_detalle: [{ cantidad: 3, precio: 50 }], medicinas_detalle: [{ nombre: '  ', cantidad: 1, precio: 5 }] }, true))
      .toBe('ropa · Documentos: documento sin nombre ×3 · Medicinas: medicina sin nombre');
  });
  it('detalle y CSV incluyen el nombre cuando existe', () => {
    expect(lineasConNombre(docs)).toEqual(['Acta de nacimiento: 2 × $50.00 = $100.00', 'INE: 1 × $120.00 = $120.00']);
    expect(lineasConNombre([{ cantidad: 2, precio: 50 }])).toEqual(['2 × $50.00 = $100.00']);
    expect(csvLineas(docs)).toBe('Acta de nacimiento: 2×50.00 + INE: 1×120.00');
    expect(lineasDeGuia(docs, 3, 50)[0].nombre).toBe('Acta de nacimiento');
    // el nombre no cambia los montos
    expect(montoLineas(docs)).toBe(220);
  });
});
