// Fuente 1 (vía Claude): cuando encuentra.ec rechaza las consultas directas del servidor,
// se le pide a Claude (API de Anthropic, herramienta web_fetch) que lea la ficha pública
// y devuelva los datos en JSON con la misma estructura que el lector directo.
//
// Requisitos: variable ANTHROPIC_API_KEY y la herramienta "web fetch" habilitada en
// la Claude Console (Settings → Capabilities). Si encuentra.ec no permite el acceso de
// Claude, se informa el error tal cual: no se intenta forzar el acceso.

const API_URL = process.env.ANTHROPIC_API_URL || 'https://api.anthropic.com/v1/messages';
const MODELO = process.env.CLAUDE_MODELO || 'claude-haiku-5-5';
const TIMEOUT_MS = Number(process.env.CLAUDE_TIMEOUT_MS || 90000);
const HORAS_CACHE = Number(process.env.CACHE_SUPERCIAS_HORAS || 24);
const BASE = process.env.ENCUENTRA_URL || 'https://encuentra.ec/empresa/';

const cache = new Map();
let ultimoDiagnostico = null;

const ESQUEMA = `{
  "rucEncontrado": "string (RUC que aparece en la ficha)",
  "nombre": "string|null (título de la ficha)",
  "razonSocial": "string|null",
  "nombresComerciales": "string|null",
  "expediente": "string|null",
  "tipoCompania": "string|null",
  "segmento": "string|null",
  "situacion": "string|null",
  "fechaConstitucion": "YYYY-MM-DD|null",
  "inicioActividades": "YYYY-MM-DD|null",
  "capitalSuscrito": "number|null",
  "ultimoBalance": "number|null (año)",
  "actividad": "string|null (descripción de la actividad de la Superintendencia)",
  "ciiu": "string|null (código, ej. G4721.09)",
  "direccion": "string|null",
  "telefono": "string|null",
  "tributario": {
    "fechaCorte": "YYYY-MM-DD|null (fecha de actualización de los datos del SRI en la ficha)",
    "estadoRuc": "string|null",
    "contribuyenteFantasma": "boolean|null",
    "transaccionesInexistentes": "boolean|null",
    "regimen": "string|null",
    "obligadoContabilidad": "boolean|null",
    "agenteRetencion": "boolean|null",
    "contribuyenteEspecial": "boolean|null"
  },
  "indicadores": {
    "liquidezCorriente": "number|null",
    "endeudamientoPct": "number|null (porcentaje, ej. 30.7)",
    "margenNetoPct": "number|null",
    "roePct": "number|null",
    "variacionIngresosPct": "number|null"
  },
  "estadoResultados": { "ingresos": "number|null", "costoVentas": "number|null", "gastos": "number|null", "resultadoNeto": "number|null" },
  "balance": { "activoCorriente": "number|null", "activoNoCorriente": "number|null", "totalActivo": "number|null",
               "pasivoCorriente": "number|null", "pasivoNoCorriente": "number|null", "patrimonio": "number|null" },
  "series": [ { "anio": "number", "ingresos": "number|null", "resultadoNeto": "number|null", "activo": "number|null", "patrimonio": "number|null", "empleados": "number|null" } ],
  "posicionRelativa": [ "string (frases de posición relativa, tal como aparecen)" ],
  "establecimientos": { "total": "number", "abiertos": "number", "cerrados": "number" } | null
}`;

function instrucciones(url) {
  return `Lee la ficha pública de la empresa en ${url} usando la herramienta web_fetch (una sola vez).

Devuelve ÚNICAMENTE un objeto JSON válido, sin texto adicional ni bloques de código, con esta estructura:
${ESQUEMA}

Reglas:
- Copia los datos tal como aparecen en la página. No inventes ni estimes: si un dato no aparece, usa null.
- IMPORTANTE: números JSON sin separador de miles y con punto decimal: 16601947 (no 16.601.947 ni "$ 16.601.947"), 1.24 (no 1,24), 76.4 para 76,4 %.
- Si un año no tiene dato de empleados ("—"), usa null.
- "series": una fila por cada año de la tabla de series anuales, en orden ascendente.
- Si la página no existe, no corresponde a una empresa o no se puede leer, devuelve {"error": "motivo breve"}.`;
}

