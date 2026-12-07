import { CajaRecord } from '../models/records.model';
import { prepararDocumentos, servicioDe } from './world-office.util';
import { ReciboWO } from '../models/world-office.model';

/** Fila de CAJA mínima con los defaults que no importan para estas pruebas. */
function fila(parcial: Partial<CajaRecord>): CajaRecord {
  return {
    nombre: '', id: '', documento: '', formaPago: '', items: '', itemsRaw: '', entidad: '',
    autorizacion: '', profesional: '', fecha: '2026-08-04', estado: '', valor: 0,
    caja: 'CAJA GENERAL', agendaTipo: '', sede: '', cotizante: '', regimen: '', detalleProf: '',
    noVerificacion: '', tipoDocumento: '', fechaRegistro: '2026-08-04', quienRegistra: '', servicioFecha: '',
    categoria: 'PAGO_NORMAL', esEntidad: false, tarifa: { tar: null, pac: null, ent: null, copagoExplicito: false, detectado: false, tipo: '', regla: '' },
    ...parcial,
  };
}

describe('prepararDocumentos', () => {
  it('arma una factura R en efectivo con su producto, centro de costos y pago asociado', () => {
    const caja: CajaRecord[] = [
      fila({ documento: 'R-100', id: '123456', nombre: 'JUAN PEREZ', entidad: 'PARTICULAR', formaPago: 'EFECTIVO', valor: 32000, items: 'FISIOTERAPIA PART 32.000', itemsRaw: 'FISIOTERAPIA PART 32.000' }),
    ];
    const p = prepararDocumentos(caja);
    expect(p.facturas).toHaveLength(1);
    expect(p.excepciones).toHaveLength(0);
    const f = p.facturas[0];
    expect(f.prefijo).toBe('R');
    expect(f.empresaKey).toBe('REHABILITAR');
    expect(f.servicio).toBe('FISIOTERAPIA');
    expect(f.producto).toBe('01');
    expect(f.centroCosto).toBe('Particulares');
    expect(f.concepto).toBe('PAGO DEL DÍA');
    expect(f.cantidad).toBe(1);
    expect(f.valorUnitario).toBe(32000);
    expect(f.pagos).toHaveLength(1);
  });

  it('arma un recibo de anticipo (ANTR) con débito según la forma de pago y crédito al anticipo', () => {
    const caja: CajaRecord[] = [
      fila({ documento: 'ANTR-5', id: '123456', nombre: 'JUAN PEREZ', entidad: 'COOMEVA', formaPago: 'EFECTIVO', valor: 15000 }),
    ];
    const p = prepararDocumentos(caja);
    expect(p.recibos).toHaveLength(1);
    const r = p.recibos[0];
    expect(r.clase).toBe('ANTICIPO');
    expect(r.asientos).toHaveLength(2);
    expect(r.asientos.find((a) => a.naturaleza === 'D')?.cuenta).toBe('11050503');
    expect(r.asientos.find((a) => a.naturaleza === 'C')?.cuenta).toBe('28051501');
  });

  it('excluye el recaudo de cartera de entidad (RCE) sin romper el cuadre de totales', () => {
    const caja: CajaRecord[] = [
      fila({ documento: 'RCE-9', id: '900123456', nombre: 'COOMEVA SA', entidad: 'COOMEVA', formaPago: 'TRANSFERENCIA A DAVIVIENDA', valor: 150000, items: 'ABONO DOCUMENTO R-500' }),
    ];
    const p = prepararDocumentos(caja);
    expect(p.facturas).toHaveLength(0);
    expect(p.recibos).toHaveLength(0);
    expect(p.excluidos).toHaveLength(1);
    expect(p.excluidos[0].motivo).toMatch(/no se carga en World Office/);
  });

  it('detiene como excepción un documento sin número legible', () => {
    const caja: CajaRecord[] = [fila({ documento: 'R-SIN-NUMERO', id: '123456', formaPago: 'EFECTIVO', valor: 10000 })];
    const p = prepararDocumentos(caja);
    expect(p.excepciones).toHaveLength(1);
    expect(p.excepciones[0].motivo).toMatch(/número del documento/);
  });

  it('el control de cuadre total pasa: total caja = facturas + recibos + excluidos + excepciones', () => {
    const caja: CajaRecord[] = [
      fila({ documento: 'R-100', id: '123456', nombre: 'JUAN PEREZ', entidad: 'PARTICULAR', formaPago: 'EFECTIVO', valor: 32000, items: 'FISIOTERAPIA PART 32.000', itemsRaw: 'FISIOTERAPIA PART 32.000' }),
      fila({ documento: 'ANTR-5', id: '123456', nombre: 'JUAN PEREZ', entidad: 'COOMEVA', formaPago: 'EFECTIVO', valor: 15000 }),
      fila({ documento: 'RCE-9', id: '900123456', nombre: 'COOMEVA SA', entidad: 'COOMEVA', formaPago: 'TRANSFERENCIA A DAVIVIENDA', valor: 150000, items: 'ABONO DOCUMENTO R-500' }),
    ];
    const p = prepararDocumentos(caja);
    const total = p.controles.find((c) => c.control.startsWith('Total caja'));
    expect(total?.ok).toBe(true);
    expect(p.totalCaja).toBe(32000 + 15000 + 150000);
  });
});

