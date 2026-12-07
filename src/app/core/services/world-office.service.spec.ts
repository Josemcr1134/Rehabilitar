import { TestBed } from '@angular/core/testing';
import { esSinRegistros, fechaLocal, llaveDocumento, operacionDe, respuestaWO, sinConfirmacion, WoApiError, WorldOfficeService } from './world-office.service';

const SS_CLAVE = 'rehabilitar_wo_clave_v1';
type Llamada = { url: string; init: RequestInit };
let llamadas: Llamada[] = [];

function mockFetch(status = 200, cuerpo: unknown = { data: [] }): void {
  llamadas = [];
  (globalThis as any).fetch = async (url: string, init: RequestInit) => {
    llamadas.push({ url, init });
    return { ok: status < 400, status, statusText: String(status), text: async () => JSON.stringify(cuerpo) };
  };
}

describe('WorldOfficeService — backend /api/worldoffice (sin token en el navegador)', () => {
  beforeEach(() => {
    sessionStorage.removeItem(SS_CLAVE);
    localStorage.clear();
    TestBed.configureTestingModule({});
  });

  it('habla solo con /api/worldoffice y nunca envía un token de World Office', async () => {
    mockFetch();
    const wo = TestBed.inject(WorldOfficeService);
    const r = await wo.conectar('clave-app');
    expect(r.ok).toBe(true);
    expect(llamadas.length).toBeGreaterThan(0);
    for (const l of llamadas) {
      expect(l.url.startsWith('/api/worldoffice')).toBe(true);
      const headers = l.init.headers as Record<string, string>;
      expect(headers['Authorization']).toBeUndefined();
      expect(headers['x-rehabilitar-clave']).toBe('clave-app');
    }
    const primera = JSON.parse(String(llamadas[0].init.body));
    expect(primera.accion).toBe('consultar');
  });

  it('recuerda la clave de la app solo en sessionStorage (no en localStorage)', async () => {
    mockFetch();
    const wo = TestBed.inject(WorldOfficeService);
    await wo.conectar('clave-app');
    expect(sessionStorage.getItem(SS_CLAVE)).toBe('clave-app');
    expect(JSON.stringify(localStorage)).not.toContain('clave-app');

    TestBed.resetTestingModule();
    TestBed.configureTestingModule({});
    expect(TestBed.inject(WorldOfficeService).claveApp()).toBe('clave-app');
  });

  it('borra la clave si el servidor responde 401', async () => {
    mockFetch();
    const wo = TestBed.inject(WorldOfficeService);
    await wo.conectar('clave-vieja');
    mockFetch(401, { error: 'Clave incorrecta' });
    const r = await wo.conectar('clave-vieja');
    expect(r.ok).toBe(false);
    expect(sessionStorage.getItem(SS_CLAVE)).toBeNull();
    expect(wo.cat()).toBeNull();
  });

  it('cerrarSesion() olvida la clave y resetea el estado en memoria', async () => {
    mockFetch();
    const wo = TestBed.inject(WorldOfficeService);
    await wo.conectar('clave-app');
    expect(wo.cat()).not.toBeNull();
    wo.cerrarSesion();
    expect(sessionStorage.getItem(SS_CLAVE)).toBeNull();
    expect(wo.claveApp()).toBe('');
    expect(wo.cat()).toBeNull();
  });
});

