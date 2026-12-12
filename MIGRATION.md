# Migración a Angular — estado

Origen: `/Users/josemanuelcuello/Desktop/LILIAN/index.html` (single-file, `APP_VERSION: v2026.10.07-1`,
3495 líneas). **Ese archivo sigue siendo la versión en producción** — esta migración no lo toca ni lo
reemplaza todavía; corre en paralelo hasta que cada página quede migrada y verificada.

## ⚠️ Hallazgo importante antes de seguir

El `index.html` actual en disco **no tiene** varios refinamientos de negocio que se construyeron en
una sesión de trabajo anterior sobre el mismo archivo (y que por tanto esta migración tampoco trae
todavía), entre ellos:

- El grupo `PAGO DE DEUDA` seccionado por persona natural / jurídica (hoy es un solo grupo).
- El renombre `RADICADO A ENTIDAD` → `RADICADO ENTIDAD`.
- `esEmpresaTercero()` (usa el tipo de documento confirmado antes de caer a la heurística de `esNit()`).
- El cruce con el reporte "Cabecera Facturación" dentro de `analisis_caja` / `Por servicio`
  (columna OBSERVACIÓN, Estado Anulada/Facturada, Prefijo Inválido extendido).
- Las secciones "Registros anulados" y "Reemplazos" del Resumen.
- El resaltado lila cruzado entre hojas para pacientes con novedad.
- El endpoint RIPS / IA (`rips-ia`) con las columnas Paciente y Mensaje de validación limpio.

En cambio, el archivo actual **sí tiene** la integración con World Office (CLAUDE.md sección 15),
que no existía en esa sesión anterior.

**Conclusión:** esta migración está hecha 1:1 contra lo que existe hoy en `index.html`, verificado
línea por línea al escribir cada archivo de `core/`. Antes de dar por completa cualquier página,
confirmar contra el `index.html` real en ese momento — puede haber seguido cambiando.

## ⚠️ Desviación deliberada: login obligatorio en todas las pestañas

El `index.html` original no tiene esta restricción — es una decisión tomada **solo para esta
migración a Angular**, porque el original no tenía pestañas/rutas separadas (todo vivía en una
sola página). Decisión de producto (2026-10-07): **todas las rutas excepto "Conexión API" exigen
tener token de Medifolios** (`core/guards/auth.guard.ts`, `AppStateService.token()`), incluida
**"Subir archivos"**.

Esto contradice a propósito el principio documentado en CLAUDE.md sección 11: *"La opción de carga
manual (subida de .xlsx) funciona de forma independiente de la API [...] es el camino de respaldo
confiable y el que hay que usar mientras la conexión no esté resuelta."* Esa independencia dejó de
existir en la versión Angular: si el login a Medifolios está roto (ver backlog sección 12, 404 en
`/api/auth`), nadie puede entrar a ninguna pestaña de uso, ni siquiera a subir archivos a mano. Se
preguntó explícitamente al usuario antes de implementarlo así y la respuesta fue confirmarlo dos
veces (incluir "Subir archivos" en el guard a pesar de la advertencia). No "arreglar" esto sin
volver a preguntar.

## ⚠️ Decisión de seguridad: el token de World Office vive SOLO en el servidor (2026-10-09)

**Reemplaza** la decisión anterior del 2026-10-07 (token guardado en `localStorage`). Requisito
explícito de la integración con World Office: *"Las credenciales, API Keys o tokens de World Office
deben permanecer en el backend/variables de entorno y nunca quedar expuestos en el frontend."*
Confirmar este cambio con el responsable del repositorio (CODEOWNERS) antes de fusionar.

- **Backend:** `api/worldoffice.js` (función serverless de Vercel). Es el único que habla con World Office.
  Desde el paso 23 (2026-12) usa la **API V2**: `https://apiplus.worldoffice.cloud/api/externa/v2`, con el
  encabezado `Authorization: <WO_API_TOKEN>` (sin prefijo). Ver «Migración a la API V2» al final.
  Solo permite una lista blanca de rutas (lecturas de catálogos/consultas y creación, contabilización
  y anulación de facturas y documentos contables). Se eliminó el reenvío directo `/wo/*` de
  `vercel.json` y `proxy.conf.json`: el navegador ya no puede llamar a World Office por su cuenta.
