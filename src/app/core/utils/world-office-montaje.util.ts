/**
 * MONTAJE MANUAL EN WORLD OFFICE.
 *
 * Después de preparar las plantillas de facturas (FV) y recibos (RC), los documentos que no
 * pudieron entrar en ninguna de las dos (antes «excepciones») se convierten aquí en una lista de
 * movimientos —uno por fila del reporte de caja— clasificados por tipo, con el motivo explicado,
 * para montarlos a mano en World Office. Todo sale del reporte original: no se calcula ni se
 * inventa ningún valor.
 *
 * Es un archivo propio («Montaje_Manual_World_Office.xlsx»): no toca las plantillas oficiales.
 */
import ExcelJS from 'exceljs';
import { CajaRecord } from '../models/records.model';
import { FP } from '../models/clasificacion.model';
import { ExcluidoWO, MovimientoManual, PreparacionWO } from '../models/world-office.model';
import { normalizarFormaPago } from './clasificacion.util';
import { up } from './normalizacion.util';

/**
 * Reglas de clasificación, en orden: la primera que coincide le da el tipo al movimiento.
 * Para agregar un tipo nuevo basta con agregar una regla. Lo que no coincide con ninguna queda
 * con su forma de pago original como tipo, así nunca se pierde.
 */
export const REGLAS_TIPO_MANUAL: { tipo: string; cumple: (forma: string, motivo: string) => boolean }[] = [
  // Primero los motivos que no dependen de la forma de pago (el problema es otro dato del documento)…
  { tipo: 'ABONO A VARIAS FACTURAS', cumple: (_f, m) => /^Abona \d+ facturas/.test(m) },
  { tipo: 'ABONO SIN FACTURA', cumple: (_f, m) => /ABONO DOCUMENTO <prefijo>/.test(m) },
  { tipo: 'SERVICIO NO RECONOCIDO', cumple: (_f, m) => /Servicio no reconocido/.test(m) },
  { tipo: 'VARIOS SERVICIOS EN ITEMS', cumple: (_f, m) => /servicios y el valor no cuadra/.test(m) },
  { tipo: 'ENTIDAD SIN CENTRO DE COSTOS', cumple: (_f, m) => /centro de costos/i.test(m) },
  { tipo: 'DATOS INCOMPLETOS DEL DOCUMENTO', cumple: (_f, m) => /número del documento|ID\. TERCERO|Fecha inválida/.test(m) },
  // …y después la forma de pago que no tiene regla en las plantillas.
  { tipo: 'TRANSFERENCIAS FACTURACIÓN', cumple: (f) => f === FP.TR_FACT },
  { tipo: 'ANTICIPO DESCUENTO', cumple: (f) => f === FP.ANT_DESC },
  { tipo: 'ANTICIPO COPAGO / CUOTA MODERADORA', cumple: (f) => f === FP.ANT_COPAGO },
  { tipo: 'CRÉDITO-DEUDA', cumple: (f) => f === FP.CREDITO },
  { tipo: 'AJUSTE DE CARTERA', cumple: (f) => f === FP.AJUSTE },
  { tipo: 'PREPAGADA', cumple: (f) => f === FP.PREPAGADA },
];

export function tipoMovimientoManual(formaPagoOriginal: string, motivo: string): string {
  const f = normalizarFormaPago(formaPagoOriginal);
  const r = REGLAS_TIPO_MANUAL.find((x) => x.cumple(f, motivo));
  return r ? r.tipo : (up(formaPagoOriginal).replace(/\s+/g, ' ').trim() || 'SIN FORMA DE PAGO');
}

