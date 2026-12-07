/**
 * Reglas de negocio puras de la integración con World Office. Migradas 1:1
 * desde el bloque <script> final de index.html (secciones 2 y 3: REGLAS y
 * CONTROLES DE REVISORÍA FISCAL).
 */
import { CajaRecord } from '../models/records.model';
import { FP } from '../models/clasificacion.model';
import { normalizarFormaPago, prefijoDocumento } from './clasificacion.util';
import { extraerTarifa } from './tarifa.util';
import { up } from './normalizacion.util';
import { movimientosMontajeManual } from './world-office-montaje.util';
import {
  Asiento, CENTROS, ControlRevisoria, ExcepcionWO, ExcluidoWO, FacturaWO, PRODUCTO, PreparacionWO, ReciboWO, TABLA_A, WO_CONFIG,
} from '../models/world-office.model';

export const fmtCOP = (n: number): string => '$' + Math.round(n || 0).toLocaleString('es-CO');

/** Mayúsculas, sin tildes, espacios colapsados — para comparar texto libre contra las tablas de reglas. */
export const key = (s: unknown): string => up(s).normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/\s+/g, ' ').trim();

/** Llave de control de duplicados e historial: «EMPRESA|DOCUMENTO». */
export const claveDocumento = (empresaKey: string, documento: string): string => `${empresaKey}|${up(documento).replace(/\s+/g, '')}`;

export function servicioDe(texto: string): string {
  const s = key(texto);
  if (/OCUPACI/.test(s)) return 'TERAPIA OCUPACIONAL';
  if (/FONOAUDIO/.test(s)) return 'FONOAUDIOLOGIA';
  // Neuropsicología es psicología. Medifolios la escribe con y sin P («NEUROPSICOLOGIA», «NEUROSICOLOGICA»):
  // P? cubre las dos, igual que «PSICOLOGIA» y «SICOLOGIA».
  if (/P?SICOLOG/.test(s)) return 'PSICOLOGIA';
  if (/FISIOTERAP/.test(s)) return 'FISIOTERAPIA';
  return '';
}

export function centroDe(entidad: string): string {
  const e = key(entidad);
  for (const [re, nombre] of CENTROS) if (re.test(e)) return nombre;
  return '';
}

export function itemsDe(texto: unknown): string[] {
  return String(texto == null ? '' : texto).split(/\s*(?:\||\r?\n)\s*/).map((x) => x.trim()).filter(Boolean);
}

export function conceptoCombinado(formas: string[]): string | null {
  const grupos = new Set(formas.map((f) => TABLA_A[f].grupo));
  const g = [...grupos].sort().join('+');
  if (g === 'PAGO') {
    const p = new Set(formas);
    if (p.size === 2 && p.has(FP.EFECTIVO) && p.has(FP.TARJETA)) return 'PAGO DEL DIA (EFECTIVO-TARJETA)';
    if (p.size === 2 && p.has(FP.EFECTIVO) && p.has(FP.DAV)) return 'PAGO DEL DIA (EFECTIVO-DAVIVIENDA)';
    return null;
  }
  return ({
    'ANTICIPO+PAGO': 'ANTICIPO DESCUENTO/PAGO DEL DIA',
    'CREDITO+PAGO': 'PAGO DEL DIA/CREDITO-DEUDA',
    'ANTICIPO+CREDITO+PAGO': 'PAGO DEL DIA/CREDITO-DEUDA/ANTICIPO DE DESCUENTO',
    'ANTICIPO+CREDITO': 'CREDITO-DEUDA/ANTICIPO DE DESCUENTO',
  } as Record<string, string>)[g] || null;
}

interface FilaConOrden extends CajaRecord { _orden: number }

/** Llave de un documento de Medifolios para cruzarlo: «COPG-1567» (mayúsculas, sin espacios). */
const llaveFactura = (prefijo: string, numero: string | number): string => `${up(prefijo).replace(/\s+/g, '')}-${String(numero).trim()}`;