- **Variables de entorno (Vercel › Settings › Environment Variables):**
  - `WO_API_TOKEN` — token de la API V2, generado en World Office › Configuración › API.
  - `APP_ACCESS_KEY` — clave que escribe la persona en la página para poder usar el backend.
  - Opcionales `KV_REST_API_URL` / `KV_REST_API_TOKEN` (Upstash / Vercel KV): historial compartido de
    envíos y bloqueo anti-duplicados del lado del servidor. Sin ellas, el historial queda solo en el
    navegador y el control de duplicados se hace consultando World Office antes de crear.
- **Navegador:** solo guarda la clave de la app en `sessionStorage` (`rehabilitar_wo_clave_v1`), que
  se olvida al cerrar la pestaña o con «Cerrar sesión de World Office». Nunca recibe el token.
- **Duplicados:** cada documento tiene una clave `EMPRESA|DOCUMENTO`; el backend responde 409 si ya
  se creó (historial KV) o si otra sesión lo está enviando (bloqueo de 120 s). Además, el cliente
  busca en World Office la factura (prefijo+número) o el recibo (documento dentro del concepto).
- **Desarrollo local:** copiar `.env.example` a `.env.local` (no se sube: está en `.gitignore`),
  correr `npm run wo:dev` (backend en el puerto 3001) y en otra terminal `npm start`; el proxy envía
  `/api/worldoffice` al 3001.
- **Plantillas oficiales:** `public/plantillas-wo/` (factura de venta y recibo de caja, sin
  modificar). World Office no tiene endpoint para subir esos Excel: la página los descarga llenos
  (`core/utils/world-office-plantillas.util.ts`) para cargarlos a mano en World Office, y la API crea
  los documentos uno por uno. Los abonos a deuda (`RCR-A`/`RCL-A`) van solo por plantilla mientras
  `WO_CONFIG.recibosDeudaPorAPI = false` (requieren cruce de cartera).

## Pacientes nuevos (terceros) antes de enviar a World Office (2026-10-15)

- Cada cliente de los documentos (ID. TERCERO del reporte de caja) debe existir como tercero en World
  Office. «Revisar pacientes nuevos» (y automáticamente antes de «Simular envío» / «Enviar») lo busca con
  `GET /terceros/identificacion/{id}` a través de `/api/worldoffice` (ruta ya permitida en el backend).
- Los que no existen se muestran en la sección «Pacientes nuevos». El reporte de caja solo trae
  identificación y nombre: el nombre se divide en nombres/apellidos (con aviso si tiene 3 palabras) y la
  persona completa en pantalla ciudad, dirección, teléfono y correo, que la plantilla exige.
- «⬇ Plantilla de terceros» llena la plantilla OFICIAL `public/plantillas-wo/PlantillaTerceros.xlsx`
  (hoja «Importación Terceros», encabezados en la fila 2) solo con los pacientes completos
  (`core/utils/world-office-terceros.util.ts`). Se importa a mano en World Office; no se usa ningún
  endpoint de creación de terceros.
- Valores fijos (tipo de tercero, tipo de contribuyente, tipo de dirección, ciudad por defecto) en
  `WO_CONFIG.terceros`; deben escribirse igual que en la hoja oculta LISTAS de la plantilla.
- Mientras un paciente no exista, sus documentos salen como «FALTA EN WO» y no se crean.
- Dirección, teléfono y correo se llenan solos subiendo uno o varios «Reporte Cabecera Facturación» de
  Medifolios (`core/utils/cabecera-facturacion.util.ts`): columnas ID. TERCERO, DIR. TERCERO, TEL. TERCERO y
  EMAIL TERCERO; por paciente se toma el dato más reciente no vacío. Solo llena campos vacíos. Son datos
  personales: se leen en el navegador, viven en memoria y se borran con «Quitar cabecera» o al cerrar sesión de
  World Office. La cabecera no trae ciudad.

## Arquitectura

```
src/app/
├── core/
│   ├── models/      — interfaces y constantes de negocio (sin lógica)
│   ├── services/     — Injectable providedIn:'root' (estado, API, import, conciliación)
│   ├── utils/         — funciones puras, sin Angular (fáciles de testear aisladas)
│   └── guards/        — auth.guard.ts (exige token de Medifolios en todas las rutas salvo conexion-api)
├── pages/<feature>/    — una carpeta por "card" numerada del index.html original
├── shared/
│   ├── components/     — kpi-card, file-drop, page-placeholder
│   ├── pipes/           — (vacío)
│   └── directives/      — (vacío)
├── app.routes.ts
├── app.ts / .html / .css   — shell con navegación
└── app.config.ts
```