/** El motivo técnico explicado en palabras sencillas (qué le faltó al aplicativo para armarlo solo). */
export function explicarMotivo(motivo: string): string {
  const m = motivo || '';
  if (/sin regla en la tabla A/.test(m)) {
    return 'La plantilla de facturas solo arma las formas de pago de la tabla A (efectivo, tarjeta, transferencias Bancolombia y Davivienda, '
      + 'crédito-deuda y anticipo descuento). Esta forma de pago no tiene concepto definido.';
  }
  if (/sin cuenta débito/.test(m)) return 'La plantilla de recibos necesita la cuenta débito de cada forma de pago y esta forma no la tiene definida.';
  if (/^Abona \d+ facturas/.test(m)) return 'El recibo paga varias facturas y no se sabe cuánto va a cada una (falta lo que quedó a crédito en alguna o es un abono parcial).';
  if (/ABONO DOCUMENTO <prefijo>/.test(m)) return 'Es un abono a deuda pero ITEMS no dice a qué factura abona.';
  if (/Servicio no reconocido/.test(m)) return 'No se reconoce el servicio (fisioterapia, terapia ocupacional, fonoaudiología o psicología) para escoger el producto.';
  if (/servicios y el valor no cuadra/.test(m)) return 'ITEMS trae varios servicios y el valor no es cantidad × tarifa del paciente.';
  if (/centro de costos/i.test(m)) return 'La entidad no tiene centro de costos en la tabla C.';
  if (/sin concepto combinado/.test(m)) return 'La combinación de formas de pago no tiene un concepto combinado definido.';
  if (/número del documento|ID\. TERCERO|Fecha inválida|no es numérico/.test(m)) return 'Al documento le falta un dato obligatorio de la plantilla (número, identificación o fecha).';
  if (/Débitos .* créditos/.test(m)) return 'El recibo no cuadra (débitos distintos de créditos).';
  if (/no está en las plantillas/.test(m)) return 'El movimiento no quedó en ninguna plantilla ni en ninguna otra lista.';
  return m;
}

const facturasDeItems = (texto: string): string =>
  [...new Set([...String(texto || '').matchAll(/ABONO\s+DOCUMENTO\s+([A-Z]+(?:-[A-Z])?)-?(\d+)/gi)].map((x) => `${up(x[1])}-${x[2]}`))].join(', ');

/**
 * Movimientos para montar a mano: las filas del reporte que forman las excepciones, más cualquier
 * fila que por error no haya quedado en ninguna lista (para que ningún movimiento desaparezca).
 * Se arma DESPUÉS de las plantillas y se excluye toda fila que ya esté en una factura o un recibo.
 */
export function movimientosMontajeManual(caja: CajaRecord[], p: Pick<PreparacionWO, 'facturas' | 'recibos' | 'excluidos' | 'excepciones'>): MovimientoManual[] {
  const enPlantilla = new Set<number>([...p.facturas, ...p.recibos].flatMap((d) => d.filasOrigen || []));
  const excluidas = new Set<number>(p.excluidos.flatMap((d) => d.filasOrigen || []));
  const out: MovimientoManual[] = [];
  const vistas = new Set<number>();
  const agregar = (i: number, d: { documento: string; prefijo: string; numero: number | null; empresa: string; motivo: string }) => {
    if (enPlantilla.has(i) || vistas.has(i) || !caja[i]) return; // ya está en FV o RC, o ya se listó
    vistas.add(i);
    const f = caja[i];
    const items = f.itemsRaw !== undefined && f.itemsRaw !== null && f.itemsRaw !== '' ? f.itemsRaw : f.items;
    out.push({
      tipo: tipoMovimientoManual(f.formaPago, d.motivo), fecha: f.fecha, fechaRegistro: String(f.fechaRegistro || ''),
      documento: d.documento, prefijo: d.prefijo, numero: d.numero, empresa: d.empresa, cliente: f.id, nombre: f.nombre,
      entidad: f.entidad, formaPago: String(f.formaPago || '').trim(), valor: Number(f.valor) || 0, estado: f.estado,
      concepto: String(items || '').replace(/\s*\r?\n\s*/g, ' | ').trim(), facturasAbonadas: facturasDeItems(String(items || '')),
      motivo: d.motivo, explicacion: explicarMotivo(d.motivo), fila: i, filasEnCero: [],
    });
  };
  for (const e of p.excepciones) {
    // Los movimientos en $0 de un documento (p. ej. las sesiones con copago 0 de una factura radicada) no tienen
    // nada que montar: se resumen en el primer renglón con valor del mismo documento para no llenar la lista.
    const filas = (e.filasOrigen || []).filter((i) => !enPlantilla.has(i) && caja[i]);
    const conValor = filas.filter((i) => Math.round(Number(caja[i].valor) || 0) !== 0);
    const enCero = filas.filter((i) => !conValor.includes(i));
    const listar = conValor.length ? conValor : enCero.slice(0, 1);
    const antes = out.length;
    listar.forEach((i) => agregar(i, e));
    const resumen = out[antes];
    if (resumen) {
      resumen.filasEnCero = enCero.filter((i) => i !== resumen.fila && !vistas.has(i));
      resumen.filasEnCero.forEach((i) => vistas.add(i));
    }
  }
  // Red de seguridad: una fila del reporte que no quedó en FV, RC, excluidos ni excepciones.
  caja.forEach((f, i) => {
    if (!enPlantilla.has(i) && !excluidas.has(i) && !vistas.has(i)) {
      agregar(i, { documento: f.documento, prefijo: '', numero: null, empresa: '', motivo: 'El movimiento no está en las plantillas ni en otra lista' });
    }
  });
  return out.sort((a, b) => a.tipo.localeCompare(b.tipo, 'es') || a.fecha.localeCompare(b.fecha) || a.documento.localeCompare(b.documento, 'es', { numeric: true }) || a.fila - b.fila);
}