describe('WorldOfficeService — pacientes nuevos', () => {
  beforeEach(() => {
    sessionStorage.removeItem(SS_CLAVE);
    TestBed.configureTestingModule({});
  });

  it('detecta los clientes que no existen como tercero en World Office', async () => {
    llamadas = [];
    (globalThis as any).fetch = async (url: string, init: RequestInit) => {
      llamadas.push({ url, init });
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      if (body.ruta === '/terceros/111') return { ok: true, status: 200, text: async () => JSON.stringify({ success: true, data: { identificacion: '111' } }) };
      // API V2: «no existe» = 422 con código 1045.
      if (String(body.ruta || '').startsWith('/terceros/')) return { ok: false, status: 422, statusText: '422', text: async () => JSON.stringify({ error: '[1045] No existe', woStatus: 422, wo: { success: false, code: '1045', message: 'No existe' } }) };
      return { ok: true, status: 200, text: async () => JSON.stringify({ data: [] }) };
    };
    const wo = TestBed.inject(WorldOfficeService);
    await wo.conectar('clave-app');
    const docs = [
      { documento: 'R-1', cliente: '111', nombre: 'ANA MARIA PEREZ GOMEZ', tipo: 'FV' },
      { documento: 'R-2', cliente: '222', nombre: 'LUIS ALBERTO ROJAS DIAZ', tipo: 'FV' },
      { documento: 'ANTR-3', cliente: '222', nombre: 'LUIS ALBERTO ROJAS DIAZ', tipo: 'RC' },
    ] as any[];
    const nuevos = await wo.detectarPacientesNuevos(docs);
    expect(nuevos.map((t) => [t.identificacion, t.documentos])).toEqual([['222', ['R-2', 'ANTR-3']]]);
    expect(wo.pacientesNuevos()!.length).toBe(1);
    // Ninguna llamada va directo a World Office ni lleva el token.
    expect(llamadas.every((l) => String(l.url).startsWith('/api/worldoffice') || String(l.url).startsWith('plantillas-wo/'))).toBe(true);
  });
});

describe('WorldOfficeService — respuesta «NO HAY REGISTROS» de World Office', () => {
  it('la reconoce como «no existe» y nunca confunde errores de clave o servidor', () => {
    expect(esSinRegistros(new WoApiError('NO HAY REGISTROS PARA LA PETICION REALIZADA', 400))).toBe(true);
    expect(esSinRegistros(new WoApiError('Error', 500, { userMessage: 'No hay registros para la petición realizada' }))).toBe(true);
    expect(esSinRegistros(new WoApiError('NO HAY REGISTROS', 401))).toBe(false);
    expect(esSinRegistros(new WoApiError('Timeout', 504))).toBe(false);
    expect(esSinRegistros(new Error('NO HAY REGISTROS'))).toBe(false);
    // API V2: 422 con código 1045 = no existe.
    expect(esSinRegistros(new WoApiError('[1045] No existe', 422, { woStatus: 422, wo: { code: '1045' } }))).toBe(true);
    expect(esSinRegistros(new WoApiError('[592] tercero', 422, { woStatus: 422, wo: { code: '592' } }))).toBe(false);
  });

  it('simular no se detiene cuando la búsqueda de duplicados no encuentra nada', async () => {
    sessionStorage.removeItem(SS_CLAVE);
    TestBed.configureTestingModule({});
    (globalThis as any).fetch = async (_url: string, init: RequestInit) => {
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      if (String(body.ruta || '').startsWith('/documentos-venta')) {
        return { ok: false, status: 422, statusText: '422', text: async () => JSON.stringify({ error: '[1045] No existe', woStatus: 422, wo: { code: '1045' } }) };
      }
      return { ok: true, status: 200, text: async () => JSON.stringify({ data: [] }) };
    };
    const wo = TestBed.inject(WorldOfficeService);
    await wo.conectar('clave-app');
    const yaExiste = (wo as any).yaExiste.bind(wo);
    await expect(yaExiste({ tipo: 'FV', numero: 1, prefijoWO: 'R', prefijo: 'R', empresa: 'X', documento: 'R-1' })).resolves.toBeNull();
  });
});