Angular 21, componentes standalone, signals para estado (reemplaza al objeto global `state` del
original), `HttpClient` en vez de `fetch`, `exceljs` (mismo paquete que el CDN del original) para
leer/escribir Excel.

## Qué está migrado y funcionando

| Página / pieza | Estado | Equivalente en index.html |
|---|---|---|
| `core/models/*` | ✅ Completo | `SCHEMAS`, `FP`, `REGLAS_DOC`, `ORDEN_GRUPOS`, tipos de registro |
| `core/utils/normalizacion.util.ts` | ✅ Completo | `up`, `findCol`, `scoreSchema`, `normFecha`, `normId`, `normNombre`, `normServicio`, `toNumber`, `parseMoneda`, `levenshtein` |
| `core/utils/tarifa.util.ts` | ✅ Completo | `extraerTarifa`, `tarifaDeCampo`, `servicioBase`, `tarifaDeFuente`, `compararNumeros` |
| `core/utils/clasificacion.util.ts` | ✅ Completo | `esNit`, `classifyCaja`, `normalizarFormaPago`, `prefijoDocumento`, `clasificarMovimiento` |
| `core/utils/build-records.util.ts` | ✅ Completo | `buildRecordsFromJson`, `normalizeRecords` (las tres ramas) |
| `core/utils/comparacion.util.ts` | ✅ Completo | `CAMPOS_COMPARABLES`, `compararCampo`, `estadoConciliacion`, `construirObservacion/Accion` |
| `core/utils/origen-tarifas.util.ts` | ✅ Completo | `analizarOrigenTarifas`, `puenteAgenda` |
| `core/utils/api-flatten.util.ts` | ✅ Completo | `apiJsonAplano`, `aplanarFormasPagoCaja` (handler de `btnCaja`) |
| `core/utils/descargar.util.ts` | ✅ Completo | `descargar()` |
| `core/services/excel-import.service.ts` | ✅ Completo | `detectarEncabezado`, `hojaAObjetos`, `matrizDeHoja`, `cargarExcel` |
| `core/services/file-loader.service.ts` | ✅ Completo | `procesarArrayComoTipo` (ramas Excel y API) |
| `core/services/app-state.service.ts` | ✅ Completo | objeto global `state` |
| `core/services/medifolios-api.service.ts` | ✅ Completo | auth, `llamarApi`, `llamarApiPaginado`, `cargarFormasPago`, `consultarCitas/Consumos/Facturacion` |
| `core/services/conciliar-orchestrator.service.ts` | ✅ Completo | handler completo de `btnConciliar` (groups, servicios, referencias, relación, analisisCaja, cats, kpis) + `puenteAgenda` on-demand |
| `core/services/excel-export.service.ts` | ✅ Completo | handler de `btnExcel` — 9 hojas, colores y anchos idénticos |
| **Página: Conexión API** | ✅ Funcional | Cards "1. Conexión" + "2. Reportes a consultar" |
| **Página: Subir archivos** | ✅ Funcional | Card "3. Subir archivos Excel" |
| **Página: Conciliar** | ✅ Funcional | Cards "4" (manual Facturado a entidad), "6" (distribución por estado), "7" (caja por categoría), "9" (conciliación por paciente) |
| **Página: Resumen** | ✅ Funcional | Card "5. Resumen ejecutivo" |
| **Página: Análisis de caja** | ✅ Funcional | Card "8. Análisis de caja" |
| **Página: Por servicio** | ✅ Funcional | Card "10. Por servicio" |
| **Página: Relación caja↔agenda** | ✅ Funcional | Card "11" |
| **Página: Tarifas por referencia** | ✅ Funcional | Card "12" |
| **Página: Detalle inconsistencias** | ✅ Funcional | Card "13" |
| **Página: Exportar (Excel)** | ✅ Funcional | Card "14. Exportar" — botón "Descargar Excel" |
| `core/models/world-office.model.ts` | ✅ Completo | `WO_CONFIG`, `TABLA_A`, `PRODUCTO`, `CENTROS` |
| `core/utils/world-office.util.ts` | ✅ Completo | `servicioDe`, `centroDe`, `itemsDe`, `conceptoCombinado`, `prepararDocumentos`, `controles` — con pruebas en `world-office.util.spec.ts` |
| `core/services/world-office.service.ts` | ✅ Completo | `woFetch`, `listarTodo`, `cargarCatalogos`, `armarFactura`, `armarRecibo`, `buscarExistente`/`yaExiste`, `enviar`, `descargarPlantillas` (plantillas oficiales), `descargarBitacora`, `cargarHistorial`/`descargarHistorial` — todo a través de `/api/worldoffice` |
| **Página: World Office** | ✅ Funcional | Tarjeta "World Office · Facturas (FV) y recibos (RC) desde Caja" (CLAUDE.md sección 15) — Clave de la app → Preparar → Plantillas oficiales / Simular / Enviar, estado del servidor, catálogos, tabla de documentos con selección, bitácora e historial |
| **Dashboard HTML** (`btnDashboard`) | 🚧 No migrado todavía | Genera `Dashboard_Rehabilitar_<periodo>.html` autocontenido — no tiene página ni servicio propio aún |

