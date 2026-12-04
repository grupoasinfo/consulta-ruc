// Consulta de empresas por RUC: cruza encuentra.ec (Superintendencia de Compañías)
// y cipherbyte (SRI). Ejecutar:  npm start   ·   Modo demostración:  npm run demo

const path = require('path');
const dns = require('dns').promises;
const express = require('express');
const { normalizarIdentificacion } = require('./src/identificacion');
const encuentra = require('./src/sources/encuentra');
const encuentraClaude = require('./src/sources/encuentra-claude');
const cipherbyte = require('./src/sources/cipherbyte');
const { comparar, alertas } = require('./src/analisis');
const almacen = require('./src/almacen');

const PUERTO = Number(process.env.PORT || 3000);
const LIMITE_POR_MINUTO = Number(process.env.LIMITE_POR_MINUTO || 20);
const MOSTRAR_ID_COMPLETA = process.env.MOSTRAR_ID_COMPLETA === '1';
const DEPURACION = process.env.DEPURACION === '1';
// Clave para consultar el log (pantalla «Consultar log» y GET /api/log). Sin clave, el log queda abierto
// para cualquiera que tenga la URL de la aplicación.
const LOG_TOKEN = process.env.LOG_TOKEN || '';
// 1 = intenta obtener el nombre DNS inverso de la IP de origen y guardarlo en el log
const DNS_INVERSO = process.env.DNS_INVERSO !== '0';
// Sitios que pueden mostrar esta aplicación dentro de un <iframe> (separados por espacio).
// Ej.: "'self' https://crm.asinfo.com.ec"  ·  "*" permite cualquier sitio.
const FRAME_ANCESTORS = (process.env.FRAME_ANCESTORS || '*').trim();

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);

app.use((req, res, next) => {
  res.set({
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    // Permite embeber la aplicación en los sitios autorizados (reemplaza a X-Frame-Options)
    'Content-Security-Policy': `frame-ancestors ${FRAME_ANCESTORS}`,
  });
  next();
});

// ---------- límite de consultas por IP ----------
const accesos = new Map();
function limitador(req, res, next) {
  const ahora = Date.now();
  const ip = req.ip;
  const lista = (accesos.get(ip) || []).filter((t) => ahora - t < 60_000);
  if (lista.length >= LIMITE_POR_MINUTO) {
    return res.status(429).json({ ok: false, error: 'Demasiadas consultas. Espere un minuto e intente de nuevo.' });
  }
  lista.push(ahora);
  accesos.set(ip, lista);
  next();
}
setInterval(() => {
  const ahora = Date.now();
  for (const [ip, lista] of accesos) if (!lista.some((t) => ahora - t < 60_000)) accesos.delete(ip);
}, 300_000).unref();

// ---------- log de consultas ----------
// Nombre del equipo / usuario: el navegador no expone el nombre del computador, así que
// se aceptan los que envíe el CRM (parámetros ?equipo= y ?usuario= de la URL del iframe,
// que la interfaz reenvía en las cabeceras X-Equipo y X-Usuario).
function limpiarTexto(v) {
  if (v == null) return null;
  try { v = decodeURIComponent(v); } catch {}
  const s = String(v).replace(/[\u0000-\u001f\u007f]/g, '').trim();
  return s ? s.slice(0, 100) : null;
}

async function dnsInverso(ip) {
  if (!ip) return null;
  const limpia = ip.replace(/^::ffff:/, '');
  try {
    const nombres = await Promise.race([
      dns.reverse(limpia),
      new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 2000).unref()),
    ]);
    return nombres && nombres[0] ? nombres[0] : null;
  } catch {
    return null;
  }
}

function registrarConsulta(req, datos) {
  try {
    const ip = req.ip ? req.ip.replace(/^::ffff:/, '') : null;
    const id = almacen.registrar({
      ...datos,
      ip,
      equipo: limpiarTexto(req.get('x-equipo') || req.query.equipo),
      usuario: limpiarTexto(req.get('x-usuario') || req.query.usuario),
      navegador: req.get('user-agent'),
    });
    if (DNS_INVERSO) dnsInverso(ip).then((h) => { try { almacen.actualizarHostInverso(id, h); } catch {} });
  } catch (e) {
    console.error('No se pudo registrar la consulta en el log:', e.message);
  }
}