describe('prepararDocumentos — recibos que abonan a varias facturas', () => {
  // Facturas a crédito (lo que quedó debiendo el paciente en cada una) y el recibo que las paga.
  const credito = (documento: string, valor: number, id = '123456') =>
    fila({ documento, id, nombre: 'ANA RUIZ', entidad: 'COOMEVA', formaPago: 'CREDITO-DEUDA', valor, itemsRaw: 'FISIOTERAPIA COOMEVA TAR 31.500 PAC 20.300 ENT 11.200' });
  const recibo = (documento: string, valor: number, items: string, formaPago = 'PAGO DE DEUDA TRANSF BANCOLOMBIA REHAB', id = '123456') =>
    fila({ documento, id, nombre: 'ANA RUIZ', entidad: 'COOMEVA', formaPago, valor, items, itemsRaw: items });
  const abonos = (n: number) => Array.from({ length: n }, (_, i) => `ABONO DOCUMENTO COPG-${1567 + i}`).join('\n');
  const deDeuda = (p: ReturnType<typeof prepararDocumentos>, doc: string) => p.recibos.find((r) => r.documento === doc)!;
  const debitos = (r: ReciboWO) => r.asientos.filter((a) => a.naturaleza === 'D');
  const creditos = (r: ReciboWO) => r.asientos.filter((a) => a.naturaleza === 'C');

  it('1 factura: un débito por el total y un crédito a esa factura (comportamiento de siempre)', () => {
    const p = prepararDocumentos([recibo('RCR-A-50', 15900, 'ABONO DOCUMENTO COPG-1567')]);
    const r = deDeuda(p, 'RCR-A-50');
    expect(debitos(r)).toEqual([{ naturaleza: 'D', cuenta: '11200506', valor: 15900, forma: 'TRANSFERENCIA_BANCOLOMBIA_REHABILITAR' }]);
    expect(creditos(r)).toEqual([{ naturaleza: 'C', cuenta: '13050501', valor: 15900, abonaA: 'FV COPG 1567' }]);
  });

  it('2 facturas: un débito por $50.000 y dos créditos ($15.900 y $34.100), cada uno con su factura', () => {
    const p = prepararDocumentos([credito('COPG-1567', 15900), credito('COPG-1568', 34100), recibo('RCR-A-51', 50000, abonos(2))]);
    const r = deDeuda(p, 'RCR-A-51');
    expect(debitos(r).map((a) => a.valor)).toEqual([50000]);
    expect(creditos(r).map((a) => [a.abonaA, a.valor])).toEqual([['FV COPG 1567', 15900], ['FV COPG 1568', 34100]]);
    expect(r.abonaA).toBe('FV COPG 1567, FV COPG 1568');
  });

  it('3 facturas: un débito por $100.000 y tres créditos que suman lo mismo', () => {
    const p = prepararDocumentos([credito('COPG-1567', 15900), credito('COPG-1568', 34100), credito('COPG-1569', 50000), recibo('RCR-A-52', 100000, abonos(3))]);
    const r = deDeuda(p, 'RCR-A-52');
    expect(debitos(r)).toHaveLength(1);
    expect(debitos(r)[0]).toMatchObject({ valor: 100000 });
    expect(creditos(r).map((a) => [a.abonaA, a.valor])).toEqual([['FV COPG 1567', 15900], ['FV COPG 1568', 34100], ['FV COPG 1569', 50000]]);
    expect(p.controles.find((c) => c.control.startsWith('Abonos a deuda'))?.ok).toBe(true);
    expect(p.controles.find((c) => c.control.startsWith('Recibos: débitos'))?.ok).toBe(true);
  });

  it('6 facturas: funciona con cualquier cantidad (un débito, seis créditos)', () => {
    const valores = [19000, 19000, 20300, 41300, 8340, 1960];
    const caja = [...valores.map((v, i) => credito(`COPG-${1567 + i}`, v)), recibo('RCR-A-53', valores.reduce((a, b) => a + b, 0), abonos(6))];
    const r = deDeuda(prepararDocumentos(caja), 'RCR-A-53');
    expect(debitos(r)).toHaveLength(1);
    expect(creditos(r).map((a) => a.valor)).toEqual(valores);
    expect(new Set(creditos(r).map((a) => a.abonaA)).size).toBe(6);
  });

  it('varios pacientes: cada recibo usa solo sus facturas y no mezcla valores', () => {
    const caja = [
      credito('COPG-1567', 15900, '111'), credito('COPG-1568', 34100, '111'),
      credito('R-200', 32000, '222'), credito('R-201', 29900, '222'),
      recibo('RCR-A-60', 50000, 'ABONO DOCUMENTO COPG-1567\nABONO DOCUMENTO COPG-1568', undefined, '111'),
      recibo('RCR-A-61', 61900, 'ABONO DOCUMENTO R-200\nABONO DOCUMENTO R-201', 'PAGO DE DEUDA TARJETA', '222'),
    ];
    const p = prepararDocumentos(caja);
    expect(creditos(deDeuda(p, 'RCR-A-60')).map((a) => [a.abonaA, a.valor])).toEqual([['FV COPG 1567', 15900], ['FV COPG 1568', 34100]]);
    expect(creditos(deDeuda(p, 'RCR-A-61')).map((a) => [a.abonaA, a.valor])).toEqual([['FV R 200', 32000], ['FV R 201', 29900]]);
    expect(Number(deDeuda(p, 'RCR-A-61').cliente)).toBe(222);
  });

  it('dos formas de pago: un débito por cada forma (su cuenta) y los créditos siguen yendo a cada factura', () => {
    // Así viene en el reporte: una fila por forma de pago, cada una con el mismo texto de ITEMS.
    const caja = [
      credito('R-300', 30000), credito('R-301', 8000),
      recibo('RCR-A-70', 30000, 'ABONO DOCUMENTO R-300\nABONO DOCUMENTO R-301'),
      recibo('RCR-A-70', 8000, 'ABONO DOCUMENTO R-300\nABONO DOCUMENTO R-301', 'PAGO DE DEUDA TARJETA'),
    ];
    const r = deDeuda(prepararDocumentos(caja), 'RCR-A-70');
    expect(debitos(r).map((a) => [a.cuenta, a.valor])).toEqual([['11200506', 30000], ['11200505', 8000]]);
    expect(creditos(r).map((a) => [a.abonaA, a.valor])).toEqual([['FV R 300', 30000], ['FV R 301', 8000]]);
  });

  it('dos filas con la MISMA forma de pago se suman en un solo débito', () => {
    const r = deDeuda(prepararDocumentos([recibo('RCR-A-71', 10000, 'ABONO DOCUMENTO R-9'), recibo('RCR-A-71', 5000, 'ABONO DOCUMENTO R-9')]), 'RCR-A-71');
    expect(debitos(r).map((a) => a.valor)).toEqual([15000]);
    expect(creditos(r).map((a) => [a.abonaA, a.valor])).toEqual([['FV R 9', 15000]]);
  });

  it('sin el crédito de alguna factura NO reparte: queda como excepción y dice qué falta', () => {
    const p = prepararDocumentos([credito('COPG-1567', 15900), recibo('RCR-A-80', 50000, abonos(2))]);
    expect(p.recibos.find((r) => r.documento === 'RCR-A-80')).toBeUndefined();
    const e = p.excepciones.find((x) => x.documento === 'RCR-A-80')!;
    expect(e.motivo).toContain('COPG-1568');
    expect(e.motivo).toContain('Reporte de caja anterior');
    expect(p.controles.find((c) => c.control.startsWith('Total caja'))?.ok).toBe(true);
  });

  it('con el reporte de caja anterior encuentra las facturas de días pasados', () => {
    const anterior = [credito('COPG-1567', 15900), credito('COPG-1568', 34100)];
    const r = deDeuda(prepararDocumentos([recibo('RCR-A-81', 50000, abonos(2))], anterior), 'RCR-A-81');
    expect(creditos(r).map((a) => a.valor)).toEqual([15900, 34100]);
  });

  it('abono parcial (las facturas suman más que el recibo): no inventa el reparto y muestra la diferencia', () => {
    const p = prepararDocumentos([credito('COPL-1399', 23100), credito('COPL-1371', 23100), recibo('RCL-A-90', 28700, 'ABONO DOCUMENTO COPL-1399\nABONO DOCUMENTO COPL-1371')]);
    const e = p.excepciones.find((x) => x.documento === 'RCL-A-90')!;
    expect(e.motivo).toContain('suman $46.200');
    expect(e.motivo).toContain('$28.700');
    expect(e.motivo).toContain('diferencia $-17.500');
  });

  it('descuenta lo que ya abonó un recibo anterior del mismo reporte', () => {
    const caja = [
      credito('R-400', 32000), credito('R-401', 32000),
      recibo('RCR-A-91', 2100, 'ABONO DOCUMENTO R-400'),
      recibo('RCR-A-92', 61900, 'ABONO DOCUMENTO R-400\nABONO DOCUMENTO R-401'),
    ];
    const r = deDeuda(prepararDocumentos(caja), 'RCR-A-92');
    expect(creditos(r).map((a) => [a.abonaA, a.valor])).toEqual([['FV R 400', 29900], ['FV R 401', 32000]]);
  });

  it('respeta el prefijo y número original de cada factura (RCL-A → COPL, R)', () => {
    const r = deDeuda(prepararDocumentos([credito('COPL-1616', 23100), credito('R-15832', 9000),
      recibo('RCL-A-2247', 32100, 'ABONO DOCUMENTO COPL-1616\nABONO DOCUMENTO R-15832')]), 'RCL-A-2247');
    expect(r.prefijoWO).toBe('RCLA');
    expect(creditos(r).map((a) => a.abonaA)).toEqual(['FV COPL 1616', 'FV R 15832']);
  });

  it('«PAGO DE DEUDA EFECTIVO» es efectivo (no crédito): débito a caja', () => {
    const r = deDeuda(prepararDocumentos([recibo('RCR-A-95', 20000, 'ABONO DOCUMENTO R-9', 'PAGO DE DEUDA EFECTIVO ')]), 'RCR-A-95');
    expect(debitos(r).map((a) => [a.cuenta, a.valor, a.forma])).toEqual([['11050503', 20000, 'EFECTIVO']]);
  });
});