Nota: las páginas RIPS/IA y Cabecera Facturación mencionadas en el hallazgo de arriba **no existen
en el `index.html` real** (confirmado por grep: cero coincidencias de `ripsCard`, `fileCabecera`,
`cabeceraCard`). Las carpetas que se habían creado para ellas se eliminaron del proyecto Angular
para no migrar funcionalidad fantasma.

## Pendiente

1. **Dashboard HTML** — portar el handler `btnDashboard` (genera el HTML autocontenido con el JSON
   de datos + logo embebido). Candidato a `DashboardExportService` junto a `exportar`.
2. **Pruebas de regresión contra las cifras de control** (CLAUDE.md sección 10, corte 2026-07) —
   hoy hay una prueba de humo end-to-end (`core/services/integracion.smoke.spec.ts`) que verifica
   que el pipeline de conciliación+Excel corre sin errores con datos sintéticos, y pruebas unitarias
   de `prepararDocumentos` de World Office (`core/utils/world-office.util.spec.ts`); ninguna compara
   contra las cifras exactas de control (ni el corte 2026-07 de conciliación, ni el corte 2026-08-04
   de World Office: 51 movimientos, 25 facturas $661.900, 6 recibos $429.500).
3. **World Office: probar contra la cuenta real** (CLAUDE.md sección 15, pendiente 1) — lo migrado
   aquí reproduce la lógica tal cual estaba en index.html, pero esa lógica en sí nunca se probó
   contra la API real de World Office (solo contra una API simulada). Configurar `WO_API_TOKEN` y
   `APP_ACCESS_KEY` en Vercel → "Conectar" con la clave → revisar catálogos en rojo → "Simular" →
   enviar 2-3 documentos. Los prefijos `RCR-A`/`RCL-A` se llaman `RCRA`/`RCLA` en World Office
   (`WO_CONFIG.prefijoWO`, confirmado 2026-10-19). Falta confirmar con contabilidad las cuentas de los recibos.
4. **Desplegar en Vercel** — `vercel.json` ya existe en esta carpeta, pero como el proyecto vive en
   `LILIAN/rehabilitar-angular/` y `LILIAN/` tiene su propio `vercel.json` (el del index.html en
   producción), el proyecto de Vercel para Angular debe tener **Root Directory =
   `rehabilitar-angular`**, framework Angular, build `npm run build`. Si se reutiliza el mismo
   proyecto de Vercel del index.html, cambiar el Root Directory reemplaza el sitio en producción —
   hacerlo solo cuando se decida el reemplazo.

## Cómo correr

```bash
npm install          # ya instalado en este checkout
npm start             # ng serve — usa proxy.conf.json, igual que vercel.json pero en local
npm test              # vitest vía @angular/build:unit-test
npm run build         # build de producción — rutas con loadComponent (lazy) para mantener
                       # exceljs fuera del bundle inicial (budget de 1 MB)
```

### Conexión a las dos APIs (environments + proxy + vercel.json)

Tres piezas que deben mantenerse sincronizadas a mano:

