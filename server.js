// Consulta de empresas por RUC: cruza encuentra.ec (Superintendencia de Compañías)
// y cipherbyte (SRI). Ejecutar:  npm start   ·   Modo demostración:  npm run demo

const path = require('path');
const express = require('express');
const { normalizarIdentificacion } = require('./src/identificacion');
const encuentra = require('./src/sources/encuentra');
const encuentraClaude = require('./src/sources/encuentra-claude');
const cipherbyte = require('./src/sources/cipherbyte');
const { comparar, alertas } = require('./src/analisis');

const PUERTO = Number(process.env.PORT || 3000);
const CACHE_MINUTOS = Number(process.env.CACHE_MINUTOS || 60);
const LIMITE_POR_MINUTO = Number(process.env.LIMITE_POR_MINUTO || 20);
const MOSTRAR_ID_COMPLETA = process.env.MOSTRAR_ID_COMPLETA === '1';
const DEPURACION = process.env.DEPURACION === '1';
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

// ---------- caché en memoria ----------
const cache = new Map();
function desdeCache(ruc) {
  const e = cache.get(ruc);
  if (e && Date.now() - e.t < CACHE_MINUTOS * 60_000) return e.v;
  cache.delete(ruc);
  return null;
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
  if (!ident.ok) return res.status(400).json({ ok: false, error: ident.error });

  const enCache = req.query.refrescar === '1' ? null : desdeCache(ident.ruc);
  if (enCache) return res.json({ ...enCache, desdeCache: true });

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
    respuesta.error = 'Ninguna de las dos fuentes devolvió información para esta identificación.';
    return res.status(404).json(respuesta);
  }
  cache.set(ident.ruc, { t: Date.now(), v: respuesta });
  if (cache.size > 2000) cache.delete(cache.keys().next().value);
  res.json(respuesta);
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
}));

app.use(express.static(path.join(__dirname, 'public'), { maxAge: '1h' }));

app.listen(PUERTO, '0.0.0.0', () => {
  console.log(`Consulta RUC escuchando en http://localhost:${PUERTO}${process.env.MODO_DEMO === '1' ? '  (MODO DEMO)' : ''}`);
});