/** Respuestas de la API V2 que usan varias pruebas (a través de /api/worldoffice). */
function mockV2(opciones: { existe?: (id: string) => boolean; enviar?: (b: any) => unknown } = {}) {
  llamadas = [];
  const existe = opciones.existe || (() => true);
  (globalThis as any).fetch = async (url: string, init: RequestInit) => {
    llamadas.push({ url, init });
    const b = init?.body ? JSON.parse(String(init.body)) : {};
    const ruta = String(b.ruta || '');
    const [r, q] = ruta.split('?');
    const params = new URLSearchParams(q || '');
    const ok = (data: unknown) => ({ ok: true, status: 200, text: async () => JSON.stringify({ success: true, data }) });
    const pagina = (content: unknown[]) => ok({ content, pagina: 0, tamanoPagina: 100, ultima: true });
    const noExiste = { ok: false, status: 422, statusText: '422', text: async () => JSON.stringify({ error: '[1045] No existe', woStatus: 422, wo: { success: false, code: '1045' } }) };
    if (b.accion === 'enviar') {
      const res = opciones.enviar ? opciones.enviar(b) : { empresa: 'CTI', tipoDocumento: 'NC', prefijo: 'APL', numero: 406, estado: 'SUCCESS' };
      if (res instanceof Error) throw res;
      return { ok: true, status: 200, text: async () => JSON.stringify({ success: true, data: res }) };
    }
    if (b.accion === 'claves') return { ok: true, status: 200, text: async () => JSON.stringify({ persistente: false, registros: {} }) };
    if (r === '/global/empresas') return pagina([{ nombre: 'CENTRO DE TERAPIAS INTEGRADAS REHABILITAR S.A.S', prefijo: 'CTI', identificacion: '900431402' }, { nombre: 'EMP', prefijo: 'EMP' }]);
    if (r === '/global/prefijos-documento') {
      const t = params.get('codigoDocumento');
      return pagina(t === 'NC' ? [{ nombre: 'APL' }] : t === 'FV' ? [{ nombre: 'R' }] : t === 'RC' ? [{ nombre: 'ANTR' }] : []);
    }
    if (r === '/global/formas-pago') return pagina([{ codigo: 'EF', nombre: 'Efectivo' }]);
    if (r === '/global/monedas') return pagina([{ codigo: 'COP', nombre: 'Peso colombiano' }]);
    if (r === '/global/bodegas') return pagina([{ codigo: '01', nombre: 'Principal' }]);
    if (r === '/global/centros-costo') return pagina([{ codigo: 'CC6', nombre: 'Sura Póliza' }, { codigo: 'CC7', nombre: 'Particulares' }]);
    if (r.startsWith('/documentos-contables/cuentas-contables/')) {
      return pagina(['42559905', '13990501', '11050503', '28051501'].map((codigo) => ({ codigo, nombre: 'Cuenta ' + codigo, senManejaCentroCosto: false })));
    }
    if (r.startsWith('/terceros/')) { const id = r.split('/').pop()!; return existe(id) ? ok({ identificacion: id }) : noExiste; }
    if (r.startsWith('/inventarios/')) return ok({ codigo: r.split('/').pop(), unidadMedida: { codigo: 'UND' } });
    if (r === '/documentos-contables' || r === '/documentos-venta') return pagina([]);
    return pagina([]);
  };
}
const cuerpos = (accion: string) => llamadas.map((l) => JSON.parse(String(l.init.body || '{}'))).filter((b) => b.accion === accion);