| Archivo | Lo lee | Qué define |
|---|---|---|
| `src/environments/environment.ts` / `environment.prod.ts` | el código (servicios) | `medifoliosApiBase: '/api'`, `worldOfficeApiBase: '/wo'` — el prefijo al que llaman `MedifoliosApiService` y `WO_CONFIG.apiBase` |
| `proxy.conf.json` | `ng serve` (desarrollo) | reescribe `/api/**` → `balanceo-reportes.medifolios.net/ci4/public/v2` y `/wo/**` → `api.worldoffice.cloud/api/v1` |
| `vercel.json` | Vercel (producción) | los mismos dos rewrites + fallback SPA `/(.*)` → `/index.html` |

Los prefijos son iguales en desarrollo y producción a propósito: lo que cambia entre entornos no es
la ruta que llama el código, sino quién la reescribe hacia el host real. `angular.json` activa
`environment.prod.ts` con `fileReplacements` en la configuración `production`.

#### ⚠️ `proxy.conf.json` necesita `**`, no `*` (2026-10-08)

Un contexto bare `"/wo"` hace match por prefijo y secuestra la ruta Angular `/world-office` — eso se
detectó primero y se "arregló" cambiando a `/wo/*` / `/api/*`. Esa forma con **una sola** estrella
resultó ser un bug distinto: en el motor de glob que usa `@angular/build:dev-server`, `*` no cruza
`/`, así que solo igualaba rutas de **un** segmento (`/api/auth`, `/wo/documentos`) y dejaba pasar
cualquier ruta real de dos o más segmentos (`/api/citas/listar`, `/api/consumos/buscar`,
`/wo/empresas/listarEmpresas`, prácticamente todo lo que llaman `MedifoliosApiService` y
`WorldOfficeService`) sin proxear — esas peticiones caían al fallback de SPA del dev-server, que
devuelve el `index.html` de Angular con status 200. El síntoma en el navegador: la pestaña Network
mostraba un 200 "exitoso", pero el cuerpo era HTML, no JSON, así que la consulta parecía traer datos
cuando en realidad nunca llegó a Medifolios/World Office.

**La prueba de humo que se corrió cuando se introdujo el bug (sección anterior de este documento)
no lo detectó** porque solo probó `/api/auth` y `/wo/documentos` — ambas de un segmento, las únicas
que sí funcionaban. Lección: al probar un proxy, probar con una ruta real con dos o más segmentos,
no solo la ruta más corta que exista.

**Arreglo:** `/api/**` y `/wo/**` (doble estrella: sí cruza `/`, sigue exigiendo el `/` después del
prefijo así que `/world-office` sigue sin matchear). Verificado con los tres casos a la vez:
`/api/citas/listar` y `/wo/empresas/listarEmpresas` (multi-segmento) llegan ahora al backend real
(401 sin token válido, no HTML), `/api/auth` y `/wo/documentos` (un segmento) siguen igual, y
`/world-office` sigue sirviendo la SPA. `vercel.json` no tenía este problema: usa la sintaxis de
Vercel `:ruta*`, que es otro motor de matching y sí soporta multi-segmento de por sí.

Notas de `vercel.json` (diferencias con el de `LILIAN/vercel.json` del index.html original):
- **Fallback SPA** `/(.*)` → `/index.html`, en último lugar: el original no lo necesitaba porque era
  una sola página; Angular tiene rutas reales (`/conciliar`, `/world-office`…) que sin esto darían
  404 al recargar. Vercel aplica el primer rewrite que coincide, así que `/api` y `/wo` van antes.
- **`outputDirectory: dist/rehabilitar-angular/browser`** — el builder `@angular/build:application`
  deja los archivos estáticos un nivel más abajo que el builder antiguo.
- Se quitaron las reglas de caché de `/` y `/world-office.js`: ese archivo no existe en el build de
  Angular, y los chunks JS/CSS llevan hash en el nombre (`outputHashing: all`), así que solo
  `index.html` necesita `must-revalidate`.

## Decisiones tomadas sin preguntar (ajustables)

- **Standalone components + signals**, sin NgModules ni NgRx — el patrón del `state` global
  original mapea bien a un servicio de signals, y la app no tiene la complejidad que justificaría
  una librería de estado aparte.
- **CSS plano** replicando las variables/clases del original (`src/styles.css`), no Tailwind ni
  Angular Material — para mantener continuidad visual exacta mientras se migra.
