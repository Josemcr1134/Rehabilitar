import ExcelJS from 'exceljs';
import { CajaRecord } from '../models/records.model';
import { prepararDocumentos } from './world-office.util';
import { generarExcelMontajeManual, resumenMontajeManual, tipoMovimientoManual } from './world-office-montaje.util';

/** Datos sintéticos (el repositorio es público: nada de pacientes reales). */
function fila(parcial: Partial<CajaRecord>): CajaRecord {
  return {
    nombre: 'PACIENTE', id: '123456', documento: '', formaPago: '', items: '', itemsRaw: '', entidad: 'PARTICULARES',
    autorizacion: '', profesional: '', fecha: '2026-11-05', estado: 'F', valor: 0,
    caja: 'CAJA GENERAL', agendaTipo: '', sede: '', cotizante: '', regimen: '', detalleProf: '',
    noVerificacion: '', tipoDocumento: '', fechaRegistro: '2026-11-05 08:00:00', quienRegistra: '', servicioFecha: '',
    categoria: 'PAGO_NORMAL', esEntidad: false, tarifa: { tar: null, pac: null, ent: null, copagoExplicito: false, detectado: false, tipo: '', regla: '' },
    ...parcial,
  };
}
const fv = (documento: string, valor: number, formaPago = 'EFECTIVO', extra: Partial<CajaRecord> = {}) =>
  fila({ documento, valor, formaPago, itemsRaw: 'CONSULTA POR FISIOTERAPIA PART 32.000', items: 'CONSULTA POR FISIOTERAPIA PART 32.000', ...extra });
// R de entidad pagada con «TRANSFERENCIAS FACTURACION» (como R-16966 de SEGUROS DE VIDA SURAMERICANA).
const transferencia = (documento: string, valor: number) =>
  fv(documento, valor, 'TRANSFERENCIAS FACTURACION', { id: '890903790', nombre: 'SEGUROS DE VIDA SURAMERICANA S.A', entidad: 'SEGUROS DE VIDA SURAMERICANA SA POLIZA 2024' });
// RCR-A con valor pagado con ANTICIPO DESCUENTO: la plantilla de recibos no tiene cuenta débito para esa forma.
const anticipoDescuento = (documento: string, valor: number) =>
  fila({ documento, valor, formaPago: 'ANTICIPO DESCUENTO', itemsRaw: 'CONSULTA POR FISIOTERAPIA PART 25.000' });

const tipos = (p: ReturnType<typeof prepararDocumentos>) => resumenMontajeManual(p.montajeManual).map((g) => [g.tipo, g.movimientos, g.valor]);
const control = (p: ReturnType<typeof prepararDocumentos>, inicio: string) => p.controles.find((c) => c.control.startsWith(inicio))!;

