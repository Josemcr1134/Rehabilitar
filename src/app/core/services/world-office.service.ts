import { Injectable, signal } from '@angular/core';
import ExcelJS from 'exceljs';
import { normId } from '../utils/normalizacion.util';
import { encontrarArrayObjetos } from '../utils/json.util';
import { key } from '../utils/world-office.util';
import { descargar } from '../utils/descargar.util';
import { llenarPlantillaFactura, llenarPlantillaRecibo, RUTA_PLANTILLA_FACTURA, RUTA_PLANTILLA_RECIBO } from '../utils/world-office-plantillas.util';
import { generarExcelMontajeManual } from '../utils/world-office-montaje.util';
import {
  candidatosTerceros, completarCiudad, completarConCabecera, DocumentoConTercero, leerCiudades, llenarPlantillaTerceros, RUTA_PLANTILLA_TERCEROS, TerceroNuevo,
} from '../utils/world-office-terceros.util';
import { llenarPlantillaNotas, NotaContable, RUTA_PLANTILLA_NOTAS } from '../utils/world-office-notas.util';
import { AnulacionCabecera, ArchivoCabecera, ContactoPaciente, leerCabeceraFacturacion, unirContactos } from '../utils/cabecera-facturacion.util';
import {
  CatalogosWO, EntidadCatalogo, EstadoServidorWO, FacturaWO, FilaBitacora, OpcionesEnvio, PreparacionWO, ReciboWO, RegistroHistorialWO, WO_CONFIG,
} from '../models/world-office.model';

/** Error del backend /api/worldoffice (o de World Office a través de él): incluye el status HTTP y el JSON crudo. */
export class WoApiError extends Error {
  constructor(message: string, readonly status: number, readonly json: any = null, readonly duplicadoCheck = false) {
    super(message);
  }
}

type DocumentoWO = FacturaWO | ReciboWO;

/**
 * World Office responde con error (no con una lista vacía) cuando una búsqueda
 * no encuentra nada: «NO HAY REGISTROS PARA LA PETICION REALIZADA». Eso significa
 * «no existe», no una falla. Nunca se confunde con 401/403/503 (clave, token o servidor).
 */
export function esSinRegistros(e: unknown): boolean {
  if (!(e instanceof WoApiError) || [401, 403, 503].includes(e.status)) return false;
  // API V2: «no existe» es un 422 con el código 1045 (Consultar tercero / inventario / documento).
  const wo = e.json && typeof e.json === 'object' ? e.json.wo : null;
  if (wo && String(wo.code ?? '') === '1045') return true;
  const texto = (e.message || '') + ' ' + (e.json ? JSON.stringify(e.json) : '');
  return /NO HAY REGISTROS/i.test(texto) || /^\[1045\]/.test(e.message || '');
}

/** Llave V2 de un documento: empresa/tipo/prefijo/número (sin prefijo, «-»). Es lo que usan las rutas de contabilizar y anular. */
export function llaveDocumento(d: { empresa?: unknown; tipoDocumento?: unknown; prefijo?: unknown; numero?: unknown } | null | undefined): string {
  if (!d || d.numero === undefined || d.numero === null || !d.empresa || !d.tipoDocumento) return '';
  return [d.empresa, d.tipoDocumento, d.prefijo || '-', d.numero].map((x) => encodeURIComponent(String(x))).join('/');
}