/**
 * Facturas que abona un recibo de deuda, en el orden en que aparecen y sin repetir: el reporte de
 * caja las trae en ITEMS como «ABONO DOCUMENTO COPG-6141», una por línea, y repite el mismo texto
 * en cada fila del recibo (una fila por forma de pago).
 */
export function facturasAbonadas(filas: Pick<CajaRecord, 'items' | 'itemsRaw'>[]): { prefijo: string; numero: string; llave: string }[] {
  const vistas = new Map<string, { prefijo: string; numero: string; llave: string }>();
  for (const f of filas) {
    const texto = f.itemsRaw !== undefined && f.itemsRaw !== null && f.itemsRaw !== '' ? f.itemsRaw : f.items;
    for (const m of String(texto || '').matchAll(/ABONO\s+DOCUMENTO\s+([A-Z]+(?:-[A-Z])?)-?(\d+)/gi)) {
      const ref = { prefijo: up(m[1]), numero: m[2], llave: llaveFactura(m[1], m[2]) };
      if (!vistas.has(ref.llave)) vistas.set(ref.llave, ref);
    }
  }
  return [...vistas.values()];
}

/**
 * Lo que quedó a CRÉDITO-DEUDA en cada factura (R, COPG, COPL, LA…), sin anulados: es la deuda del
 * paciente con esa factura y, por lo tanto, lo que un recibo de abono le aplica cuando la paga.
 * `referencia` = un reporte de caja anterior (opcional), para facturas emitidas antes del reporte
 * cargado; si una factura está en los dos, manda el reporte cargado (no se suma dos veces).
 */
export function creditosPorFactura(caja: CajaRecord[], referencia: CajaRecord[] = []): Map<string, number> {
  const leer = (filas: CajaRecord[]) => {
    const m = new Map<string, number>();
    for (const f of filas) {
      if (up(f.estado) === 'A' || normalizarFormaPago(f.formaPago) !== FP.CREDITO) continue;
      const pre = prefijoDocumento(f.documento);
      if (WO_CONFIG.prefijosReciboDeuda.includes(pre)) continue;
      const num = String(f.documento).match(/(\d+)\s*$/);
      if (!pre || !num) continue;
      const k = llaveFactura(pre, num[1]);
      m.set(k, (m.get(k) || 0) + (Number(f.valor) || 0));
    }
    return m;
  };
  const out = leer(caja);
  for (const [k, v] of leer(referencia)) if (!out.has(k)) out.set(k, v);
  return out;
}

/**
 * Entrada: registros normalizados de CAJA (AppStateService.caja()).
 * Salida: facturas, recibos, excluidos y excepciones + controles de revisoría.
 */