function enmascarar(id) {
  if (!id || MOSTRAR_ID_COMPLETA) return id;
  const s = String(id);
  return s.length > 4 ? s.slice(0, 2) + '•'.repeat(s.length - 4) + s.slice(-2) : s;
}

// Superintendencia (encuentra.ec): FUENTE_SUPERCIAS = auto | directo | claude
//  - auto: intenta la lectura directa; si el sitio la rechaza (403/429/503) usa Claude.
//    Tras un rechazo, durante 1 hora va directo a Claude para no repetir intentos fallidos.
const MODO_SUPERCIAS = (process.env.FUENTE_SUPERCIAS || 'auto').toLowerCase();
let directoBloqueadoHasta = 0;

async function consultarSupercias(ruc) {
  if (MODO_SUPERCIAS === 'claude') return seguro('encuentra.ec', () => encuentraClaude.consultar(ruc));
  const usarDirecto = MODO_SUPERCIAS === 'directo' || Date.now() > directoBloqueadoHasta || process.env.MODO_DEMO === '1';
  if (usarDirecto) {
    const r = await seguro('encuentra.ec', () => encuentra.consultar(ruc));
    if (r.ok || MODO_SUPERCIAS === 'directo' || ![403, 429, 503].includes(r.status)) return r;
    directoBloqueadoHasta = Date.now() + 3600_000;
    console.log(`encuentra.ec rechazó la consulta directa (${r.status}); se usa Claude durante la próxima hora.`);
  }
  return seguro('encuentra.ec', () => encuentraClaude.consultar(ruc));
}

async function seguro(fuente, fn) {
  try {
    return await fn();
  } catch (e) {
    const tiempo = e && (e.name === 'TimeoutError' || e.name === 'AbortError');
    return { ok: false, fuente, error: tiempo ? 'La fuente no respondió a tiempo.' : 'No se pudo conectar con la fuente.' };
  }
}

app.get('/api/consulta/:id', limitador, async (req, res) => {
  const ident = normalizarIdentificacion(req.params.id);
  const ingresada = String(req.params.id || '').replace(/\D/g, '');
  if (!ident.ok) {
    registrarConsulta(req, { identificacion: ingresada, resultado: 'invalida' });
    return res.status(400).json({ ok: false, error: ident.error });
  }

  // Caché persistente por RUC (CACHE_HORAS, 720 h = 30 días por defecto). "Actualizar" (?refrescar=1) la omite.
  let enCache = null;
  if (req.query.refrescar !== '1') {
    try { enCache = almacen.leerCache(ident.ruc); } catch (e) { console.error('Error leyendo la caché:', e.message); }
  }
  if (enCache) {
    registrarConsulta(req, { identificacion: ingresada, ruc: ident.ruc, nombreEmpresa: enCache.respuesta.razonSocial, resultado: 'cache' });
    return res.json({
      ...enCache.respuesta,
      desdeCache: true,
      cacheVence: new Date(enCache.guardado + almacen.CACHE_HORAS * 3600_000).toISOString(),
    });
  }

  const [r1, r2] = await Promise.all([
    consultarSupercias(ident.ruc),
    seguro('cipherbyte', () => cipherbyte.consultar(ident.ruc)),
  ]);

  const sc = r1.ok ? r1.datos : null;
  const sri = r2.ok ? r2.datos : null;
  if (sri) {
    sri.representantesLegales = sri.representantesLegales.map((r) => ({ ...r, identificacion: enmascarar(r.identificacion) }));
  }

  const respuesta = {
    ok: Boolean(sc || sri),
    ruc: ident.ruc,
    tipoIdentificacion: ident.tipo,
    advertencias: ident.advertencias,
    consultadoEn: new Date().toISOString(),
    razonSocial: (sri && sri.razonSocial) || (sc && (sc.razonSocial || sc.nombre)) || null,
    fuentes: {
      encuentra: { ok: r1.ok, url: r1.url || null, error: r1.ok ? null : r1.error, datos: sc },
      cipherbyte: { ok: r2.ok, url: r2.url || null, error: r2.ok ? null : r2.error, datos: sri },
    },
    comparacion: comparar(sri, sc),
    alertas: alertas(sri, sc),
  };

  if (!respuesta.ok) {
    registrarConsulta(req, { identificacion: ingresada, ruc: ident.ruc, resultado: 'sin_datos' });
    respuesta.error = 'Ninguna de las dos fuentes devolvió información para esta identificación.';
    return res.status(404).json(respuesta);
  }
  registrarConsulta(req, { identificacion: ingresada, ruc: ident.ruc, nombreEmpresa: respuesta.razonSocial, resultado: 'consultado' });
  // Si ambas fuentes respondieron se guarda por CACHE_HORAS; si una falló, solo 1 hora para reintentarla pronto.
  try { almacen.guardarCache(ident.ruc, respuesta, r1.ok && r2.ok); } catch (e) { console.error('Error guardando la caché:', e.message); }
  res.json(respuesta);
});