/** Arma «?a=1&b=2» sin los valores vacíos. */
function query(params: Record<string, string | number | null | undefined>): string {
  const q = Object.entries(params).filter(([, v]) => v !== undefined && v !== null && v !== '')
    .map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`).join('&');
  return q ? '?' + q : '';
}

/**
 * El token de World Office YA NO pasa por el navegador: vive en la variable de
 * entorno WO_API_TOKEN del backend (api/worldoffice.js), que es quien habla con
 * la API V2 de World Office (apiplus.worldoffice.cloud). La página solo envía la clave de acceso de la app
 * (APP_ACCESS_KEY), que se guarda en sessionStorage: se olvida al cerrar la
 * pestaña o con «Cerrar sesión de World Office».
 */
const SS_CLAVE = 'rehabilitar_wo_clave_v1';
/** Historial de respaldo en este navegador cuando el servidor no tiene historial compartido (KV). No guarda secretos. */
const LS_HISTORIAL = 'rehabilitar_wo_historial_v1';

function leerClave(): string { try { return sessionStorage.getItem(SS_CLAVE) || ''; } catch { return ''; } }
function guardarClave(c: string): void { try { sessionStorage.setItem(SS_CLAVE, c); } catch { /* sin sessionStorage: se pide cada vez */ } }
function borrarClave(): void { try { sessionStorage.removeItem(SS_CLAVE); } catch { /* nada que borrar */ } }

/**
 * Cliente del backend /api/worldoffice + orquestador de
 * «preparar → plantillas → conectar → simular/enviar → historial».
 */
@Injectable({ providedIn: 'root' })
export class WorldOfficeService {
  readonly claveApp = signal(leerClave());
  readonly estadoServidor = signal<EstadoServidorWO | null>(null);
  readonly cat = signal<CatalogosWO | null>(null);
  readonly prep = signal<PreparacionWO | null>(null);
  readonly log = signal<FilaBitacora[]>([]);
  /** Bitácora del último envío de notas contables (separada de la de facturas y recibos). */
  readonly logNotas = signal<FilaBitacora[]>([]);
  readonly historial = signal<RegistroHistorialWO[]>([]);
  readonly historialPersistente = signal(false);
  /** Clientes de los documentos que NO existen como tercero en World Office (null = aún no se ha revisado). */
  readonly pacientesNuevos = signal<TerceroNuevo[] | null>(null);
  /** Ciudades válidas de World Office, leídas de la plantilla oficial de terceros. */
  readonly ciudadesWO = signal<string[]>([]);
  /**
   * Contactos (dirección, teléfono, correo) por identificación, leídos de la
   * «Cabecera de facturación» de Medifolios. Solo en memoria: son datos personales.
   */
  readonly contactosCabecera = signal<Map<string, ContactoPaciente>>(new Map());
  /** Anulaciones de la cabecera de facturación por documento («COPG-8123»): fecha, motivo y quién anuló. */
  readonly anulacionesCabecera = signal<Map<string, AnulacionCabecera>>(new Map());
  readonly archivosCabecera = signal<ArchivoCabecera[]>([]);
  private cache: { terceros: Record<string, EntidadCatalogo | null>; inventarios: Record<string, EntidadCatalogo | null>; cuentas: Record<string, EntidadCatalogo | null> } =
    { terceros: {}, inventarios: {}, cuentas: {} };
  /** Plan de cuentas usable en RC / NC (API V2: no hay consulta por código, se lee la lista una vez por tipo). */
  private cuentasPorTipo: Partial<Record<'RC' | 'NC', Promise<Record<string, EntidadCatalogo>>>> = {};

  // ---------------- BACKEND ----------------
  private async backend(cuerpo: unknown, metodoHttp: 'GET' | 'POST' = 'POST', query = ''): Promise<any> {
    const resp = await fetch(WO_CONFIG.apiBase + query, {
      method: metodoHttp,
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'x-rehabilitar-clave': this.claveApp() },
      body: metodoHttp === 'GET' ? undefined : JSON.stringify(cuerpo),
    });
    const raw = await resp.text();
    let json: any = null;
    try { json = JSON.parse(raw); } catch { /* respuesta no-JSON, se maneja abajo */ }
    if (!resp.ok) {
      const msg = (json && (json.error || json.userMessage || json.detail)) || raw.slice(0, 300) || resp.statusText;
      throw new WoApiError(msg, resp.status, json);
    }
    if (json === null) throw new WoApiError('El servidor no respondió JSON: ¿está desplegado api/worldoffice.js?', resp.status);
    return json;
  }
  /** Lecturas a World Office (catálogos, terceros, listados) a través del backend. En la API V2 todas son GET. */
  private woFetch(method: 'GET' | 'POST', ruta: string, body?: unknown): Promise<any> {
    return this.backend({ accion: 'consultar', metodo: method, ruta, cuerpo: body });
  }
  /** Escrituras a World Office (crear/contabilizar/anular). `clave` activa el control de duplicados y el historial del servidor. */
  private woEscribir(ruta: string, body: unknown, clave: string, meta: Record<string, unknown>): Promise<any> {
    return this.backend({ accion: 'enviar', metodo: 'POST', ruta, cuerpo: body, clave, meta });
  }

  async consultarEstado(): Promise<void> {
    try { this.estadoServidor.set(await this.backend(null, 'GET', '?accion=estado')); }
    catch { this.estadoServidor.set(null); }
  }

  private lista(json: any): unknown[] {
    if (!json) return [];
    const d = json.data !== undefined && json.data !== null ? json.data : json;
    if (Array.isArray(d)) return d;
    if (d && Array.isArray(d.content)) return d.content;
    return encontrarArrayObjetos(d) || [];
  }

  /** Recorre todas las páginas de un listado V2 (`data.content`, máx. 100 por página). */
  private async listarTodo(ruta: string, params: Record<string, string | number | null | undefined> = {}, maxPaginas = 50): Promise<any[]> {
    const tamanoPagina = 100; let pagina = 0, acumulado: any[] = [];
    while (pagina < maxPaginas) {
      let json: any;
      try {
        json = await this.woFetch('GET', ruta + query({ ...params, pagina, tamanoPagina }));
      } catch (e) {
        if (esSinRegistros(e)) break; // catálogo vacío
        throw e;
      }
      const arr = this.lista(json);
      acumulado = acumulado.concat(arr);
      const d = json && json.data;
      if (arr.length < tamanoPagina || (d && d.ultima === true)) break;
      pagina++;
    }
    return acumulado;
  }

  private async porRuta(cacheName: 'terceros' | 'inventarios' | 'cuentas', ruta: string): Promise<EntidadCatalogo | null> {
    const c = this.cache[cacheName];
    if (ruta in c) return c[ruta];
    try {
      const json = await this.woFetch('GET', ruta);
      const d = json && json.data !== undefined ? json.data : json;
      c[ruta] = Array.isArray(d) ? d[0] || null : d && Array.isArray(d.content) ? d.content[0] || null : d || null;
    } catch (e) {
      // V2: «no existe» = 422 con código 1045; 400 = identificación/código mal formado.
      if (esSinRegistros(e) || (e instanceof WoApiError && (e.status === 404 || e.status === 400))) c[ruta] = null; else throw e;
    }
    return c[ruta];
  }

  /** GET /terceros/{identificacion} (V2: solo encuentra terceros con rol cliente, proveedor o vendedor). */
  private tercero(ident: string) { return this.porRuta('terceros', '/terceros/' + encodeURIComponent(normId(ident))); }
  /** GET /inventarios/{codigo}. */
  private inventario(codigo: string) { return this.porRuta('inventarios', '/inventarios/' + encodeURIComponent(codigo)); }

  /**
   * Cuenta contable por código, del plan de cuentas usable en el tipo de documento (RC o NC).
   * La V2 no tiene «consultar cuenta por código»: se lee el listado completo una vez y se guarda.
   */
  private async cuenta(codigo: string, tipo: 'RC' | 'NC'): Promise<EntidadCatalogo | null> {
    if (!this.cuentasPorTipo[tipo]) {
      this.cuentasPorTipo[tipo] = this.listarTodo('/documentos-contables/cuentas-contables/' + tipo, { ordenarPor: 'codigo' }, 200)
        .then((arr) => { const m: Record<string, EntidadCatalogo> = {}; arr.forEach((c: any) => { if (c && c.codigo) m[String(c.codigo)] = c; }); return m; });
      this.cuentasPorTipo[tipo]!.catch(() => { delete this.cuentasPorTipo[tipo]; });
    }
    return (await this.cuentasPorTipo[tipo]!)[String(codigo).trim()] || null;
  }

  /**
   * Catálogos de la API V2. Cada uno se indexa por nombre (lo que usa la configuración de contabilidad)
   * y por código, y lo que se envía a World Office es el CÓDIGO (empresa = su prefijo, prefijo = su nombre).
   */
  async cargarCatalogos(): Promise<CatalogosWO> {
    const cat: CatalogosWO = { empresas: {}, prefijos: { FV: {}, RC: {}, NC: {} }, formasVenta: {}, formasContables: {}, monedas: {}, bodegas: {}, centros: {}, errores: [] };
    const intento = async (nombre: string, fn: () => Promise<void>) => {
      try { await fn(); } catch (e) {
        cat.errores.push(nombre + ': ' + (e instanceof Error ? e.message : String(e)));
        if (e instanceof WoApiError && (e.status === 401 || e.status === 503)) throw e;
      }
    };
    await intento('Empresas', async () => (await this.listarTodo('/global/empresas')).forEach((e: any) => { cat.empresas[key(e.nombre)] = e; }));
    for (const tipo of ['FV', 'RC', 'NC'] as const) {
      await intento('Prefijos ' + tipo, async () => (await this.listarTodo('/global/prefijos-documento', { codigoDocumento: tipo }))
        .forEach((p: any) => { cat.prefijos[tipo][key(p.nombre)] = p; }));
    }
    await intento('Formas de pago', async () => (await this.listarTodo('/global/formas-pago', { codigoDocumento: 'FV' })).forEach((f: any) => {
      cat.formasVenta[key(f.nombre)] = f; if (f.codigo) cat.formasVenta[key(f.codigo)] = cat.formasVenta[key(f.codigo)] || f;
    }));
    // En la V2 los renglones de RC y NC no llevan forma de pago: ya no se lee ese catálogo (formasContables queda vacío).
    await intento('Monedas', async () => (await this.listarTodo('/global/monedas')).forEach((m: any) => { cat.monedas[key(m.codigo)] = m; cat.monedas[key(m.nombre)] = m; }));
    await intento('Bodegas', async () => (await this.listarTodo('/global/bodegas')).forEach((b: any) => { cat.bodegas[key(b.nombre)] = b; if (b.codigo) cat.bodegas[key(b.codigo)] = cat.bodegas[key(b.codigo)] || b; }));
    await intento('Centros de costo', async () => (await this.listarTodo('/global/centros-costo')).forEach((c: any) => {
      cat.centros[key(c.nombre)] = c; if (c.codigo) cat.centros[key(c.codigo)] = cat.centros[key(c.codigo)] || c;
    }));
    return cat;
  }

  async conectar(clave: string): Promise<{ ok: boolean; mensaje: string }> {
    this.claveApp.set(clave.trim());
    if (!this.claveApp()) return { ok: false, mensaje: 'Escribe la clave de acceso de la aplicación.' };
    this.cache = { terceros: {}, inventarios: {}, cuentas: {} };
    this.cuentasPorTipo = {};
    try {
      const cat = await this.cargarCatalogos();
      this.cat.set(cat);
      guardarClave(this.claveApp());
      void this.cargarHistorial();
      return { ok: true, mensaje: `Conectado. ${Object.keys(cat.empresas).length} empresa(s), ${Object.keys(cat.prefijos.FV).length} prefijo(s) FV, ${Object.keys(cat.prefijos.RC).length} prefijo(s) RC.` };
    } catch (e) {
      this.cat.set(null);
      if (e instanceof WoApiError) {
        if (e.status === 401 && e.json && e.json.woStatus === 401) {
          return { ok: false, mensaje: 'Tu clave de la aplicación está bien, pero World Office rechazó el token (401). Revisa que WO_API_TOKEN en Vercel sea el token de la API V2 (World Office › Configuración › API).' };
        }
        if (e.status === 401) { borrarClave(); return { ok: false, mensaje: 'Clave de acceso de la aplicación incorrecta.' }; }
        if (e.status === 503) return { ok: false, mensaje: 'Falta configurar el servidor: ' + e.message };
        if (e.status === 404 || e.status === 405) return { ok: false, mensaje: 'No responde /api/worldoffice: revisa que api/worldoffice.js esté desplegado (en local: npm run wo:dev).' };
      }
      return { ok: false, mensaje: 'No se pudo conectar: ' + (e instanceof Error ? e.message : String(e)) };
    }
  }

  /** Olvida la clave de la app en esta pestaña y desconecta. */
  cerrarSesion(): void {
    borrarClave();
    this.claveApp.set('');
    this.cat.set(null);
    this.log.set([]);
    this.logNotas.set([]);
    this.pacientesNuevos.set(null);
    this.limpiarCabecera();
    this.cache = { terceros: {}, inventarios: {}, cuentas: {} };
    this.cuentasPorTipo = {};
  }

  // ---------------- PACIENTES NUEVOS (TERCEROS) ----------------
  /**
   * Busca en World Office cada cliente de los documentos (GET /terceros/{identificacion}).
   * Los que no existen quedan en `pacientesNuevos`, listos para completar sus datos y
   * descargar la plantilla oficial de terceros. Se vuelve a preguntar por los que antes
   * no existían, por si ya se importaron.
   */
  async detectarPacientesNuevos(docs: DocumentoConTercero[], onProgreso?: (i: number, total: number) => void): Promise<TerceroNuevo[]> {
    if (!this.cat()) throw new Error('Primero conecta con World Office.');
    for (const [ruta, v] of Object.entries(this.cache.terceros)) if (v === null) delete this.cache.terceros[ruta];
    const candidatos = candidatosTerceros(docs);
    const previos = new Map((this.pacientesNuevos() || []).map((t) => [t.identificacion, t]));
    const nuevos: TerceroNuevo[] = [];
    let i = 0;
    for (const c of candidatos) {
      onProgreso?.(++i, candidatos.length);
      if (await this.tercero(c.identificacion)) continue;
      // Conserva lo que ya se había escrito en pantalla para ese paciente.
      const p = previos.get(c.identificacion);
      nuevos.push(p ? { ...p, documentos: c.documentos } : c);
    }
    let completados = this.contactosCabecera().size ? completarConCabecera(nuevos, this.contactosCabecera()) : nuevos;
    if (completados.length && !this.ciudadesWO().length) await this.cargarCiudades();
    // Ciudad: solo si la dirección la trae escrita con el nombre exacto de la lista de World Office.
    completados = completarCiudad(completados, this.ciudadesWO());
    this.pacientesNuevos.set(completados);
    return completados;
  }

  /** Suma un «Reporte Cabecera Facturación» (se pueden cargar varios periodos) y completa a los pacientes nuevos ya detectados. */
  async cargarCabecera(archivo: File): Promise<ArchivoCabecera> {
    const { contactos, periodo, filas, anulaciones } = await leerCabeceraFacturacion(await archivo.arrayBuffer());
    const an = new Map(this.anulacionesCabecera());
    anulaciones.forEach((a) => an.set(a.documento, a));
    this.anulacionesCabecera.set(an);
    const mapa = unirContactos(this.contactosCabecera(), contactos);
    this.contactosCabecera.set(mapa);
    const info: ArchivoCabecera = { nombre: archivo.name, periodo, filas, pacientes: new Set(contactos.map((c) => c.identificacion)).size };
    this.archivosCabecera.set([...this.archivosCabecera(), info]);
    const p = this.pacientesNuevos();
    if (p) this.pacientesNuevos.set(completarCiudad(completarConCabecera(p, mapa), this.ciudadesWO()));
    return info;
  }

  /** Olvida los datos de contacto cargados. */
  limpiarCabecera(): void {
    this.contactosCabecera.set(new Map());
    this.archivosCabecera.set([]);
    this.anulacionesCabecera.set(new Map());
  }

  async cargarCiudades(): Promise<void> {
    try {
      const r = await fetch(RUTA_PLANTILLA_TERCEROS);
      if (r.ok) this.ciudadesWO.set(await leerCiudades(await r.arrayBuffer()));
    } catch { /* sin lista: la ciudad solo se valida como obligatoria */ }
  }

  /** Descarga la plantilla OFICIAL de terceros de World Office llena con los pacientes nuevos. */
  async descargarPlantillaTerceros(terceros: TerceroNuevo[]): Promise<void> {
    const r = await fetch(RUTA_PLANTILLA_TERCEROS);
    if (!r.ok) throw new Error(`No se encontró la plantilla oficial ${RUTA_PLANTILLA_TERCEROS}`);
    const buf = await llenarPlantillaTerceros(await r.arrayBuffer(), terceros);
    descargar(new Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }),
      `PlantillaTerceros_PacientesNuevos_${new Date().toISOString().slice(0, 10)}.xlsx`);
  }

  // ---------------- ARMADO DE PAYLOADS (JSON de la API V2, equivalente a las plantillas) ----------------
  /**
   * POST /documentos-venta (API V2). Todo se envía por CÓDIGO: empresa = prefijo de la empresa,
   * prefijo = nombre del prefijo, cliente y vendedor = identificación, forma de pago, inventario,
   * bodega y centro de costo = su código.
   * La V2 no permite fijar el número (World Office pone el consecutivo del prefijo) ni tiene
   * prefijo/número externo: el documento de Medifolios queda en el concepto («PAGO DEL DÍA R-16805»),
   * que es el campo por el que la V2 busca documentos (control de duplicados).
   * `_conservarNumero` se ignora en la V2. `basico` deja solo los campos obligatorios del contrato + concepto.
   */
  async armarFactura(f: FacturaWO, _conservarNumero = false, basico = false): Promise<{ payload?: any; falta?: string[] }> {
    const cat = this.cat(); if (!cat) return { falta: ['sin catálogos: conecta primero'] };
    const falta: string[] = [];
    const empresa = cat.empresas[key(f.empresa)]; if (!empresa) falta.push('empresa «' + f.empresa.trim() + '»');
    const pref = cat.prefijos.FV[key(f.prefijoWO)]; if (!pref) falta.push('prefijo FV «' + f.prefijoWO + '»');
    const forma = cat.formasVenta[key(f.formaPagoWO)]; if (!forma) falta.push('forma de pago «' + f.formaPagoWO + '»');
    const moneda = cat.monedas[key(WO_CONFIG.monedaCodigo)]; if (!moneda) falta.push('moneda ' + WO_CONFIG.monedaCodigo);
    const bodega = cat.bodegas[key(WO_CONFIG.bodega)]; if (!bodega) falta.push('bodega «' + WO_CONFIG.bodega + '»');
    const centro = cat.centros[key(f.centroCosto)]; if (!centro) falta.push('centro de costos «' + f.centroCosto + '»');
    const cliente = await this.tercero(f.cliente); if (!cliente) falta.push('cliente ' + f.cliente + ' (paciente nuevo: créalo con la plantilla de terceros)');
    const vendedor = await this.tercero(WO_CONFIG.vendedorIdentificacion); if (!vendedor) falta.push('vendedor ' + WO_CONFIG.vendedorIdentificacion);
    const prod = await this.inventario(f.producto); if (!prod) falta.push('producto «' + f.producto + '»');
    if (falta.length) return { falta };
    const unidad = String((prod!['unidadMedida'] as any)?.codigo || WO_CONFIG.unidadMedida);
    const renglon: any = {
      inventario: String(prod!['codigo'] ?? f.producto), unidadMedida: unidad, bodega: String(bodega['codigo']),
      cantidad: f.cantidad, valorUnitario: f.valorUnitario, centroCostos: String(centro['codigo']),
      concepto: f.concepto, descuento: 0,
    };
    const payload: any = {
      fecha: f.fecha, tipoDocumento: 'FV', empresa: String(empresa['prefijo']), prefijo: String(pref['nombre']),
      cliente: { identificacion: normId(f.cliente) }, vendedor: normId(WO_CONFIG.vendedorIdentificacion),
      formaPago: String(forma['codigo']), moneda: String(moneda['codigo']), trm: 1,
      // Trazabilidad: el documento de Medifolios queda en el concepto (la V2 no tiene prefijo/número externo).
      concepto: `${f.concepto} ${documentoWO(f)}`,
      renglones: [renglon],
    };
    // Nunca se pide el envío a la DIAN: las facturas R/COPG/COPL ya se emitieron electrónicamente desde Medifolios.
    if (basico) {
      delete payload.moneda; delete payload.trm;
      delete renglon.concepto; delete renglon.descuento;
    }
    return { payload };
  }

  /** POST /documentos-contables con tipoDocumento «RC» (API V2). Los renglones van por código de cuenta. */
  async armarRecibo(r: ReciboWO): Promise<{ payload?: any; falta?: string[] }> {
    const cat = this.cat(); if (!cat) return { falta: ['sin catálogos: conecta primero'] };
    const falta: string[] = [];
    const empresa = cat.empresas[key(r.empresa)]; if (!empresa) falta.push('empresa «' + r.empresa.trim() + '»');
    const pref = cat.prefijos.RC[key(r.prefijoWO)]; if (!pref) falta.push('prefijo RC «' + r.prefijoWO + '»');
    const ter = await this.tercero(r.cliente); if (!ter) falta.push('tercero ' + r.cliente + ' (paciente nuevo: créalo con la plantilla de terceros)');
    const centro = r.centroCosto ? cat.centros[key(r.centroCosto)] : null;
    if (r.centroCosto && !centro) falta.push('centro de costos «' + r.centroCosto + '»');
    const renglones: any[] = [];
    for (const a of r.asientos) {
      const cta = await this.cuenta(a.cuenta, 'RC');
      if (!cta) { falta.push('cuenta contable ' + a.cuenta + ' (no está activa o no se puede usar en RC)'); continue; }
      if (cta['senManejaCentroCosto'] && !centro) { falta.push('la cuenta ' + a.cuenta + ' exige centro de costos y el recibo no tiene'); continue; }
      const ren: any = {
        cuentaContable: String(cta['codigo']), concepto: r.concepto,
        valorDebito: a.naturaleza === 'D' ? a.valor : 0, valorCredito: a.naturaleza === 'C' ? a.valor : 0, fechaVencimiento: r.fecha,
      };
      if (centro) ren.centroCostos = String(centro['codigo']);
      // En la V2 los renglones contables no llevan forma de pago: el medio queda en la cuenta débito (caja, banco…).
      renglones.push(ren);
    }
    if (falta.length) return { falta };
    return { payload: { tipoDocumento: 'RC', fecha: r.fecha, empresa: String(empresa!['prefijo']), prefijo: String(pref!['nombre']),
      terceroExterno: normId(r.cliente), concepto: r.concepto, renglones } };
  }

  /** Un listado V2 de documentos, sin romperse si World Office responde «no existe». */
  private async listarDocumentos(ruta: '/documentos-venta' | '/documentos-contables', params: Record<string, string | number | null | undefined>): Promise<any[]> {
    try { return this.lista(await this.woFetch('GET', ruta + query({ ...params, tamanoPagina: 50, ordenarPor: 'id', orden: 'DESC' }))) as any[]; }
    catch (e) { if (esSinRegistros(e)) return []; throw e; }
  }

  /**
   * ¿El documento ya está en World Office?
   * Facturas: el documento de Medifolios en el concepto (V2) o, si se cargó por la V1, su prefijo/número
   * externo o el mismo prefijo y número (opción «conservar número» de la V1).
   * Recibos: el documento de Medifolios va dentro del concepto («ANTICIPO ANTR-1995»).
   */
  private async buscarExistente(d: DocumentoWO): Promise<EntidadCatalogo | null> {
    const empresaWO = String(this.cat()?.empresas[key(d.empresa)]?.['prefijo'] ?? '');
    const mismaEmpresa = (x: any) => !x.empresa || !empresaWO || key(String(x.empresa)) === key(empresaWO);
    if (d.tipo === 'FV') {
      const doc = documentoWO(d).toUpperCase();
      const porConcepto = await this.listarDocumentos('/documentos-venta', { tipoDocumento: 'FV', busqueda: doc });
      const a = porConcepto.find((x) => mismaEmpresa(x) && String(x.concepto || '').toUpperCase().split(/\s+/).includes(doc));
      if (a) return a;
      if (d.numero === null) return null;
      const porNumero = await this.listarDocumentos('/documentos-venta', { tipoDocumento: 'FV', prefijo: d.prefijoWO, numero: d.numero });
      return porNumero.find((x) => mismaEmpresa(x) && Number(x.numero) === d.numero && key(String(x.prefijo ?? '')) === key(d.prefijoWO)
        && (!x.prefijoExterno || key(String(x.prefijoExterno)) === key(d.prefijo))) || null;
    }
    // El concepto lleva el documento con el prefijo de World Office («PAGO DEUDA RCLA-2247»);
    // también se acepta la forma de Medifolios («RCL-A-2247») por si se cargó así antes.
    const formas = new Set([d.documento.toUpperCase(), documentoWO(d).toUpperCase()]);
    const lista = await this.listarDocumentos('/documentos-contables', { tipoDocumento: 'RC', busqueda: d.numero !== null ? String(d.numero) : d.documento });
    return lista.find((x) => mismaEmpresa(x) && String(x.concepto || '').toUpperCase().split(/\s+/).some((t) => formas.has(t))) || null;
  }

  private async yaExiste(d: DocumentoWO): Promise<EntidadCatalogo | null> {
    try { return await this.buscarExistente(d); }
    catch (e) {
      if (esSinRegistros(e)) return null; // World Office no encontró el documento: no existe, se puede crear.
      const msg = 'No se pudo verificar si ya existe (' + (e instanceof Error ? e.message : String(e)) + '). Se detuvo el envío para no duplicar; si el error persiste, desmarca «Verificar duplicados» solo después de revisar en World Office.';
      throw new WoApiError(msg, e instanceof WoApiError ? e.status : 0, null, true);
    }
  }

  // ---------------- ENVÍO ----------------
  async enviar(simular: boolean, docs: DocumentoWO[], opciones: OpcionesEnvio, onProgreso?: (i: number, total: number, doc: string) => void): Promise<{ ok: number; total: number; detenido: string | null }> {
    const nuevoLog: FilaBitacora[] = [];
    const agregar = (f: FilaBitacora) => { nuevoLog.push(f); this.log.set([...nuevoLog]); };
    let detenido: string | null = null;
    // Lo que el historial del servidor ya registra como creado no se vuelve a enviar.
    let previos: Record<string, RegistroHistorialWO> = {};
    try { previos = (await this.backend({ accion: 'claves', claves: docs.map((d) => d.clave) })).registros || {}; } catch { /* sin historial compartido */ }
    let i = 0;
    for (const d of docs) {
      i++; onProgreso?.(i, docs.length, d.documento);
      const fila: FilaBitacora = { documento: d.documento, tipo: d.tipo, valor: d.valor, estado: '', idWO: '', numeroWO: '', detalle: '', payload: null };
      let enviado = false;
      try {
        if (!d.envioAPI) { fila.estado = 'SOLO PLANTILLA'; fila.detalle = d.avisos.join(' · ') || 'Se carga con la plantilla Excel'; agregar(fila); continue; }
        const prev = previos[d.clave];
        if (prev && prev.creado) { fila.estado = 'YA ENVIADO'; fila.idWO = prev.idWO ?? ''; fila.detalle = `Enviado el ${String(prev.fecha).slice(0, 16).replace('T', ' ')} (historial)`; agregar(fila); continue; }
        const { payload, falta } = d.tipo === 'FV' ? await this.armarFactura(d, opciones.conservarNumero, !!opciones.basico) : await this.armarRecibo(d);
        if (falta) { fila.estado = 'FALTA EN WO'; fila.detalle = 'No existe en World Office: ' + falta.join('; '); agregar(fila); continue; }
        fila.payload = payload;
        if (opciones.verificarDuplicados) {
          const ex = await this.yaExiste(d);
          if (ex) { fila.estado = 'YA EXISTE'; fila.idWO = llaveDocumento(ex as any) || String(ex['llave'] ?? ''); fila.detalle = `Ya estaba en World Office (${ex['prefijo'] ?? ''}-${ex['numero'] ?? ''}): no se reenvió`; agregar(fila); continue; }
        }
        if (simular) { fila.estado = 'SIMULADO'; fila.detalle = 'Validado contra World Office; no se envió (simulación)'; agregar(fila); continue; }

        const meta = { documento: d.documento, tipo: d.tipo, valor: d.valor, fecha: d.fecha, empresa: d.empresaKey, cliente: d.cliente };
        enviado = true;
        const resp = await this.woEscribir(d.tipo === 'FV' ? '/documentos-venta' : '/documentos-contables', payload, d.clave, meta);
        const data = (resp && resp.data) || {};
        const llave = llaveDocumento(data);
        fila.idWO = llave; fila.numeroWO = data.numero ?? '';
        const notas: string[] = [];
        notas.push(`${d.tipo === 'FV' ? 'factura' : 'recibo'} ${d.documento} quedó como ${data.prefijo || ''}-${data.numero ?? '(sin número)'} en World Office`);
        if (data.estado === 'WARNING') notas.push('OJO: World Office lo creó con advertencias: ' + advertencias(data));
        if (d.tipo === 'FV') {
          const cont = data.contabilizacion || {};
          if (cont.senContabilizado) notas.push('contabilizada');
          else if (opciones.contabilizar && llave) {
            try { await this.woEscribir(`/documentos-venta/${llave}/contabilizar`, null, d.clave + '#contabilizar', meta); notas.push('contabilizada'); }
            catch (e) { notas.push('creada pero NO contabilizada: ' + (e instanceof Error ? e.message : String(e))); }
          } else if (cont.mensaje) notas.push('sin contabilizar: ' + (cont.codigo ? `[${cont.codigo}] ` : '') + cont.mensaje);
        }
        if (d.anulado && llave) {
          try { await this.woEscribir(`${d.tipo === 'FV' ? '/documentos-venta' : '/documentos-contables'}/${llave}/anular`, null, d.clave + '#anular', meta); notas.push('anulada'); }
          catch (e) { notas.push('creada pero NO anulada: ' + (e instanceof Error ? e.message : String(e))); }
        }
        fila.estado = notas.some((n) => /NO |OJO/.test(n)) ? 'CREADO CON NOVEDAD' : 'CREADO';
        fila.detalle = notas.join(' · ');
      } catch (e: any) {
        // 409 = el backend detectó que ese documento ya se había enviado (o se está enviando en otra sesión).
        fila.estado = e instanceof WoApiError && e.status === 409 ? 'YA ENVIADO' : enviado && sinConfirmacion(e) ? 'PENDIENTE DE CONFIRMAR' : 'ERROR';
        fila.detalle = (fila.estado === 'PENDIENTE DE CONFIRMAR' ? DETALLE_PENDIENTE + ' · ' : '') + (e?.message || String(e)) + respuestaWO(e);
        agregar(fila);
        if (e instanceof WoApiError && (e.status === 401 || e.status === 503)) { detenido = `El servidor rechazó la operación (${e.status}): ${e.message}. Se detuvo el envío.`; break; }
        if (e instanceof WoApiError && e.duplicadoCheck) { detenido = e.message; break; }
        continue;
      }
      agregar(fila);
    }
    if (!simular) { this.guardarHistorialLocal(nuevoLog); await this.cargarHistorial(); }
    const ok = nuevoLog.filter((l) => /CREADO|SIMULADO/.test(l.estado)).length;
    return { ok, total: docs.length, detenido };
  }

  // ---------------- NOTAS CONTABLES (NC) ----------------
  /** Llave de control de duplicados de una nota: «NOTA|EMPRESA|APL-406». */
  static claveNota(n: NotaContable): string { return `NOTA|${key(n.empresa)}|${n.prefijo}-${n.numero}`; }

  /**
   * JSON de POST /documentos-contables con tipoDocumento «NC» (API V2; mismo servicio que los recibos).
   * Devuelve lo que falte en World Office, o `soloPlantilla` cuando la nota no se puede enviar por la V2:
   * la V2 lleva UN tercero en el encabezado (`terceroExterno`) y sus renglones no tienen tercero propio,
   * así que una nota con un tercero distinto en cada línea (los pacientes) solo se carga con la plantilla.
   */
  async armarNota(n: NotaContable, _conservarNumero = false): Promise<{ payload?: any; falta?: string[]; soloPlantilla?: string }> {
    const cat = this.cat(); if (!cat) return { falta: ['sin catálogos: conecta primero'] };
    const terEncId = normId(n.tercero);
    const otros = [...new Set(n.lineas.map((l) => normId(l.tercero)).filter((t) => t !== terEncId))];
    if (otros.length) {
      return { soloPlantilla: `La API V2 de World Office no permite un tercero distinto en cada renglón (esta nota tiene ${otros.length} tercero(s) distinto(s) al del encabezado ${n.tercero}). Cárgala con la plantilla de notas.` };
    }
    const falta: string[] = [];
    const empresa = cat.empresas[key(n.empresa)]; if (!empresa) falta.push('empresa «' + n.empresa.trim() + '»');
    const pref = cat.prefijos.NC[key(n.prefijo)]; if (!pref) falta.push('prefijo de nota contable «' + n.prefijo + '»');
    const terEnc = await this.tercero(n.tercero); if (!terEnc) falta.push('tercero del encabezado ' + n.tercero);
    const renglones: any[] = [];
    const sinCuenta = new Set<string>(), sinCentro = new Set<string>(), exigeCentro = new Set<string>();
    for (const l of n.lineas) {
      const cta = await this.cuenta(l.cuenta, 'NC'); if (!cta) { sinCuenta.add(l.cuenta); continue; }
      const centro = l.centroCosto ? cat.centros[key(l.centroCosto)] : null;
      if (l.centroCosto && !centro) { sinCentro.add(l.centroCosto); continue; }
      if (cta['senManejaCentroCosto'] && !centro) { exigeCentro.add(l.cuenta); continue; }
      const ren: any = {
        cuentaContable: String(cta['codigo']), concepto: l.concepto,
        valorDebito: l.debito || 0, valorCredito: l.credito || 0, fechaVencimiento: n.fecha,
      };
      if (centro) ren.centroCostos = String(centro['codigo']);
      renglones.push(ren);
    }
    sinCuenta.forEach((c) => falta.push('cuenta contable ' + c + ' (no está activa o no se puede usar en NC)'));
    sinCentro.forEach((c) => falta.push('centro de costos «' + c + '»'));
    exigeCentro.forEach((c) => falta.push('la cuenta ' + c + ' exige centro de costos'));
    if (falta.length) return { falta };
    return { payload: { tipoDocumento: 'NC', fecha: n.fecha, empresa: String(empresa!['prefijo']), prefijo: String(pref!['nombre']),
      terceroExterno: terEncId, concepto: n.concepto, renglones } };
  }

  /** ¿Ya hay en World Office una nota con ese prefijo y número? (GET /documentos-contables?tipoDocumento=NC&prefijo&numero) */
  private async notaExistente(n: NotaContable): Promise<EntidadCatalogo | null> {
    try {
      const empresaWO = String(this.cat()?.empresas[key(n.empresa)]?.['prefijo'] ?? '');
      const lista = await this.listarDocumentos('/documentos-contables', { tipoDocumento: 'NC', prefijo: n.prefijo, numero: n.numero });
      return lista.find((x) => Number(x.numero) === n.numero && key(String(x.prefijo ?? '')) === key(n.prefijo)
        && (!x.empresa || !empresaWO || key(String(x.empresa)) === key(empresaWO))) || null;
    } catch (e) {
      if (esSinRegistros(e)) return null;
      const msg = 'No se pudo verificar si la nota ya existe (' + (e instanceof Error ? e.message : String(e)) + '). Se detuvo el envío para no duplicar.';
      throw new WoApiError(msg, e instanceof WoApiError ? e.status : 0, null, true);
    }
  }

  /** Simula o crea las notas en World Office (POST /documentos-contables, tipo NC), con bitácora e historial. */
  async enviarNotas(simular: boolean, notas: NotaContable[], opciones: { conservarNumero: boolean; verificarDuplicados: boolean },
    onProgreso?: (i: number, total: number, doc: string) => void): Promise<{ ok: number; total: number; detenido: string | null; creadas: NotaContable[] }> {
    const nuevoLog: FilaBitacora[] = [];
    const agregar = (f: FilaBitacora) => { nuevoLog.push(f); this.logNotas.set([...nuevoLog]); };
    const creadas: NotaContable[] = [];
    let detenido: string | null = null;
    let previos: Record<string, RegistroHistorialWO> = {};
    try { previos = (await this.backend({ accion: 'claves', claves: notas.map((n) => WorldOfficeService.claveNota(n)) })).registros || {}; } catch { /* sin historial compartido */ }
    let i = 0;
    for (const n of notas) {
      const documento = `${n.prefijo}-${n.numero}`;
      const clave = WorldOfficeService.claveNota(n);
      i++; onProgreso?.(i, notas.length, documento);
      const valor = n.lineas.reduce((s, l) => s + (l.debito || 0), 0);
      const fila: FilaBitacora = { documento, tipo: 'NC', valor, estado: '', idWO: '', numeroWO: '', detalle: '', payload: null };
      let enviado = false;
      try {
        const prev = previos[clave];
        if (prev && prev.creado) { fila.estado = 'YA ENVIADO'; fila.idWO = prev.idWO ?? ''; fila.detalle = `Enviada el ${String(prev.fecha).slice(0, 16).replace('T', ' ')} (historial)`; agregar(fila); continue; }
        const { payload, falta, soloPlantilla } = await this.armarNota(n, opciones.conservarNumero);
        if (soloPlantilla) { fila.estado = 'SOLO PLANTILLA'; fila.detalle = soloPlantilla; agregar(fila); continue; }
        if (falta) { fila.estado = 'FALTA EN WO'; fila.detalle = 'No existe en World Office: ' + falta.join('; '); agregar(fila); continue; }
        fila.payload = payload;
        if (opciones.verificarDuplicados) {
          const ex = await this.notaExistente(n);
          if (ex) { fila.estado = 'YA EXISTE'; fila.idWO = llaveDocumento(ex as any) || String(ex['llave'] ?? ''); fila.detalle = `Ya estaba en World Office (${ex['prefijo'] ?? ''}-${ex['numero'] ?? ''}): no se reenvió`; agregar(fila); continue; }
        }
        if (simular) { fila.estado = 'SIMULADO'; fila.detalle = `Validada contra World Office (${n.lineas.length} líneas); no se envió (simulación)`; agregar(fila); continue; }
        const meta = { documento, tipo: 'NC', valor, fecha: n.fecha, empresa: key(n.empresa), cliente: n.tercero };
        enviado = true;
        const resp = await this.woEscribir('/documentos-contables', payload, clave, meta);
        const data = (resp && resp.data) || {};
        fila.idWO = llaveDocumento(data); fila.numeroWO = data.numero ?? '';
        // La V2 no deja fijar el número: World Office pone el consecutivo del prefijo. Si no coincide, se avisa.
        const ojo = fila.numeroWO !== '' && Number(fila.numeroWO) !== n.numero ? `OJO: World Office le asignó el número ${fila.numeroWO} y no ${n.numero}` : '';
        const adv = data.estado === 'WARNING' ? 'OJO: creada con advertencias: ' + advertencias(data) : '';
        fila.estado = ojo || adv ? 'CREADO CON NOVEDAD' : 'CREADO';
        fila.detalle = ['Creada', ojo, adv].filter(Boolean).join(' · ');
        creadas.push(n);
      } catch (e: any) {
        fila.estado = e instanceof WoApiError && e.status === 409 ? 'YA ENVIADO' : enviado && sinConfirmacion(e) ? 'PENDIENTE DE CONFIRMAR' : 'ERROR';
        fila.detalle = (fila.estado === 'PENDIENTE DE CONFIRMAR' ? DETALLE_PENDIENTE + ' · ' : '') + (e?.message || String(e)) + respuestaWO(e);
        agregar(fila);
        if (e instanceof WoApiError && (e.status === 401 || e.status === 503)) { detenido = `El servidor rechazó la operación (${e.status}): ${e.message}. Se detuvo el envío.`; break; }
        if (e instanceof WoApiError && e.duplicadoCheck) { detenido = e.message; break; }
        continue;
      }
      agregar(fila);
    }
    if (!simular) { this.guardarHistorialLocal(nuevoLog); await this.cargarHistorial(); }
    const ok = nuevoLog.filter((l) => /CREADO|SIMULADO/.test(l.estado)).length;
    return { ok, total: notas.length, detenido, creadas };
  }

  async descargarBitacoraNotas(): Promise<void> {
    const wb = new ExcelJS.Workbook(); const ws = wb.addWorksheet('Bitácora notas');
    ws.addRow(['Nota', 'Valor', 'Estado', 'ID World Office', 'Número WO', 'Detalle']).font = { bold: true };
    this.logNotas().forEach((l) => ws.addRow([l.documento, l.valor, l.estado, l.idWO, l.numeroWO, l.detalle]));
    ws.columns = [{ width: 14 }, { width: 14 }, { width: 20 }, { width: 14 }, { width: 12 }, { width: 90 }];
    const buf = await wb.xlsx.writeBuffer();
    descargar(new Blob([buf], { type: 'application/octet-stream' }), `Bitacora_NotasContables_${new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-')}.xlsx`);
  }

  // ---------------- HISTORIAL ----------------
  async cargarHistorial(): Promise<void> {
    try {
      if (this.claveApp()) {
        const h = await this.backend(null, 'GET', '?accion=historial&limite=500');
        if (h.persistente) { this.historialPersistente.set(true); this.historial.set(h.items || []); return; }
      }
    } catch { /* sin servidor o sin clave: historial local */ }
    this.historialPersistente.set(false);
    try { this.historial.set(JSON.parse(localStorage.getItem(LS_HISTORIAL) || '[]')); } catch { this.historial.set([]); }
  }

  private guardarHistorialLocal(filas: FilaBitacora[]): void {
    try {
      const prev: RegistroHistorialWO[] = JSON.parse(localStorage.getItem(LS_HISTORIAL) || '[]');
      const nuevos: RegistroHistorialWO[] = filas.filter((f) => !/SIMULADO|SOLO PLANTILLA/.test(f.estado)).map((f) => ({
        fecha: new Date().toISOString(), clave: '', ruta: f.tipo === 'FV' ? '/documentos-venta' : '/documentos-contables',
        ok: /CREADO/.test(f.estado), creado: /CREADO/.test(f.estado), idWO: f.idWO || null, numeroWO: f.numeroWO || null,
        mensaje: `${f.estado}: ${f.detalle}`, meta: { documento: f.documento, valor: f.valor },
      }));
      localStorage.setItem(LS_HISTORIAL, JSON.stringify([...nuevos, ...prev].slice(0, 2000)));
    } catch { /* localStorage no disponible */ }
  }

  // ---------------- PLANTILLAS OFICIALES Y BITÁCORAS ----------------
  /** Descarga las plantillas OFICIALES de World Office llenas con los documentos preparados. */
  async descargarPlantillas(docs?: { facturas: FacturaWO[]; recibos: ReciboWO[] }): Promise<void> {
    const p = docs || this.prep(); if (!p) return;
    const leer = async (ruta: string) => {
      const r = await fetch(ruta);
      if (!r.ok) throw new Error(`No se encontró la plantilla oficial ${ruta}`);
      return r.arrayBuffer();
    };
    const dia = (p.facturas[0] || p.recibos[0] || ({} as any)).fecha || new Date().toISOString().slice(0, 10);
    const xlsx = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
    if (p.facturas.length) {
      const buf = await llenarPlantillaFactura(await leer(RUTA_PLANTILLA_FACTURA), p.facturas);
      descargar(new Blob([buf], { type: xlsx }), `PlantillaFacturaVenta_WO_${dia}.xlsx`);
    }
    if (p.recibos.length) {
      const buf = await llenarPlantillaRecibo(await leer(RUTA_PLANTILLA_RECIBO), p.recibos);
      descargar(new Blob([buf], { type: xlsx }), `PlantillaRecibosDeCaja_WO_${dia}.xlsx`);
    }
    // Tercer archivo: lo que no entró en ninguna plantilla (solo con la preparación completa).
    if (!docs && this.prep()?.montajeManual.length) await this.descargarMontajeManual();
  }

  /** «Montaje_Manual_World_Office.xlsx»: movimientos que hay que montar a mano (archivo propio, no es plantilla de WO). */
  async descargarMontajeManual(): Promise<void> {
    const p = this.prep(); if (!p) return;
    const dia = (p.facturas[0] || p.recibos[0] || p.excepciones[0] || ({} as any)).fecha || new Date().toISOString().slice(0, 10);
    const buf = await generarExcelMontajeManual(p);
    descargar(new Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), `Montaje_Manual_World_Office_${dia}.xlsx`);
  }

  /** Descarga la plantilla OFICIAL de notas de contabilidad llena con las notas dadas (un archivo por prefijo). */
  async descargarPlantillaNotas(notas: NotaContable[], nombreArchivo: string): Promise<void> {
    if (!notas.length) return;
    const r = await fetch(RUTA_PLANTILLA_NOTAS);
    if (!r.ok) throw new Error(`No se encontró la plantilla oficial ${RUTA_PLANTILLA_NOTAS}`);
    const buf = await llenarPlantillaNotas(await r.arrayBuffer(), notas);
    descargar(new Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), nombreArchivo);
  }

  async descargarBitacora(): Promise<void> {
    const wb = new ExcelJS.Workbook(); const ws = wb.addWorksheet('Bitácora');
    ws.addRow(['Documento', 'Tipo', 'Valor', 'Estado', 'ID World Office', 'Número WO', 'Detalle', 'Payload enviado']).font = { bold: true };
    this.log().forEach((l) => ws.addRow([l.documento, l.tipo, l.valor, l.estado, l.idWO, l.numeroWO, l.detalle, l.payload ? JSON.stringify(l.payload) : '']));
    ws.columns = [{ width: 16 }, { width: 6 }, { width: 12 }, { width: 20 }, { width: 14 }, { width: 12 }, { width: 70 }, { width: 80 }];
    const buf = await wb.xlsx.writeBuffer();
    descargar(new Blob([buf], { type: 'application/octet-stream' }), `Bitacora_WorldOffice_${new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-')}.xlsx`);
  }

  async descargarHistorial(): Promise<void> {
    const wb = new ExcelJS.Workbook(); const ws = wb.addWorksheet('Historial World Office');
    ws.addRow(['Fecha', 'Documento', 'Clave', 'Operación', 'Resultado', 'ID World Office', 'Número WO', 'Mensaje']).font = { bold: true };
    this.historial().forEach((h) => ws.addRow([fechaLocal(String(h.fecha || '')), h.meta?.documento ?? '', h.clave, operacionDe(h.ruta),
      h.ok ? 'OK' : 'ERROR', h.idWO ?? '', h.numeroWO ?? '', h.mensaje]));
    ws.columns = [{ width: 20 }, { width: 16 }, { width: 26 }, { width: 16 }, { width: 10 }, { width: 14 }, { width: 12 }, { width: 80 }];
    const buf = await wb.xlsx.writeBuffer();
    descargar(new Blob([buf], { type: 'application/octet-stream' }), `Historial_WorldOffice_${new Date().toISOString().slice(0, 10)}.xlsx`);
  }
}