- **Carpeta separada dentro de `LILIAN/`** (`/Users/josemanuelcuello/Desktop/LILIAN/rehabilitar-angular`):
  al principio se creó fuera de `LILIAN/` para no mezclarla con el proyecto en producción, pero el
  usuario la movió de vuelta dentro (2026-10-07). `index.html`/`vercel.json`/`CLAUDE.md` siguen en
  la raíz de `LILIAN/`, como archivos hermanos de esta carpeta — no se tocan ni se referencian desde
  aquí, así que la ubicación relativa no afecta nada del código.

## Notas contables (asume paciente / asume entidad) — pestaña «Notas contables»

- Página `pages/notas-contables`, ruta `/notas-contables` (con `authGuard`), ítem «Notas contables» en el menú.
- **Desde la agenda** (solo citas CUMPLIDAS, valores de la REFERENCIA «TAR · PAC · ENT» o «PART»): `AP`/`APL` (Débito 13990501,
  Crédito 4255990x) y `AE`/`AEL` (Débito 13990502, Crédito 4250990x). Lilian = PUNTO ATENCION «LILIAN ARRAZOLA».
- **Desde el diario de caja**: `APR`/`APLR` = reversión de asume paciente (Débito 4255990x, Crédito 13990501), una línea por factura
  R/COPG (Rehabilitar) o COPL/LA (Lilian) facturada, con lo que pagó el paciente (sin pagos de entidad, anticipo copago, sin valor ni ajustes).
- `AER`/`AELR` (reversión de asume entidad): pendientes, falta la regla de contabilidad.
- Reglas en `core/utils/notas-contables.util.ts`; plantilla oficial `public/plantillas-wo/PlantillaNotasDeContabilidad.xlsx`
  llenada por `core/utils/world-office-notas.util.ts` (encabezados verificados, lista «Forma de Pago» y firma «NC» conservadas).
- Verificado contra las notas ya cargadas en World Office: NC APL jun–sep (42 notas) idéntica salvo el centro «MedPlus» → «Med plus»
  (nombre de la tabla C COSTOS); NC APR may–sep (103 notas) con el mismo contenido salvo 5 facturas que la nota manual no incluyó
  y 2 líneas con centro distinto.
- La numeración sugerida sigue las últimas notas (APL 405, APR 433) y se recuerda en este navegador; «Ya la cargué» avanza el consecutivo.
- Pacientes nuevos: reutiliza la revisión de terceros y la plantilla de terceros de World Office (tercero de cada línea = paciente).
- «⬇ Plantilla de notas completa»: un solo PlantillaNotasDeContabilidad con todos los prefijos generados (para revisar en Excel o cargar de una vez).
- Envío por API (Simular / Enviar a World Office): `POST /contabilidad/crearDocContable` con `documentoTipo: 'NC'` (el mismo servicio de los
  recibos, ya en la lista blanca de api/worldoffice.js; no se agregó ningún endpoint). Prefijos NC leídos del catálogo, control de duplicados
  por «NOTA|EMPRESA|PREFIJO-NÚMERO» en el servidor y por `listarDocContable`, bitácora propia y la numeración avanza con lo creado.

## Correcciones del prompt maestro (paso 22)

- **Diferencia no conciliada:** salía en 0 porque los documentos **anulados** (ESTADO = A) se sumaban como anticipo / pago /
  crédito y tapaban la diferencia real. Ahora no suman (siguen en «Total reporte de caja», como en el reporte), la resta se
  redondea a centavos y hay estado explícito: CUADRA, PENDIENTE, EXCEDENTE o SIN MOVIMIENTOS (`diferenciaNoConciliada`).
- **Total asume paciente** (antes «Recaudo real (caja)», que mezclaba anticipos recibidos y pagos de entidad) = pago del día +
  anticipo descuento + crédito deuda, sin anulados. Coincide con la regla «B1 Asume paciente» del consolidado de caja.
- **Tarifario:** «TAR x PACIENTE y ENTIDAD z» dejaba PAC/ENT en 0; ahora se leen. «CORTESIA» = tarifa detectada 0/0/0.
- **Registros anulados:** tabla con documento, fecha, fecha registro, paciente, forma de pago y valor en el Resumen y en el Excel.
- **Paciente × servicio:** «Ver servicios» por paciente en Conciliar (agrupa por documento de identidad, con control de totales)
  y búsqueda por paciente / documento / servicio en «Por servicio».