describe('WorldOfficeService — notas contables (NC) por API V2', () => {
  const lineas = (t: string) => [
    { cuenta: '42559905', concepto: 'ANA - FISIOTERAPIA - ASUME PACIENTE', tercero: t, debito: null, credito: 23100, centroCosto: 'Sura Póliza' },
    { cuenta: '13990501', concepto: 'ANA - FISIOTERAPIA - ASUME PACIENTE', tercero: t, debito: 23100, credito: null, centroCosto: 'Sura Póliza' },
  ];
  const nota = (t = '111') => ({
    empresa: 'CENTRO DE TERAPIAS INTEGRADAS REHABILITAR S.A.S', prefijo: 'APL', numero: 406, fecha: '2026-10-01', tercero: '900431402',
    concepto: 'ASUME PACIENTE', verificado: 'NO' as const, anulado: 'NO' as const, lineas: lineas(t),
  });

  beforeEach(() => { sessionStorage.removeItem(SS_CLAVE); TestBed.configureTestingModule({}); });

  it('arma el documento NC de la V2 (por códigos) cuando todas las líneas son del tercero del encabezado', async () => {
    mockV2();
    const wo = TestBed.inject(WorldOfficeService);
    await wo.conectar('clave-app');
    const r = await wo.armarNota(nota('900431402') as any, true);
    expect(r.payload).toEqual({
      tipoDocumento: 'NC', fecha: '2026-10-01', empresa: 'CTI', prefijo: 'APL', terceroExterno: '900431402', concepto: 'ASUME PACIENTE',
      renglones: [
        { cuentaContable: '42559905', concepto: 'ANA - FISIOTERAPIA - ASUME PACIENTE', valorDebito: 0, valorCredito: 23100, fechaVencimiento: '2026-10-01', centroCostos: 'CC6' },
        { cuentaContable: '13990501', concepto: 'ANA - FISIOTERAPIA - ASUME PACIENTE', valorDebito: 23100, valorCredito: 0, fechaVencimiento: '2026-10-01', centroCostos: 'CC6' },
      ],
    });
    const s = await wo.enviarNotas(true, [nota('900431402') as any], { conservarNumero: true, verificarDuplicados: true });
    expect(s.ok).toBe(1);
    expect(wo.logNotas()[0].estado).toBe('SIMULADO');
    expect(cuerpos('enviar').length).toBe(0);
  });

  it('una nota con un paciente distinto en cada línea queda «SOLO PLANTILLA» (la V2 no tiene tercero por renglón)', async () => {
    mockV2();
    const wo = TestBed.inject(WorldOfficeService);
    await wo.conectar('clave-app');
    await wo.enviarNotas(false, [nota('111') as any], { conservarNumero: true, verificarDuplicados: true });
    expect(wo.logNotas()[0].estado).toBe('SOLO PLANTILLA');
    expect(wo.logNotas()[0].detalle).toContain('plantilla');
    expect(cuerpos('enviar').length).toBe(0);
  });

  it('si el tercero del encabezado no existe la nota queda «FALTA EN WO» y no se envía', async () => {
    mockV2({ existe: (id) => id !== '900431402' });
    const wo = TestBed.inject(WorldOfficeService);
    await wo.conectar('clave-app');
    await wo.enviarNotas(false, [nota('900431402') as any], { conservarNumero: true, verificarDuplicados: true });
    expect(wo.logNotas()[0].estado).toBe('FALTA EN WO');
    expect(wo.logNotas()[0].detalle).toContain('900431402');
    expect(cuerpos('enviar').length).toBe(0);
  });

  it('crea la nota en POST /documentos-contables y guarda la llave V2', async () => {
    mockV2();
    const wo = TestBed.inject(WorldOfficeService);
    await wo.conectar('clave-app');
    await wo.enviarNotas(false, [nota('900431402') as any], { conservarNumero: true, verificarDuplicados: true });
    const env = cuerpos('enviar');
    expect(env.map((b) => [b.metodo, b.ruta])).toEqual([['POST', '/documentos-contables']]);
    expect(wo.logNotas()[0].estado).toBe('CREADO');
    expect(wo.logNotas()[0].idWO).toBe('CTI/NC/APL/406');
    // La búsqueda de duplicados usó el listado V2 por prefijo y número.
    expect(cuerpos('consultar').some((b) => b.ruta === '/documentos-contables?tipoDocumento=NC&prefijo=APL&numero=406&tamanoPagina=50&ordenarPor=id&orden=DESC')).toBe(true);
  });
});