/**
 * El envío salió pero no hubo una respuesta clara de World Office (sin conexión, tiempo agotado,
 * 502/504 del servidor intermedio): el documento PUDO quedar creado. Se marca «PENDIENTE DE CONFIRMAR»
 * en vez de «ERROR» para que nadie lo reenvíe a ciegas; al reintentar, la verificación de duplicados
 * (historial del servidor + búsqueda en World Office) evita crearlo dos veces.
 */
export function sinConfirmacion(e: unknown): boolean {
  if (e instanceof WoApiError) return e.status === 0 || e.status === 502 || e.status === 504;
  return e instanceof TypeError; // fetch sin red / conexión cortada
}

export const DETALLE_PENDIENTE = 'Se envió pero World Office no confirmó la respuesta: puede que sí se haya creado. '
  + 'Revísalo en World Office antes de reintentar; al reintentar, la verificación de duplicados lo detecta.';

/** Respuesta completa de World Office cuando el mensaje corto no dice el motivo (p. ej. «ERROR: 003»). */
export function respuestaWO(e: unknown): string {
  const wo = e instanceof WoApiError && e.json ? e.json.wo : null;
  if (!wo) return '';
  const texto = typeof wo === 'string' ? wo : JSON.stringify(wo);
  return ` · Respuesta de World Office (HTTP ${e instanceof WoApiError ? e.json.woStatus ?? e.status : ''}): ${texto.slice(0, 1200)}`;
}