- **Ciudad automática:** solo si la dirección termina con el nombre exacto de una ciudad de la lista de World Office; queda aviso para revisar.
- **World Office:** estado «PENDIENTE DE CONFIRMAR» cuando el envío salió y no hubo respuesta (posible creación); el backend responde
  504 en ese caso. El «ERROR 003» de facturas sigue pendiente de la respuesta de soporte de World Office.
- Nombres: «Financiero (reporte de caja)», «Total venta (agenda)» (se conserva, a pedido del usuario), «Total asume paciente», «Total reporte de caja», «(Asume paciente)»
  en pago del día / anticipo descuento / crédito deuda, «Facturado sin recaudo — crédito de deuda».
- **Decisiones posteriores (paso 22 v3):** el resumen cuenta solo citas CUMPLIDAS; el asume paciente de caja se limita a facturas
  R/COPG/COPL/LA de pacientes (sin RCL-A ni terceros con NIT) y se muestra cómo se compone el total del reporte (asume paciente +
  abonos a deuda + anticipos recibidos + entidades + anulados + otros = total); la fecha/motivo de anulación sale de la cabecera de
  facturación si se sube; «Por servicio» agrupa por servicio base (sin «(cédula nombre)», cola NUA ni tarifa).

## Migración a la API V2 de World Office (paso 23, 2026-12-07)

World Office deshabilitó la API V1 (`api.worldoffice.cloud/api/v1` responde 401). Contrato usado:
OpenAPI «World Office API V2» 2.0, guardado en `docs/world-office-api-v2.json`. No se agregó ningún
servicio que la app no usara antes; cada uno se cambió por su equivalente V2 documentado.

| Uso en la app | V1 | V2 |
|---|---|---|
| Empresas | POST /empresas/listarEmpresas | GET /global/empresas (se envía su `prefijo`) |
| Prefijos FV/RC/NC | POST /documentosTipos/listarPrefijoDocumento | GET /global/prefijos-documento?codigoDocumento= (se envía su `nombre`) |
| Formas de pago FV | POST /formasDePago/listarFormaPagoDocumento | GET /global/formas-pago?codigoDocumento=FV (se envía su `codigo`) |
| Formas de pago contables | POST /contabilidad/listarFormasPagoContable | — (los renglones contables V2 no llevan forma de pago) |
| Monedas / bodegas / centros de costo | POST listar… | GET /global/monedas, /global/bodegas, /global/centros-costo (por `codigo`) |
| Tercero | GET /terceros/identificacion/{id} | GET /terceros/{identificacion} (no existe = 422 código 1045) |
| Inventario | GET /inventarios/consultaCodigo/{c} | GET /inventarios/{codigo} |
| Cuenta contable | GET /cuentasContables/consultaCodigo/{c} | GET /documentos-contables/cuentas-contables/{RC\|NC} (listado completo, una vez) |
| Crear factura | POST /documentos/crearDocumentoVenta | POST /documentos-venta (`tipoDocumento: FV`) |
| Crear recibo / nota | POST /contabilidad/crearDocContable | POST /documentos-contables (`tipoDocumento: RC` o `NC`) |
| Buscar duplicados | POST listarDocumentoVenta / listarDocContable | GET /documentos-venta y /documentos-contables (`busqueda` en concepto, `prefijo`+`numero`) |
| Contabilizar FV | POST /documentos/contabilizarDocumento/{id} | POST /documentos-venta/{empresa}/FV/{prefijo}/{numero}/contabilizar |
| Anular | POST …/anularDocumento/{id} | POST /documentos-venta\|documentos-contables/{empresa}/{tipo}/{prefijo}/{numero}/anular |

Cambios de comportamiento que impone la V2 (decisiones tomadas, revisar con contabilidad):
- **Número:** la V2 no permite fijarlo; World Office pone el consecutivo del prefijo. Se quitó la casilla
  «Conservar el número». El documento de Medifolios va en el concepto de la factura («PAGO DEL DÍA R-16805»),
  igual que ya iba en los recibos, porque la V2 no tiene prefijo/número externo al crear.
- **Llave del documento:** ya no hay id; un documento se identifica por empresa/tipo/prefijo/número
  (historial y bitácora guardan esa llave).