describe('WorldOfficeService — facturas y recibos por API V2', () => {
  beforeEach(() => { sessionStorage.removeItem(SS_CLAVE); TestBed.configureTestingModule({}); });
  const factura: any = { tipo: 'FV', empresa: 'EMP', prefijoWO: 'R', prefijo: 'R', numero: 16805, documento: 'R-16805', formaPagoWO: 'Efectivo', centroCosto: 'Particulares',
    cliente: '111', producto: '01', fecha: '2026-10-20', concepto: 'PAGO DEL DÍA', cantidad: 1, valorUnitario: 70000, valor: 70000,
    clave: 'EMP|R-16805', envioAPI: true, avisos: [], anulado: false };

  it('arma la factura con códigos y el documento de Medifolios en el concepto; nunca pide el envío a la DIAN', async () => {
    mockV2();
    const wo = TestBed.inject(WorldOfficeService);
    await wo.conectar('clave-app');
    const completo = (await wo.armarFactura(factura, true)).payload;
    expect(completo).toEqual({
      fecha: '2026-10-20', tipoDocumento: 'FV', empresa: 'EMP', prefijo: 'R', cliente: { identificacion: '111' }, vendedor: '32783738',
      formaPago: 'EF', moneda: 'COP', trm: 1, concepto: 'PAGO DEL DÍA R-16805',
      renglones: [{ inventario: '01', unidadMedida: 'UND', bodega: '01', cantidad: 1, valorUnitario: 70000, centroCostos: 'CC7', concepto: 'PAGO DEL DÍA', descuento: 0 }],
    });
    expect(completo.senEnviarDian).toBeUndefined();
    expect(completo.numero).toBeUndefined(); // la V2 no permite fijar el número
    const basico = (await wo.armarFactura(factura, true, true)).payload;
    expect(basico.moneda).toBeUndefined();
    expect(basico.renglones[0]).toEqual({ inventario: '01', unidadMedida: 'UND', bodega: '01', cantidad: 1, valorUnitario: 70000, centroCostos: 'CC7' });
  });

  it('arma el recibo de caja con códigos de cuenta y sin forma de pago en los renglones', async () => {
    mockV2();
    const wo = TestBed.inject(WorldOfficeService);
    await wo.conectar('clave-app');
    const rc: any = { tipo: 'RC', empresa: 'EMP', prefijoWO: 'ANTR', cliente: '111', fecha: '2026-10-20', concepto: 'ANTICIPO ANTR-1995', centroCosto: 'Particulares',
      asientos: [{ naturaleza: 'D', cuenta: '11050503', valor: 50000, forma: 'EFECTIVO' }, { naturaleza: 'C', cuenta: '28051501', valor: 50000 }] };
    expect((await wo.armarRecibo(rc)).payload).toEqual({
      tipoDocumento: 'RC', fecha: '2026-10-20', empresa: 'EMP', prefijo: 'ANTR', terceroExterno: '111', concepto: 'ANTICIPO ANTR-1995',
      renglones: [
        { cuentaContable: '11050503', concepto: 'ANTICIPO ANTR-1995', valorDebito: 50000, valorCredito: 0, fechaVencimiento: '2026-10-20', centroCostos: 'CC7' },
        { cuentaContable: '28051501', concepto: 'ANTICIPO ANTR-1995', valorDebito: 0, valorCredito: 50000, fechaVencimiento: '2026-10-20', centroCostos: 'CC7' },
      ],
    });
  });

  it('crea la factura, contabiliza solo si World Office no lo hizo y anula con la llave V2', async () => {
    mockV2({ enviar: (b) => (b.ruta === '/documentos-venta'
      ? { empresa: 'EMP', tipoDocumento: 'FV', prefijo: 'R', numero: 501, estado: 'SUCCESS', contabilizacion: { senContabilizado: false, codigo: null, mensaje: null } }
      : {}) });
    const wo = TestBed.inject(WorldOfficeService);
    await wo.conectar('clave-app');
    const r = await wo.enviar(false, [{ ...factura, anulado: true }], { conservarNumero: true, contabilizar: true, verificarDuplicados: true });
    expect(r.ok).toBe(1);
    expect(cuerpos('enviar').map((b) => b.ruta)).toEqual(['/documentos-venta', '/documentos-venta/EMP/FV/R/501/contabilizar', '/documentos-venta/EMP/FV/R/501/anular']);
    expect(wo.log()[0].idWO).toBe('EMP/FV/R/501');
    expect(wo.log()[0].detalle).toContain('R-501');
  });

  it('no vuelve a contabilizar una factura que World Office ya contabilizó al crearla', async () => {
    mockV2({ enviar: () => ({ empresa: 'EMP', tipoDocumento: 'FV', prefijo: 'R', numero: 502, estado: 'SUCCESS', contabilizacion: { senContabilizado: true } }) });
    const wo = TestBed.inject(WorldOfficeService);
    await wo.conectar('clave-app');
    await wo.enviar(false, [factura], { conservarNumero: false, contabilizar: true, verificarDuplicados: false });
    expect(cuerpos('enviar').map((b) => b.ruta)).toEqual(['/documentos-venta']);
    expect(wo.log()[0].estado).toBe('CREADO');
  });

  it('detecta como duplicada la factura que ya tiene el documento de Medifolios en el concepto', async () => {
    mockV2();
    const base = (globalThis as any).fetch;
    (globalThis as any).fetch = async (url: string, init: RequestInit) => {
      const b = init?.body ? JSON.parse(String(init.body)) : {};
      if (String(b.ruta || '').startsWith('/documentos-venta?')) {
        return { ok: true, status: 200, text: async () => JSON.stringify({ success: true, data: { content: [{ empresa: 'EMP', tipoDocumento: 'FV', prefijo: 'R', numero: 77, concepto: 'PAGO DEL DÍA R-16805' }], ultima: true } }) };
      }
      return base(url, init);
    };
    const wo = TestBed.inject(WorldOfficeService);
    await wo.conectar('clave-app');
    await wo.enviar(false, [factura], { conservarNumero: false, contabilizar: false, verificarDuplicados: true });
    expect(wo.log()[0].estado).toBe('YA EXISTE');
    expect(wo.log()[0].idWO).toBe('EMP/FV/R/77');
    expect(cuerpos('enviar').length).toBe(0);
  });

  it('distingue la clave de la app incorrecta del token rechazado por World Office', async () => {
    mockFetch(401, { error: 'Unauthorized', woStatus: 401, wo: null });
    const wo = TestBed.inject(WorldOfficeService);
    expect((await wo.conectar('clave-app')).mensaje).toContain('World Office rechazó el token');
    mockFetch(401, { error: 'Clave de acceso de la aplicación inválida.' });
    expect((await wo.conectar('otra')).mensaje).toContain('Clave de acceso de la aplicación incorrecta');
  });

  it('llave V2 e historial', () => {
    expect(llaveDocumento({ empresa: 'EMP', tipoDocumento: 'RC', prefijo: null, numero: 3 })).toBe('EMP/RC/-/3');
    expect(llaveDocumento({ empresa: 'EMP' })).toBe('');
    expect(operacionDe('/documentos-venta')).toBe('Crear factura');
    expect(operacionDe('/documentos/crearDocumentoVenta')).toBe('Crear factura');
    expect(operacionDe('/documentos-contables')).toBe('Crear recibo / nota');
  });
});