export function prepararDocumentos(caja: CajaRecord[], cajaReferencia: CajaRecord[] = []): PreparacionWO {
  const facturas: FacturaWO[] = [];
  const recibos: ReciboWO[] = [];
  const excluidos: ExcluidoWO[] = [];
  const excepciones: ExcepcionWO[] = [];
  let totalCaja = 0;
  // Recibos que abonan a varias facturas: el valor de cada abono sale de lo que quedó a crédito en
  // la factura, menos lo que ya le abonaron recibos anteriores de este mismo reporte.
  const creditos = creditosPorFactura(caja, cajaReferencia);
  const abonado = new Map<string, number>();
  /** Factura → recibo con abono parcial que dejó su saldo sin conocer. */
  const saldoDesconocido = new Map<string, string>();
  const saldo = (llave: string): number | null =>
    !creditos.has(llave) || saldoDesconocido.has(llave) ? null : Math.round((creditos.get(llave)! - (abonado.get(llave) || 0)) * 100) / 100;
  const porDoc = new Map<string, FilaConOrden[]>();

  caja.forEach((r, i) => {
    totalCaja += Number(r.valor) || 0;
    const k = r.documento || `(sin documento #${i + 1})`;
    if (!porDoc.has(k)) porDoc.set(k, []);
    porDoc.get(k)!.push({ ...r, _orden: i });
  });

  for (const [doc, filas] of porDoc) {
    const r0 = filas[0];
    const pre = prefijoDocumento(doc);
    const m = String(doc).match(/(\d+)\s*$/);
    const numero = m ? Number(m[1]) : null;
    const valor = filas.reduce((s, f) => s + (Number(f.valor) || 0), 0);
    const formas = filas.map((f) => normalizarFormaPago(f.formaPago));
    const empresaKey: 'LILIAN' | 'REHABILITAR' = WO_CONFIG.prefijosLilian.includes(pre) ? 'LILIAN' : 'REHABILITAR';
    const prefijoWO = WO_CONFIG.prefijoWO[pre] || pre;
    const base = {
      clave: claveDocumento(empresaKey, doc), documento: doc, prefijo: pre, prefijoWO, numero, fecha: r0.fecha, fechaRegistro: String(r0.fechaRegistro || ''),
      orden: r0._orden, cliente: r0.id, nombre: r0.nombre, entidad: r0.entidad, valor,
      anulado: filas.some((f) => up(f.estado) === 'A'), empresaKey, empresa: WO_CONFIG.empresas[empresaKey],
      movimientos: filas.length, formasOrigen: [...new Set(filas.map((f) => String(f.formaPago || '').trim()))].join(' + '),
      avisos: [] as string[],
      envioAPI: true,
      filasOrigen: filas.map((f) => f._orden),
    };
    const excluir = (motivo: string) => excluidos.push({ ...base, motivo });
    const excepcion = (motivo: string) => excepciones.push({ ...base, motivo });
    const sinValor = Math.round(valor) === 0 || formas.every((f) => f === FP.SIN_VALOR);

    if (numero === null) { excepcion('No se pudo leer el número del documento'); continue; }
    if (!base.cliente) { excepcion('Movimiento sin ID. TERCERO'); continue; }
    // Campos obligatorios de las plantillas oficiales: Cliente*/Recibo de* numérico (máx. 20) y Fecha* válida.
    if (!/^\d{1,20}$/.test(base.cliente)) { excepcion(`ID. TERCERO «${base.cliente}» no es numérico (la plantilla de World Office exige número)`); continue; }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(base.fecha)) { excepcion('Fecha inválida o vacía (Fecha * de la plantilla)'); continue; }
    if (prefijoWO.length > 4) base.avisos.push(`Prefijo «${prefijoWO}» tiene más de 4 caracteres (límite de la plantilla de World Office): definir su equivalente en WO_CONFIG.prefijoWO`);

    // ---------------- FACTURAS: R, COPG, COPL ----------------
    if (WO_CONFIG.prefijosFactura.includes(pre)) {
      if (sinValor) { excluir('Factura sin valor: no contabiliza'); continue; }
      const sinRegla = [...new Set(formas.filter((f) => !TABLA_A[f]))];
      if (sinRegla.length) { excepcion('Forma de pago sin regla en la tabla A: ' + sinRegla.join(', ')); continue; }
      const unicas = [...new Set(formas)];
      let concepto: string;
      if (unicas.length === 1) concepto = TABLA_A[unicas[0]].concepto;
      else {
        const combinado = conceptoCombinado(unicas);
        if (!combinado) { excepcion('Combinación de formas de pago sin concepto combinado: ' + unicas.join(' + ')); continue; }
        concepto = combinado;
      }
      // En una factura combinada el encabezado lleva la forma de pago de mayor valor.
      const principal = filas.slice().sort((a, b) => (Number(b.valor) || 0) - (Number(a.valor) || 0))[0];
      const formaWO = TABLA_A[normalizarFormaPago(principal.formaPago)].forma;
      if (unicas.length > 1) base.avisos.push('Pago combinado: el encabezado lleva «' + formaWO + '» (la de mayor valor)');

      const textoItems = r0.itemsRaw !== undefined && r0.itemsRaw !== null && r0.itemsRaw !== '' ? r0.itemsRaw : r0.items;
      const items = itemsDe(textoItems);
      const servicio = servicioDe(items[0] || '');
      if (!servicio) { excepcion('Servicio no reconocido en ITEMS: «' + String(items[0] || '').slice(0, 70) + '»'); continue; }
      const producto = (pre === 'R' ? PRODUCTO.R : PRODUCTO.COP)[servicio];
      const centroCosto = centroDe(base.entidad);
      if (!centroCosto) { excepcion('Entidad sin centro de costos: «' + base.entidad + '»'); continue; }

      // Ítems múltiples: solo se aceptan si VALOR = cantidad × tarifa del paciente.
      let cantidad = 1, valorUnitario = valor;
      if (items.length > 1) {
        const tarifas = items.map(extraerTarifa);
        const servicios = new Set(items.map(servicioDe));
        const pacs = new Set(tarifas.map((t) => (t.detectado ? Math.round(t.pac || 0) : null)));
        const pac = [...pacs][0];
        if (servicios.size === 1 && pacs.size === 1 && pac && Math.abs(valor - items.length * pac) < 1) {
          cantidad = items.length; valorUnitario = pac;
          base.avisos.push(items.length + ' servicios iguales en ITEMS: cantidad ' + cantidad + ' × ' + pac.toLocaleString('es-CO'));
        } else { excepcion('ITEMS trae ' + items.length + ' servicios y el valor no cuadra con cantidad × tarifa'); continue; }
      }
      facturas.push({
        ...base, tipo: 'FV', concepto, formaPagoWO: formaWO, servicio, producto, centroCosto, cantidad, valorUnitario,
        pagos: filas.map((f) => ({ forma: WO_CONFIG.formaPagoDetalle, valor: Number(f.valor) || 0, origen: f.formaPago })),
      });
      continue;
    }

    // ---------------- RECIBOS: anticipos y abonos a deuda ----------------
    const esAnticipo = WO_CONFIG.prefijosReciboAnticipo.includes(pre);
    const esDeuda = WO_CONFIG.prefijosReciboDeuda.includes(pre);
    if (esAnticipo || esDeuda) {
      if (sinValor) { excluir('Recibo sin valor: no contabiliza'); continue; }
      const sinCuenta = [...new Set(formas.filter((f) => !WO_CONFIG.cuentaDebitoPorForma[f]))];
      if (sinCuenta.length) { excepcion('Forma de pago sin cuenta débito en CUENTAS Y CONCEPTOS: ' + sinCuenta.join(', ')); continue; }
      const centroCosto = centroDe(base.entidad);
      if (!centroCosto) base.avisos.push('Entidad sin centro de costos: los asientos van sin centro');
      // Un recibo puede abonar a VARIAS facturas: UN crédito por factura, cada uno con su «Abona A».
      let abonos: { abonaA: string; valor: number }[] = [];
      if (esDeuda) {
        const refs = facturasAbonadas(filas);
        if (!refs.length) { excepcion('Abono a deuda sin «ABONO DOCUMENTO <prefijo>-<número>» en ITEMS: no se sabe qué factura abona'); continue; }
        // «ABONO DOCUMENTO R-15832» → «FV R 15832» (formato de la columna «Abona A»: tipo, prefijo y número originales).
        const abonaDe = (r: { prefijo: string; numero: string }) => `FV ${WO_CONFIG.prefijoWO[r.prefijo] || r.prefijo} ${r.numero}`;
        if (refs.length === 1) {
          abonos = [{ abonaA: abonaDe(refs[0]), valor }];
          abonado.set(refs[0].llave, (abonado.get(refs[0].llave) || 0) + valor);
        } else {
          const saldos = refs.map((r) => saldo(r.llave));
          const listado = refs.map((r, i) => `${r.llave} ${saldos[i] === null ? '(sin dato)' : fmtCOP(saldos[i]!)}`).join(', ');
          const faltan = refs.filter((_, i) => saldos[i] === null)
            .map((r) => (saldoDesconocido.has(r.llave) ? `${r.llave} (su saldo depende del abono parcial ${saldoDesconocido.get(r.llave)})` : r.llave));
          // Sin el valor de cada factura no se reparte: nunca se inventa ni se divide en partes iguales.
          if (faltan.length) {
            refs.forEach((r) => { if (!saldoDesconocido.has(r.llave)) saldoDesconocido.set(r.llave, doc); });
            excepcion(`Abona ${refs.length} facturas (${listado}) y no se encontró lo que quedó a crédito en ${faltan.join(', ')}. `
              + 'Carga en «Reporte de caja anterior» el reporte de la fecha de esas facturas, o reparte el valor con contabilidad.');
            continue;
          }
          const suma = saldos.reduce<number>((t, x) => t + (x ?? 0), 0);
          if (Math.abs(suma - valor) >= 1) {
            refs.forEach((r) => { if (!saldoDesconocido.has(r.llave)) saldoDesconocido.set(r.llave, doc); });
            excepcion(`Abona ${refs.length} facturas (${listado}): suman ${fmtCOP(suma)} y el recibo es de ${fmtCOP(valor)} `
              + `(diferencia ${fmtCOP(valor - suma)}). Es un abono parcial o hay abonos anteriores: no se reparte automáticamente.`);
            continue;
          }
          refs.forEach((r, i) => abonado.set(r.llave, (abonado.get(r.llave) || 0) + saldos[i]!));
          abonos = refs.map((r, i) => ({ abonaA: abonaDe(r), valor: saldos[i]! })).filter((a) => Math.round(a.valor) !== 0);
          base.avisos.push(`Abona ${abonos.length} facturas: ` + abonos.map((a) => `${a.abonaA} ${fmtCOP(a.valor)}`).join(', '));
        }
      }
      const abonaA = abonos.map((a) => a.abonaA).join(', ');
      // El documento va en el concepto con el prefijo de World Office, como lo registra contabilidad
      // («PAGO DEUDA RCLA-2247»): deja rastro en WO y permite detectar duplicados.
      const docWO = base.numero !== null ? `${base.prefijoWO}-${base.numero}` : doc;
      const concepto = `${esAnticipo ? WO_CONFIG.conceptoReciboAnticipo : WO_CONFIG.conceptoReciboDeuda} ${docWO}`;
      // DÉBITO: el total del recibo, en UN solo movimiento por forma de pago (cada forma tiene su cuenta
      // de caja o banco). Con una sola forma de pago es un único débito por el total, aunque abone a varias facturas.
      const porForma = new Map<string, number>();
      filas.forEach((f) => {
        const fc = normalizarFormaPago(f.formaPago);
        porForma.set(fc, (porForma.get(fc) || 0) + (Number(f.valor) || 0));
      });
      const asientos: Asiento[] = [...porForma].filter(([, v]) => Math.round(v) !== 0)
        .map(([fc, v]) => ({ naturaleza: 'D', cuenta: WO_CONFIG.cuentaDebitoPorForma[fc], valor: v, forma: fc }));
      const sinFormaContable = [...new Set(asientos.filter((a) => a.forma && !WO_CONFIG.formaPagoContable[a.forma]).map((a) => a.forma!))];
      if (sinFormaContable.length) base.avisos.push(`Falta definir la forma de pago contable de ${sinFormaContable.join(', ')} (WO_CONFIG.formaPagoContable): la plantilla de recibos la exige`);
      // CRÉDITOS: uno por factura abonada (deuda) o uno al anticipo.
      const cuentaCredito = esAnticipo ? WO_CONFIG.cuentaCreditoAnticipo : WO_CONFIG.cuentaCreditoDeuda;
      if (esAnticipo) asientos.push({ naturaleza: 'C', cuenta: cuentaCredito, valor });
      else abonos.forEach((a) => asientos.push({ naturaleza: 'C', cuenta: cuentaCredito, valor: a.valor, abonaA: a.abonaA }));
      // Cuadre del recibo antes de dejarlo pasar a la plantilla: débitos = créditos.
      const tD = asientos.filter((a) => a.naturaleza === 'D').reduce((t, a) => t + a.valor, 0);
      const tC = asientos.filter((a) => a.naturaleza === 'C').reduce((t, a) => t + a.valor, 0);
      if (Math.abs(tD - tC) >= 1) { excepcion(`Débitos ${fmtCOP(tD)} ≠ créditos ${fmtCOP(tC)} (diferencia ${fmtCOP(tD - tC)}): no se genera para no descuadrar World Office`); continue; }
      const envioAPI = esAnticipo || WO_CONFIG.recibosDeudaPorAPI;
      if (!envioAPI) base.avisos.push(`Abono a ${abonaA}: va en la plantilla Excel (cruce «Abona A»), no por la API`);
      recibos.push({ ...base, envioAPI, tipo: 'RC', clase: esAnticipo ? 'ANTICIPO' : 'PAGO DE DEUDA', concepto, centroCosto, abonaA, asientos });
      continue;
    }

    excluir('Prefijo «' + pre + '» no se carga en World Office (cartera de entidad u otro documento)');
  }

  const orden = (a: { fechaRegistro: string; orden: number }, b: { fechaRegistro: string; orden: number }) =>
    a.fechaRegistro === b.fechaRegistro ? a.orden - b.orden : a.fechaRegistro < b.fechaRegistro ? -1 : 1;
  facturas.sort(orden); recibos.sort(orden);

  const out: PreparacionWO = { facturas, recibos, excluidos, excepciones, montajeManual: [], totalCaja, movimientos: caja.length, controles: [], porEmpresaForma: {} };
  // Lo que no entró en ninguna plantilla se organiza para montarlo a mano (después de saber qué sí entró).
  out.montajeManual = movimientosMontajeManual(caja, out);
  out.controles = controles(out);
  return out;
}

