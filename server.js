// Consulta de empresas por RUC: cruza encuentra.ec (Superintendencia de Compañías)
// y cipherbyte (SRI). Ejecutar:  npm start   ·   Modo demostración:  npm run demo

const path = require('path');
const express = require('express');
const { normalizarIdentificacion } = require('./src/identificacion');
const encuentra = require('./src/sources/encuentra');
const cipherbyte = require('./src/sources/cipherbyte');
const { comparar, alertas } = require('./src/analisis');

const PUERTO = Number(process.env.PORT || 3000);
const CACHE_MINUTOS = Number(process.env.CACHE_MINUTOS || 60);
const LIMITE_POR_MINUTO = Number(process.env.LIMITE_POR_MINUTO || 20);
const MOSTRAR_ID_COMPLETA = process.env.MOSTRAR_ID_COMPLETA === '1';
const DEPURACION = process.env.DEPURACION === '1';

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);

app.use((req, res, next) => {
  res.set({
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'SAMEORIGIN',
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
    seguro('encuentra.ec', () => encuentra.consultar(ident.ruc)),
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

app.get('/api/salud', (req, res) => res.json({ ok: true, modoDemo: process.env.MODO_DEMO === '1' }));

app.use(express.static(path.join(__dirname, 'public'), { maxAge: '1h' }));

app.listen(PUERTO, () => {
  console.log(`Consulta RUC escuchando en http://localhost:${PUERTO}${process.env.MODO_DEMO === '1' ? '  (MODO DEMO)' : ''}`);
});