describe('WorldOfficeService — detalle de errores de World Office', () => {
  it('agrega la respuesta completa de World Office cuando el mensaje es solo un código', () => {
    const e = new WoApiError('ERROR: 003', 400, { error: 'ERROR: 003', woStatus: 400, wo: { userMessage: 'ERROR: 003', developerMessage: 'Numero fuera de la resolucion' } });
    expect(respuestaWO(e)).toContain('Numero fuera de la resolucion');
    expect(respuestaWO(new Error('x'))).toBe('');
  });
  it('muestra la fecha del historial en hora local', () => {
    expect(fechaLocal('no-es-fecha')).toBe('no-es-fecha');
    expect(fechaLocal('2026-10-21T00:08:00.000Z')).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
  });
});

describe('WorldOfficeService — envío sin confirmación', () => {
  it('distingue «pendiente de confirmar» (sin respuesta) de un error real de World Office', () => {
    expect(sinConfirmacion(new TypeError('Failed to fetch'))).toBe(true);
    expect(sinConfirmacion(new WoApiError('Sin respuesta', 504))).toBe(true);
    expect(sinConfirmacion(new WoApiError('ERROR: 003', 500))).toBe(false);
    expect(sinConfirmacion(new WoApiError('Ya fue enviado', 409))).toBe(false);
  });

  it('si la creación no tiene respuesta, la bitácora queda «PENDIENTE DE CONFIRMAR» y no «ERROR»', async () => {
    sessionStorage.removeItem(SS_CLAVE);
    TestBed.configureTestingModule({});
    mockV2({ enviar: () => new TypeError('Failed to fetch') });
    const wo = TestBed.inject(WorldOfficeService);
    await wo.conectar('clave-app');
    const nota: any = { empresa: 'CENTRO DE TERAPIAS INTEGRADAS REHABILITAR S.A.S', prefijo: 'APL', numero: 406, fecha: '2026-10-01', tercero: '900431402', concepto: 'ASUME PACIENTE',
      verificado: 'NO', anulado: 'NO', lineas: [
        { cuenta: '42559905', concepto: 'X', tercero: '900431402', debito: null, credito: 100, centroCosto: 'Sura Póliza' },
        { cuenta: '13990501', concepto: 'X', tercero: '900431402', debito: 100, credito: null, centroCosto: 'Sura Póliza' }] };
    await wo.enviarNotas(false, [nota], { conservarNumero: true, verificarDuplicados: true });
    expect(wo.logNotas()[0].estado).toBe('PENDIENTE DE CONFIRMAR');
  });
});