describe('Montaje manual en World Office', () => {
  it('1. transferencias facturación pendientes van al montaje manual con su motivo explicado', () => {
    const p = prepararDocumentos([transferencia('R-16966', 5417820)]);
    expect(p.facturas).toHaveLength(0);
    expect(tipos(p)).toEqual([['TRANSFERENCIAS FACTURACIÓN', 1, 5417820]]);
    const m = p.montajeManual[0];
    expect(m).toMatchObject({ documento: 'R-16966', cliente: '890903790', formaPago: 'TRANSFERENCIAS FACTURACION', valor: 5417820, fecha: '2026-11-05' });
    expect(m.explicacion).toContain('tabla A');
    expect(m.motivo).toContain('TRANSFERENCIAS FACTURACION');
  });

  it('2. facturación con varias formas (transferencias + anticipo copago): un renglón por movimiento, cada uno con su tipo', () => {
    const p = prepararDocumentos([
      transferencia('R-16991', 300000),
      { ...transferencia('R-16991', 45000), formaPago: 'ANTICIPO COPAGO / CUOTA MODERADORA' },
    ]);
    expect(p.excepciones).toHaveLength(1);
    expect(p.montajeManual.map((m) => [m.documento, m.tipo, m.valor])).toEqual([
      ['R-16991', 'ANTICIPO COPAGO / CUOTA MODERADORA', 45000],
      ['R-16991', 'TRANSFERENCIAS FACTURACIÓN', 300000],
    ]);
  });

  it('3. anticipo descuento pendiente (RCR-A con valor) va al montaje manual', () => {
    const p = prepararDocumentos([anticipoDescuento('RCR-A-29584', 112000)]);
    expect(p.recibos).toHaveLength(0);
    expect(tipos(p)).toEqual([['ANTICIPO DESCUENTO', 1, 112000]]);
    expect(p.montajeManual[0].explicacion).toContain('cuenta débito');
  });

  it('4. varios tipos a la vez: se agrupan por tipo y el total cuadra con el reporte', () => {
    const caja = [
      fv('R-100', 32000), transferencia('R-101', 500000), anticipoDescuento('RCR-A-50', 18600), anticipoDescuento('RCR-A-50', 2800),
      fv('R-102', 30000, 'EFECTIVO', { itemsRaw: 'CONSULTA DE NUTRICION', items: 'CONSULTA DE NUTRICION' }),
      fila({ documento: 'RCR-A-60', valor: 50000, formaPago: 'PAGO DE DEUDA EFECTIVO', itemsRaw: 'ABONO DOCUMENTO COPG-1\nABONO DOCUMENTO COPG-2' }),
    ];
    const p = prepararDocumentos(caja);
    expect(tipos(p)).toEqual([
      ['TRANSFERENCIAS FACTURACIÓN', 1, 500000],
      ['ABONO A VARIAS FACTURAS', 1, 50000],
      ['SERVICIO NO RECONOCIDO', 1, 30000],
      ['ANTICIPO DESCUENTO', 2, 21400],
    ]);
    expect(p.facturas.map((f) => f.documento)).toEqual(['R-100']);
    expect(control(p, 'Total caja').ok).toBe(true);
    expect(control(p, 'Cada movimiento en un solo lugar').ok).toBe(true);
    expect(control(p, 'Montaje manual').ok).toBe(false);
  });

  it('5. sin pendientes: lista vacía, control en OK y el Excel lo dice', async () => {
    const p = prepararDocumentos([fv('R-100', 32000), fila({ documento: 'ANTR-5', valor: 15000, formaPago: 'EFECTIVO' })]);
    expect(p.montajeManual).toEqual([]);
    expect(control(p, 'Montaje manual').ok).toBe(true);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(await generarExcelMontajeManual(p));
    expect(String(wb.getWorksheet('Montaje Manual')!.getCell('A2').value)).toContain('no hay nada para montar a mano');
  });

  it('6. una transferencia o un anticipo descuento que SÍ entró en FV no se repite en montaje manual', () => {
    // COPG pagado con anticipo descuento y una R con transferencia Bancolombia: los dos entran en la plantilla de facturas.
    const p = prepararDocumentos([
      fv('COPG-9', 20300, 'ANTICIPO DESCUENTO', { entidad: 'COOMEVA MEDICINA PREPAGADA SA 2024', itemsRaw: 'FISIOTERAPIA COOMEVA TAR 31.500 PAC 20.300 ENT 11.200' }),
      fv('R-200', 32000, 'TRANSFERENCIA A BANCOLOMBIA REHABILITAR'),
      transferencia('R-201', 90000),
    ]);
    expect(p.facturas.map((f) => f.documento)).toEqual(['COPG-9', 'R-200']);
    expect(p.montajeManual.map((m) => m.documento)).toEqual(['R-201']);
  });

  it('7. varios pacientes y recibos: cada movimiento conserva su paciente, documento y valor', () => {
    const p = prepararDocumentos([
      { ...anticipoDescuento('RCR-A-1', 10000), id: '111', nombre: 'ANA' },
      { ...anticipoDescuento('RCR-A-2', 20000), id: '222', nombre: 'LUIS' },
      { ...anticipoDescuento('RCR-A-2', 5000), id: '222', nombre: 'LUIS' },
    ]);
    expect(p.montajeManual.map((m) => [m.documento, m.cliente, m.nombre, m.valor])).toEqual([
      ['RCR-A-1', '111', 'ANA', 10000], ['RCR-A-2', '222', 'LUIS', 20000], ['RCR-A-2', '222', 'LUIS', 5000],
    ]);
    expect(resumenMontajeManual(p.montajeManual)[0]).toMatchObject({ movimientos: 3, documentos: 2, valor: 35000 });
  });

  it('8. varios reportes de caja juntos: nada repetido ni perdido; el reporte anterior solo se consulta', () => {
    const reporte1 = [fv('R-300', 32000), transferencia('R-301', 70000)];
    const reporte2 = [anticipoDescuento('RCR-A-70', 9000), fv('R-302', 29900)];
    const anterior = [transferencia('R-001', 999999)]; // solo para saldos: no debe aparecer en el montaje
    const p = prepararDocumentos([...reporte1, ...reporte2], anterior);
    expect(p.montajeManual.map((m) => m.documento).sort()).toEqual(['R-301', 'RCR-A-70']);
    expect(p.montajeManual.map((m) => m.fila).sort()).toEqual([1, 2]);
    expect(control(p, 'Cada movimiento en un solo lugar').detalle).toBe('4 movimientos: ninguno repetido ni perdido');
  });

  it('clasificación flexible: una forma de pago sin regla queda con su nombre original', () => {
    expect(tipoMovimientoManual('BONO REGALO', 'Forma de pago sin regla en la tabla A: BONO REGALO')).toBe('BONO REGALO');
    expect(tipoMovimientoManual('TRANSFERENCIAS FACTURACION', '')).toBe('TRANSFERENCIAS FACTURACIÓN');
  });

  it('el Excel tiene sus tres hojas, un renglón por movimiento y el cuadre del reporte', async () => {
    const p = prepararDocumentos([fv('R-100', 32000), transferencia('R-101', 500000), anticipoDescuento('RCR-A-50', 18600),
      fila({ documento: 'RCE-9', id: '900123456', formaPago: 'TRANSFERENCIA A DAVIVIENDA', valor: 150000, itemsRaw: 'ABONO DOCUMENTO R-500' })]);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(await generarExcelMontajeManual(p));
    expect(wb.worksheets.map((w) => w.name)).toEqual(['Montaje Manual', 'Resumen', 'No se cargan']);
    const mm = wb.getWorksheet('Montaje Manual')!;
    expect(mm.getCell('A1').value).toBe('Tipo de movimiento');
    // Agrupado por tipo (orden alfabético), un renglón por movimiento.
    expect([mm.getCell('A2').value, mm.getCell('C2').value, mm.getCell('I2').value]).toEqual(['ANTICIPO DESCUENTO', 'RCR-A-50', 18600]);
    expect([mm.getCell('A3').value, mm.getCell('C3').value, mm.getCell('I3').value]).toEqual(['TRANSFERENCIAS FACTURACIÓN', 'R-101', 500000]);
    expect([mm.getCell('A4').value, mm.getCell('I4').value]).toEqual(['TOTAL', 518600]);
    const rs = wb.getWorksheet('Resumen')!;
    const filas: unknown[][] = [];
    rs.eachRow((r) => filas.push((r.values as unknown[]).slice(1)));
    expect(filas.find((f) => f[0] === 'Total del reporte de caja')).toEqual(['Total del reporte de caja', 4, '', 32000 + 500000 + 18600 + 150000]);
    expect(wb.getWorksheet('No se cargan')!.getCell('B2').value).toBe('RCE-9');
  });
});