/** Fecha ISO (UTC) del historial → hora de Colombia «AAAA-MM-DD HH:MM». */
export function fechaLocal(iso: string): string {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return String(iso || '').replace('T', ' ').slice(0, 16);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** Nombre legible de la operación registrada en el historial. */
export function operacionDe(ruta: string): string {
  // V1 (historial anterior) y V2.
  if (/crearDocumentoVenta|^\/documentos-venta$/.test(ruta)) return 'Crear factura';
  if (/crearDocContable|^\/documentos-contables$/.test(ruta)) return 'Crear recibo / nota';
  if (/contabilizar/.test(ruta)) return 'Contabilizar';
  if (/anular/.test(ruta)) return 'Anular';
  if (/cruzar/.test(ruta)) return 'Cruzar';
  return ruta;
}

/** Documento de Medifolios con el prefijo de World Office («R-16805», «RCLA-2247»): va en el concepto. */
export function documentoWO(d: { prefijoWO: string; numero: number | null; documento: string }): string {
  return d.numero !== null && d.numero !== undefined ? `${d.prefijoWO}-${d.numero}` : d.documento;
}

/** Códigos de advertencia por renglón de una respuesta V2 con estado WARNING. */
function advertencias(data: any): string {
  const r = (Array.isArray(data?.renglones) ? data.renglones : []).map((x: any, i: number) => (x && x.codigoError ? `renglón ${i + 1}: código ${x.codigoError}` : '')).filter(Boolean);
  return r.join(', ') || 'sin detalle';
}