- **Contabilización:** la V2 contabiliza la factura al crearla si no tiene advertencias; la app solo llama
  «contabilizar» si no quedó contabilizada. Nunca se pide el envío a la DIAN (`senEnviarDian`): las facturas
  R/COPG/COPL ya se emitieron electrónicamente desde Medifolios.
- **Notas contables:** la V2 lleva un solo tercero (`terceroExterno`) y los renglones no tienen tercero propio.
  Las notas con un paciente distinto por línea (AP, APL, APR…) quedan «SOLO PLANTILLA» y se cargan con
  PlantillaNotasDeContabilidad. No se dividió la nota en varias para no cambiar la numeración sin aprobación.
- **Recibos:** sin forma de pago en el renglón; el medio de pago queda en la cuenta débito (caja, banco).
- **Errores:** el backend junta `code`/`message`/`details` (400, 401, 429, 500, 503) y
  `error.encabezado`/`error.renglones` (422) con su código, más el `requestId` para soporte.
- **Token rechazado:** si World Office responde 401, la app dice que el token fue rechazado (y ya no que la
  clave de la app es incorrecta).
- Pendiente de probar contra la cuenta real: catálogos, una factura y un recibo en modo Simular; luego uno real.

## Recibos de abono que pagan varias facturas (paso 24, 2026-12-07)

En el reporte de caja, un RCR-A / RCL-A que paga varias facturas trae UNA fila por forma de pago con el
valor total y, en ITEMS, una línea «ABONO DOCUMENTO <prefijo>-<número>» por factura. El aplicativo tomaba
solo la primera factura y le acreditaba el total. Ahora (`prepararDocumentos` en `world-office.util.ts`):
- **Débito:** el total del recibo en un solo movimiento por forma de pago (una forma → un débito).
- **Créditos:** uno por factura, cuenta 13050501, con su «Abona A» («FV COPG 1567»). El valor de cada uno
  es lo que quedó a CRÉDITO-DEUDA en esa factura menos lo que ya le abonaron recibos anteriores del reporte.
- Si falta el crédito de alguna factura o las facturas no suman el valor del recibo (abono parcial), el
  recibo queda como excepción con el detalle: nunca se reparte en partes iguales ni se inventa un valor.
- «Reporte de caja anterior» (opcional, página World Office): un reporte de caja de fechas pasadas solo
  para leer esos créditos; no reemplaza el reporte cargado.
- Control nuevo: «Abonos a deuda: un crédito por factura abonada». La plantilla no cambia: las filas
  adicionales van en «Detalles Contables» con las mismas columnas.

## Montaje manual en World Office (paso 25, 2026-12-07)

Lo que antes se mostraba como «Excepciones» ahora es **Montaje manual**: los movimientos del reporte de caja
que no entraron en la plantilla de facturas ni en la de recibos, para montarlos a mano en World Office.
- `world-office-montaje.util.ts`: `movimientosMontajeManual()` arma un renglón por movimiento (fila del
  reporte) de cada documento que no entró, DESPUÉS de las plantillas, y descarta toda fila que ya esté en
  una FV o un RC. Los movimientos en $0 de un mismo documento se resumen en su renglón con valor.
  `tipoMovimientoManual()` clasifica con la lista `REGLAS_TIPO_MANUAL` (para un tipo nuevo, una regla nueva;
  lo que no coincide queda con su forma de pago original). `explicarMotivo()` dice en palabras sencillas por
  qué no entró. `generarExcelMontajeManual()` crea «Montaje_Manual_World_Office_<fecha>.xlsx» con las hojas
  «Montaje Manual», «Resumen» (por tipo y cuadre del reporte) y «No se cargan» (excluidos, referencia).
- Cada documento guarda `filasOrigen` (qué filas del reporte lo forman). Control nuevo: «Cada movimiento en
  un solo lugar (FV, RC, montaje manual o no se carga)»: ninguno repetido ni perdido.
- Página World Office: sección «Montaje manual en World Office» con el resumen por tipo, el total, el botón
  «DESCARGAR EXCEL DE MONTAJE MANUAL» y el detalle de por qué no entró cada movimiento. «⬇ Plantillas
  oficiales» descarga también este Excel. Las plantillas oficiales de FV y RC no cambian.