describe('Neuropsicología se lee como psicología', () => {
  it.each([
    ['CONSULTA APLICACION DE PRUEBA NEUROSICOLOGICA COLMEDICA 2026 TAR 72.700 PAC 20.000 ENT 52.700'],
    ['CONSULTA DE NEUROPSICOLOGÍA PART 80.000'],
    ['TERAPIA DE NEUROPSICOLOGIA PART 80.000'],
    ['CONSULTA DE PSICOLOGIA PART 60.000'],
  ])('«%s» → PSICOLOGIA', (texto) => {
    expect(servicioDe(texto)).toBe('PSICOLOGIA');
  });

  it('una factura de neuropsicología entra en la plantilla con el producto de psicología (R → 04, copago → 08)', () => {
    const p = prepararDocumentos([
      fila({ documento: 'R-500', id: '123456', entidad: 'PARTICULARES', formaPago: 'EFECTIVO', valor: 80000, itemsRaw: 'CONSULTA DE NEUROPSICOLOGIA PART 80.000' }),
      fila({ documento: 'COPG-9260', id: '123456', entidad: 'COLMEDICA MEDICINA PREPAGADA', formaPago: 'EFECTIVO', valor: 20000,
        itemsRaw: 'CONSULTA APLICACION DE PRUEBA NEUROSICOLOGICA COLMEDICA 2026 TAR 72.700 PAC 20.000 ENT 52.700' }),
    ]);
    expect(p.facturas.map((f) => [f.documento, f.servicio, f.producto])).toEqual([['R-500', 'PSICOLOGIA', '04'], ['COPG-9260', 'PSICOLOGIA', '08']]);
  });
});