/**
 * Corrige los errores más comunes al copiar cifras ecuatorianas en JSON:
 * 16.601.947 -> 16601947 · 1,24 -> 1.24 · "$ 662.959" se deja como texto (lo normaliza n()).
 * También quita comas finales y comentarios de línea.
 */
function repararJson(txt) {
  return txt
    .replace(/\/\/[^\n"]*$/gm, '')
    .replace(/(:\s*-?)(\d{1,3}(?:\.\d{3})+)(,\d+)?(?=\s*[,}\]\n])/g, (m, pre, ent, dec) => pre + ent.replace(/\./g, '') + (dec ? '.' + dec.slice(1) : ''))
    .replace(/(:\s*-?\d+),(\d+)(?=\s*[,}\]\n])/g, '$1.$2')
    .replace(/,(\s*[}\]])/g, '$1');
}

/** Devuelve los objetos JSON de primer nivel (llaves balanceadas) que aparecen en un texto. */
function objetosJson(texto) {
  const t = String(texto || '').replace(/```(?:json)?/gi, '');
  const encontrados = [];
  for (let i = 0; i < t.length; i++) {
    if (t[i] !== '{') continue;
    let prof = 0, enCadena = false, escape = false;
    for (let j = i; j < t.length; j++) {
      const c = t[j];
      if (enCadena) {
        if (escape) escape = false;
        else if (c === '\\') escape = true;
        else if (c === '"') enCadena = false;
        continue;
      }
      if (c === '"') enCadena = true;
      else if (c === '{') prof++;
      else if (c === '}' && --prof === 0) {
        const crudo = t.slice(i, j + 1);
        let obj = null;
        try { obj = JSON.parse(crudo); } catch { try { obj = JSON.parse(repararJson(crudo)); } catch { /* no es JSON */ } }
        if (obj) encontrados.push(obj);
        i = j;
        break;
      }
    }
  }
  return encontrados;
}

/** Elige el JSON con los datos de la ficha (el último que tenga campos esperados, o un {error}). */
function extraerJson(texto) {
  const objs = objetosJson(texto);
  const conDatos = objs.filter((o) => o && (o.rucEncontrado || o.razonSocial || o.series || o.estadoResultados));
  if (conDatos.length) return conDatos[conDatos.length - 1];
  const conError = objs.filter((o) => o && o.error);
  return conError.length ? conError[conError.length - 1] : null;
}

const n = (v) => {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v !== 'string' || !v.trim()) return null;
  let t = v.replace(/[$\s%\u00a0]/g, '').replace(/\u2212/g, '-');
  if (/^-?\d{1,3}(\.\d{3})+(,\d+)?$/.test(t)) t = t.replace(/\./g, '').replace(',', '.');
  else if (/^-?\d+,\d+$/.test(t)) t = t.replace(',', '.');
  return Number.isFinite(Number(t)) ? Number(t) : null;
};
const b = (v) => (v === true || v === false ? v : null);
const s = (v) => (v === null || v === undefined || v === '' ? null : String(v));
const f = (v) => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null);

/** Normaliza y valida lo que devuelve Claude a la estructura que usa la aplicación. */
function normalizar(j, urlFicha) {
  const t = j.tributario || {};
  const ind = j.indicadores || {};
  const er = j.estadoResultados || {};
  const bal = j.balance || {};
  const series = (Array.isArray(j.series) ? j.series : [])
    .map((x) => ({ anio: n(x.anio), ingresos: n(x.ingresos), resultadoNeto: n(x.resultadoNeto), activo: n(x.activo), patrimonio: n(x.patrimonio), empleados: n(x.empleados) }))
    .filter((x) => x.anio && x.anio > 1900 && x.anio < 2100)
    .sort((a, c) => a.anio - c.anio);
  const est = j.establecimientos && n(j.establecimientos.total) !== null
    ? { total: n(j.establecimientos.total), abiertos: n(j.establecimientos.abiertos), cerrados: n(j.establecimientos.cerrados) }
    : null;

  const datos = {
    nombre: s(j.nombre),
    razonSocial: s(j.razonSocial),
    nombresComerciales: s(j.nombresComerciales),
    expediente: s(j.expediente),
    tipoCompania: s(j.tipoCompania),
    segmento: s(j.segmento),
    situacion: s(j.situacion),
    fechaConstitucion: f(j.fechaConstitucion),
    inicioActividades: f(j.inicioActividades),
    capitalSuscrito: n(j.capitalSuscrito),
    ultimoBalance: n(j.ultimoBalance),
    actividad: s(j.actividad),
    ciiu: s(j.ciiu),
    direccion: s(j.direccion),
    telefono: s(j.telefono),
    tributario: {
      fechaCorte: f(t.fechaCorte),
      estadoRuc: s(t.estadoRuc),
      contribuyenteFantasma: b(t.contribuyenteFantasma),
      transaccionesInexistentes: b(t.transaccionesInexistentes),
      regimen: s(t.regimen),
      obligadoContabilidad: b(t.obligadoContabilidad),
      agenteRetencion: b(t.agenteRetencion),
      contribuyenteEspecial: b(t.contribuyenteEspecial),
    },
    indicadores: {
      liquidezCorriente: n(ind.liquidezCorriente),
      endeudamientoPct: n(ind.endeudamientoPct),
      margenNetoPct: n(ind.margenNetoPct),
      roePct: n(ind.roePct),
      variacionIngresosPct: n(ind.variacionIngresosPct),
    },
    estadoResultados: { ingresos: n(er.ingresos), costoVentas: n(er.costoVentas), gastos: n(er.gastos), resultadoNeto: n(er.resultadoNeto) },
    balance: {
      activoCorriente: n(bal.activoCorriente), activoNoCorriente: n(bal.activoNoCorriente), totalActivo: n(bal.totalActivo),
      pasivoCorriente: n(bal.pasivoCorriente), pasivoNoCorriente: n(bal.pasivoNoCorriente), patrimonio: n(bal.patrimonio),
    },
    series,
    posicionRelativa: (Array.isArray(j.posicionRelativa) ? j.posicionRelativa : []).map(s).filter(Boolean).slice(0, 5),
    establecimientos: est,
    urlFicha,
    obtenidoVia: 'Claude (web_fetch)',
  };

  const ultimo = series[series.length - 1];
  if (ultimo) {
    if (datos.estadoResultados.ingresos === null) datos.estadoResultados.ingresos = ultimo.ingresos;
    if (datos.estadoResultados.resultadoNeto === null) datos.estadoResultados.resultadoNeto = ultimo.resultadoNeto;
    if (datos.balance.totalActivo === null) datos.balance.totalActivo = ultimo.activo;
    if (datos.balance.patrimonio === null) datos.balance.patrimonio = ultimo.patrimonio;
    if (datos.ultimoBalance === null) datos.ultimoBalance = ultimo.anio;
  }
  return datos;
}

function errorDeFetch(contenido) {
  for (const bloque of contenido || []) {
    if (/web_fetch_tool_result/.test(bloque.type || '') && bloque.content && /error/i.test(bloque.content.type || '')) {
      const codigo = bloque.content.error_code;
      const mensajes = {
        url_not_allowed: 'encuentra.ec no permite el acceso de Claude a esta página (o está restringido en la configuración de la organización).',
        url_not_accessible: 'La ficha de encuentra.ec no está disponible (la compañía puede no existir en la Superintendencia).',
        too_many_requests: 'Demasiadas consultas a Claude en este momento. Intente en unos segundos.',
        unavailable: 'El servicio de lectura web de Claude no está disponible temporalmente.',
      };
      return mensajes[codigo] || `Claude no pudo leer la ficha (${codigo}).`;
    }
  }
  return null;
}

async function llamarClaude(mensajes) {
  const resp = await fetch(API_URL, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-api-key': process.env.ANTHROPIC_API_KEY,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify({
      model: MODELO,
      max_tokens: 8192,
      tools: [{
        type: 'web_fetch_20250910',
        name: 'web_fetch',
        max_uses: 2,
        allowed_domains: ['encuentra.ec'],
        max_content_tokens: 40000,
      }],
      messages: mensajes,
    }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const cuerpo = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    const detalle = cuerpo && cuerpo.error && cuerpo.error.message ? cuerpo.error.message : `HTTP ${resp.status}`;
    const e = new Error(detalle);
    e.status = resp.status;
    throw e;
  }
  return cuerpo;
}

async function consultar(ruc) {
  const url = BASE + ruc + '/';
  if (!process.env.ANTHROPIC_API_KEY) {
    return { ok: false, fuente: 'encuentra.ec', url, error: 'Falta configurar ANTHROPIC_API_KEY para consultar la Superintendencia a través de Claude.' };
  }

  const guardado = cache.get(ruc);
  if (guardado && Date.now() - guardado.t < HORAS_CACHE * 3600_000) return guardado.v;

  const mensajes = [{ role: 'user', content: instrucciones(url) }];
  let respuesta;
  try {
    respuesta = await llamarClaude(mensajes);
    // Las herramientas del servidor pueden pausar el turno; se continúa hasta 2 veces
    for (let i = 0; i < 2 && respuesta.stop_reason === 'pause_turn'; i++) {
      mensajes.push({ role: 'assistant', content: respuesta.content });
      respuesta = await llamarClaude(mensajes);
    }
  } catch (e) {
    const tiempo = e.name === 'TimeoutError' || e.name === 'AbortError';
    let error = tiempo ? 'Claude no respondió a tiempo.' : `Error de la API de Claude: ${e.message}`;
    if (e.status === 401) error = 'La clave ANTHROPIC_API_KEY no es válida.';
    if (e.status === 400 && /fetch/i.test(e.message)) error = 'La herramienta web fetch no está habilitada en la Claude Console (Settings → Capabilities).';
    return { ok: false, fuente: 'encuentra.ec', url, error };
  }

  const errFetch = errorDeFetch(respuesta.content);
  const texto = (respuesta.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('\n');
  const json = extraerJson(texto);
  ultimoDiagnostico = {
    ruc,
    fecha: new Date().toISOString(),
    modelo: MODELO,
    stop_reason: respuesta.stop_reason,
    bloques: (respuesta.content || []).map((c) => c.type + (c.content && c.content.type ? ':' + c.content.type : '') + (c.content && c.content.error_code ? ':' + c.content.error_code : '')),
    uso: respuesta.usage || null,
    errorFetch: errFetch,
    jsonEncontrado: Boolean(json),
    texto: texto.slice(0, 4000),
  };
  if (!json) {
    console.log('[claude] respuesta sin JSON:', JSON.stringify({ ...ultimoDiagnostico, texto: texto.slice(0, 600) }));
    let error = errFetch || 'Claude no devolvió datos interpretables.';
    if (!errFetch && respuesta.stop_reason === 'max_tokens') error = 'La respuesta de Claude se cortó por longitud.';
    if (!errFetch && respuesta.stop_reason === 'pause_turn') error = 'Claude no terminó de leer la ficha a tiempo.';
    return { ok: false, fuente: 'encuentra.ec', url, error };
  }
  if (json.error) return { ok: false, fuente: 'encuentra.ec', url, error: errFetch || `Ficha no disponible: ${json.error}` };

  const rucFicha = String(json.rucEncontrado || '').replace(/\D/g, '');
  if (rucFicha && rucFicha !== ruc) {
    return { ok: false, fuente: 'encuentra.ec', url, error: 'La ficha leída no corresponde al RUC consultado.' };
  }

  const datos = normalizar(json, url);
  const campos = [datos.razonSocial, datos.capitalSuscrito, datos.fechaConstitucion, datos.actividad, datos.series.length || null].filter((v) => v !== null).length;
  if (campos < 2) return { ok: false, fuente: 'encuentra.ec', url, error: 'La ficha no contenía datos suficientes.' };

  const resultado = { ok: true, fuente: 'encuentra.ec', url, datos, uso: respuesta.usage || null };
  cache.set(ruc, { t: Date.now(), v: resultado });
  if (cache.size > 5000) cache.delete(cache.keys().next().value);
  return resultado;
}

function diagnostico() {
  return ultimoDiagnostico;
}

module.exports = { consultar, normalizar, extraerJson, errorDeFetch, diagnostico };