/** Controles de revisoría fiscal (paso 4 del PROMPT institucional). Muta p.porEmpresaForma, igual que el original. */
export function controles(p: PreparacionWO): ControlRevisoria[] {
  const suma = <T,>(arr: T[], f: (x: T) => number) => arr.reduce((s, x) => s + f(x), 0);
  const c: ControlRevisoria[] = [];
  const vF = suma(p.facturas, (x) => x.valor);
  const vMov = suma(p.facturas, (x) => x.cantidad * x.valorUnitario);
  const vPag = suma(p.facturas, (x) => suma(x.pagos, (y) => y.valor));
  c.push({
    control: 'Integridad: encabezados = movimientos = detalles de pago', ok: true,
    detalle: `${p.facturas.length} facturas → ${p.facturas.length} encabezados, ${p.facturas.length} movimientos, ${suma(p.facturas, (x) => x.pagos.length)} pagos`,
  });
  c.push({
    control: 'Cuadre de valores de facturas', ok: Math.abs(vF - vMov) < 1 && Math.abs(vF - vPag) < 1,
    detalle: `reporte ${fmtCOP(vF)} · movimientos ${fmtCOP(vMov)} · detalles de pago ${fmtCOP(vPag)}`,
  });
  const vR = suma(p.recibos, (x) => x.valor);
  const desc = p.recibos.filter((r) => Math.abs(
    suma(r.asientos.filter((a) => a.naturaleza === 'D'), (a) => a.valor) - suma(r.asientos.filter((a) => a.naturaleza === 'C'), (a) => a.valor),
  ) >= 1);
  c.push({
    control: 'Recibos: débitos = créditos', ok: !desc.length,
    detalle: desc.length ? 'Descuadrados: ' + desc.map((r) => r.documento).join(', ') : `${p.recibos.length} recibos por ${fmtCOP(vR)}`,
  });
  // Abonos a deuda: UN crédito por factura abonada (con su «Abona A», sin repetir) y un débito por forma de pago.
  const deuda = p.recibos.filter((r) => r.clase === 'PAGO DE DEUDA');
  const malRepartidos = deuda.filter((r) => {
    const cr = r.asientos.filter((a) => a.naturaleza === 'C');
    const db = r.asientos.filter((a) => a.naturaleza === 'D');
    const refs = cr.map((a) => a.abonaA || '');
    return !cr.length || refs.some((x) => !x) || new Set(refs).size !== refs.length || new Set(db.map((a) => a.forma)).size !== db.length;
  });
  const varias = deuda.filter((r) => r.asientos.filter((a) => a.naturaleza === 'C').length > 1);
  c.push({
    control: 'Abonos a deuda: un crédito por factura abonada', ok: !malRepartidos.length,
    detalle: malRepartidos.length ? 'Revisar: ' + malRepartidos.map((r) => r.documento).join(', ')
      : `${deuda.length} recibos de abono · ${varias.length} reparten el pago entre varias facturas`,
  });
  const vX = suma(p.excluidos, (x) => x.valor), vE = suma(p.excepciones, (x) => x.valor);
  c.push({
    control: 'Total caja = facturas + recibos + excluidos + excepciones', ok: Math.abs(p.totalCaja - (vF + vR + vX + vE)) < 1,
    detalle: `${fmtCOP(p.totalCaja)} = ${fmtCOP(vF)} + ${fmtCOP(vR)} + ${fmtCOP(vX)} + ${fmtCOP(vE)}`,
  });
  // Consecutivos por prefijo sobre todos los documentos del reporte.
  const todos = [...p.facturas, ...p.recibos, ...p.excluidos, ...p.excepciones];
  const porPre: Record<string, number[]> = {};
  todos.forEach((d) => { if (d.numero !== null) (porPre[d.prefijo] = porPre[d.prefijo] || []).push(d.numero); });
  const huecos: string[] = [];
  Object.entries(porPre).forEach(([pre, nums]) => {
    nums.sort((a, b) => a - b);
    for (let i = 1; i < nums.length; i++) {
      if (nums[i] === nums[i - 1]) huecos.push(`${pre}-${nums[i]} duplicado`);
      else if (nums[i] - nums[i - 1] > 1) huecos.push(nums[i] - nums[i - 1] === 2 ? `${pre}-${nums[i - 1] + 1}` : `${pre}-${nums[i - 1] + 1} a ${pre}-${nums[i] - 1}`);
    }
  });
  c.push({ control: 'Consecutivos por prefijo sin saltos ni duplicados', ok: !huecos.length, detalle: huecos.length ? 'Faltan / revisar: ' + huecos.join(', ') : 'Sin saltos' });
  const mm = p.montajeManual || [];
  c.push({
    control: 'Montaje manual en World Office', ok: !mm.length,
    detalle: mm.length ? `${mm.length} movimiento(s) de ${p.excepciones.length} documento(s) por ${fmtCOP(vE)}: descarga el Excel de montaje manual`
      : 'Ninguno: todo quedó en las plantillas automáticas',
  });
  // Cada movimiento del reporte queda en UN solo lugar: FV, RC, montaje manual o «no se carga».
  const lugar = new Map<number, number>();
  [...p.facturas, ...p.recibos, ...p.excluidos].forEach((d) => (d.filasOrigen || []).forEach((i) => lugar.set(i, (lugar.get(i) || 0) + 1)));
  mm.forEach((x) => [x.fila, ...(x.filasEnCero || [])].forEach((i) => lugar.set(i, (lugar.get(i) || 0) + 1)));
  const repetidos = [...lugar].filter(([, n]) => n > 1).length;
  const sinLugar = p.movimientos - [...lugar].filter(([i]) => i < p.movimientos).length;
  c.push({
    control: 'Cada movimiento en un solo lugar (FV, RC, montaje manual o no se carga)', ok: !repetidos && !sinLugar,
    detalle: !repetidos && !sinLugar ? `${p.movimientos} movimientos: ninguno repetido ni perdido` : `${repetidos} repetido(s) · ${sinLugar} sin lugar`,
  });
  const anuladas = [...p.facturas.filter((f) => f.anulado), ...p.recibos.filter((r) => r.anulado)];
  c.push({ control: 'Anulados (se crean y se anulan en WO)', ok: true, detalle: anuladas.length ? anuladas.map((a) => `${a.documento} ${fmtCOP(a.valor)}`).join(', ') : 'Ninguno' });
  // Cuadre por empresa y forma de pago.
  p.porEmpresaForma = {};
  p.facturas.forEach((f) => f.pagos.forEach((pg) => {
    const k = f.empresaKey + ' · ' + String(pg.origen || '').trim().toUpperCase();
    p.porEmpresaForma[k] = (p.porEmpresaForma[k] || 0) + pg.valor;
  }));
  return c;
}