export interface ResumenTipoManual { tipo: string; movimientos: number; documentos: number; valor: number }

/** Cuántos movimientos, documentos y cuánto valor hay por tipo (de mayor a menor valor). */
export function resumenMontajeManual(movs: MovimientoManual[]): ResumenTipoManual[] {
  const m = new Map<string, { movimientos: number; docs: Set<string>; valor: number }>();
  for (const x of movs) {
    const g = m.get(x.tipo) || { movimientos: 0, docs: new Set<string>(), valor: 0 };
    g.movimientos++; g.docs.add(x.documento); g.valor += x.valor;
    m.set(x.tipo, g);
  }
  return [...m].map(([tipo, g]) => ({ tipo, movimientos: g.movimientos, documentos: g.docs.size, valor: g.valor }))
    .sort((a, b) => b.valor - a.valor || a.tipo.localeCompare(b.tipo, 'es'));
}

// ------------------------------- Excel -------------------------------
const AZUL = 'FF1F4E79', GRIS = 'FFF2F2F2';
const MONEDA = '"$"#,##0;[Red]-"$"#,##0';

function encabezado(ws: ExcelJS.Worksheet, columnas: { titulo: string; ancho: number }[], filtro = true): void {
  ws.columns = columnas.map((c) => ({ width: c.ancho }));
  const r = ws.addRow(columnas.map((c) => c.titulo));
  r.font = { bold: true, color: { argb: 'FFFFFFFF' } };
  r.alignment = { vertical: 'middle', wrapText: true };
  r.height = 30;
  r.eachCell((c) => { c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: AZUL } }; });
  ws.views = [{ state: 'frozen', ySplit: 1 }];
  if (filtro) ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: columnas.length } };
}