// ---------- descarga del log de consultas ----------
// GET /api/log?formato=csv|json&desde=2026-12-01&hasta=2026-12-31&ruc=...&limite=1000
// Si se definió LOG_TOKEN, exige la clave: cabecera "Authorization: Bearer <clave>" o ?token=<clave>
const CAMPOS_LOG = ['id', 'fecha', 'identificacion', 'ruc', 'nombre_empresa', 'resultado', 'ip', 'equipo', 'usuario', 'host_inverso', 'navegador'];
app.get('/api/log', (req, res) => {
  if (LOG_TOKEN) {
    const enviado = (req.get('authorization') || '').replace(/^Bearer\s+/i, '') || req.query.token;
    if (enviado !== LOG_TOKEN) return res.status(401).json({ ok: false, requiereClave: true, error: enviado ? 'Clave incorrecta.' : 'Ingrese la clave del log.' });
  }

  const filas = almacen.listarLog({ desde: req.query.desde, hasta: req.query.hasta, ruc: req.query.ruc, limite: req.query.limite });
  if (req.query.formato === 'csv') {
    const celda = (v) => {
      if (v == null) return '';
      let s = String(v);
      if (/^[=+\-@]/.test(s)) s = "'" + s; // evita fórmulas al abrir en Excel
      return /[";\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
    };
    const csv = '\ufeff' + [CAMPOS_LOG.join(';'), ...filas.map((f) => CAMPOS_LOG.map((c) => celda(f[c])).join(';'))].join('\r\n');
    res.set('Content-Type', 'text/csv; charset=utf-8');
    res.set('Content-Disposition', `attachment; filename="log-consultas-${new Date().toISOString().slice(0, 10)}.csv"`);
    return res.send(csv);
  }
  res.json({ ok: true, total: filas.length, consultas: filas });
});

if (DEPURACION) {
  // Muestra cómo se lee la ficha de encuentra.ec (útil si el sitio cambia de diseño)
  app.get('/api/depurar/encuentra/:id', async (req, res) => {
    const ident = normalizarIdentificacion(req.params.id);
    if (!ident.ok) return res.status(400).json(ident);
    res.json(await encuentra.depurar(ident.ruc));
  });
}

if (DEPURACION) {
  // Última respuesta de Claude: tipo de bloques, motivo de parada, uso de tokens y texto devuelto
  app.get('/api/depurar/claude', (req, res) => res.json(encuentraClaude.diagnostico() || { mensaje: 'Aún no hay consultas a Claude.' }));
}

app.get('/api/salud', (req, res) => res.json({
  ok: true,
  modoDemo: process.env.MODO_DEMO === '1',
  fuenteSupercias: MODO_SUPERCIAS,
  claudeConfigurado: Boolean(process.env.ANTHROPIC_API_KEY),
  directoBloqueado: Date.now() < directoBloqueadoHasta,
  almacen: (() => { try { return almacen.estado(); } catch (e) { return { error: e.message }; } })(),
}));

app.use(express.static(path.join(__dirname, 'public'), { maxAge: '1h' }));

app.listen(PUERTO, '0.0.0.0', () => {
  console.log(`Consulta RUC escuchando en http://localhost:${PUERTO}${process.env.MODO_DEMO === '1' ? '  (MODO DEMO)' : ''}`);
});