const fechaXl = (s: string): Date | string => {
  const m = String(s || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? new Date(Date.UTC(+m[1], +m[2] - 1, +m[3])) : s;
};

/**
 * «Montaje_Manual_World_Office.xlsx»:
 *   - «Montaje Manual»: un renglón por movimiento pendiente, agrupado por tipo.
 *   - «Resumen»: totales por tipo y el cuadre del reporte (FV + RC + montaje manual + no se cargan).
 *   - «No se cargan»: documentos que por regla no van a World Office (valor 0, cartera de entidad…),
 *     solo como referencia, para que el reporte quede completo.
 */
export async function generarExcelMontajeManual(p: PreparacionWO): Promise<ArrayBuffer> {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'Aplicativo Rehabilitar';

  const ws = wb.addWorksheet('Montaje Manual');
  encabezado(ws, [
    { titulo: 'Tipo de movimiento', ancho: 26 }, { titulo: 'Fecha', ancho: 12 }, { titulo: 'Documento', ancho: 14 },
    { titulo: 'Empresa', ancho: 26 }, { titulo: 'ID tercero', ancho: 14 }, { titulo: 'Paciente / tercero', ancho: 30 },
    { titulo: 'Entidad', ancho: 28 }, { titulo: 'Forma de pago (reporte)', ancho: 28 }, { titulo: 'Valor', ancho: 14 },
    { titulo: 'Concepto original (ITEMS)', ancho: 50 }, { titulo: 'Factura(s) que abona', ancho: 22 },
    { titulo: 'Por qué no entró en la plantilla', ancho: 50 }, { titulo: 'Motivo técnico', ancho: 50 },
    { titulo: 'Estado en el reporte', ancho: 10 }, { titulo: 'Fecha de registro', ancho: 19 }, { titulo: 'Observación', ancho: 30 },
  ]);
  let tipoAnterior = '';
  for (const x of p.montajeManual) {
    const enCero = x.filasEnCero.length ? ` (incluye ${x.filasEnCero.length} movimiento(s) en $0 del mismo documento)` : '';
    const r = ws.addRow([x.tipo, fechaXl(x.fecha), x.documento, x.empresa, x.cliente, x.nombre, x.entidad, x.formaPago, x.valor,
      x.concepto, x.facturasAbonadas, x.explicacion, x.motivo, x.estado === 'A' ? 'Anulado' : x.estado, x.fechaRegistro,
      'Montar manualmente en World Office' + enCero]);
    r.alignment = { vertical: 'top', wrapText: true };
    r.getCell(2).numFmt = 'dd/mm/yyyy';
    r.getCell(9).numFmt = MONEDA;
    if (x.tipo !== tipoAnterior && tipoAnterior) r.eachCell((c) => { c.border = { top: { style: 'thin', color: { argb: 'FF8EA9C1' } } }; });
    tipoAnterior = x.tipo;
  }
  if (p.montajeManual.length) {
    const t = ws.addRow(['TOTAL', '', `${new Set(p.montajeManual.map((x) => x.documento)).size} documentos`, '', '', '', '', `${p.montajeManual.length} movimientos`,
      p.montajeManual.reduce((s, x) => s + x.valor, 0)]);
    t.font = { bold: true };
    t.getCell(9).numFmt = MONEDA;
    t.eachCell((c) => { c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: GRIS } }; });
  } else {
    ws.addRow(['Todos los movimientos se procesaron con las plantillas automáticas: no hay nada para montar a mano.']);
  }

  const rs = wb.addWorksheet('Resumen');
  encabezado(rs, [{ titulo: 'Tipo de movimiento', ancho: 36 }, { titulo: 'Movimientos', ancho: 13 }, { titulo: 'Documentos', ancho: 13 }, { titulo: 'Valor', ancho: 16 }], false);
  const res = resumenMontajeManual(p.montajeManual);
  res.forEach((g) => { rs.addRow([g.tipo, g.movimientos, g.documentos, g.valor]).getCell(4).numFmt = MONEDA; });
  const tot = rs.addRow(['Total montaje manual', p.montajeManual.length, new Set(p.montajeManual.map((x) => x.documento)).size,
    p.montajeManual.reduce((s, x) => s + x.valor, 0)]);
  tot.font = { bold: true }; tot.getCell(4).numFmt = MONEDA;
  rs.addRow([]);
  const suma = (arr: { valor: number }[]) => arr.reduce((s, x) => s + x.valor, 0);
  const c = rs.addRow(['Cuadre del reporte de caja', 'Documentos', '', 'Valor']); c.font = { bold: true };
  ([
    ['Plantilla de facturas (FV)', p.facturas.length, suma(p.facturas)],
    ['Plantilla de recibos (RC)', p.recibos.length, suma(p.recibos)],
    ['Montaje manual', p.excepciones.length, suma(p.excepciones)],
    ['No se cargan (ver hoja «No se cargan»)', p.excluidos.length, suma(p.excluidos)],
    ['Total del reporte de caja', p.facturas.length + p.recibos.length + p.excepciones.length + p.excluidos.length, p.totalCaja],
  ] as [string, number, number][]).forEach(([n, d, v], i, arr) => {
    const r = rs.addRow([n, d, '', v]); r.getCell(4).numFmt = MONEDA;
    if (i === arr.length - 1) r.font = { bold: true };
  });

  const nx = wb.addWorksheet('No se cargan');
  encabezado(nx, [{ titulo: 'Fecha', ancho: 12 }, { titulo: 'Documento', ancho: 14 }, { titulo: 'Empresa', ancho: 26 }, { titulo: 'ID tercero', ancho: 14 },
    { titulo: 'Paciente / tercero', ancho: 30 }, { titulo: 'Formas de pago (reporte)', ancho: 30 }, { titulo: 'Valor', ancho: 14 }, { titulo: 'Motivo', ancho: 60 }]);
  p.excluidos.forEach((d: ExcluidoWO) => {
    const r = nx.addRow([fechaXl(d.fecha), d.documento, d.empresa, d.cliente, d.nombre, d.formasOrigen, d.valor, d.motivo]);
    r.getCell(1).numFmt = 'dd/mm/yyyy'; r.getCell(7).numFmt = MONEDA;
  });
  return (await wb.xlsx.writeBuffer()) as ArrayBuffer;
}
