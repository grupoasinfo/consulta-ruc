// Fuente 2: cipherbyte (datos del SRI casi en tiempo real, en JSON).
// Endpoint de prueba publicado por el proveedor. Para producción se debe solicitar
// acceso a su API y configurar CIPHERBYTE_URL / CIPHERBYTE_TOKEN.

const fs = require('fs');
const path = require('path');
const { obtener } = require('../http');

const BASE = process.env.CIPHERBYTE_URL || 'https://aggregator.cipherbyte.ec/company/';
const TOKEN = process.env.CIPHERBYTE_TOKEN || '';

function siNo(v) {
  if (v === null || v === undefined) return null;
  const s = String(v).trim().toUpperCase();
  if (s === 'SI' || s === 'SÍ' || s === 'S' || s === 'TRUE') return true;
  if (s === 'NO' || s === 'N' || s === 'FALSE') return false;
  return null;
}

function fechaISO(v) {
  if (!v) return null;
  const m = String(v).match(/^(\d{4}-\d{2}-\d{2})/);
  return m ? m[1] : String(v);
}

function normalizar(json) {
  const fechas = json.informacionFechasContribuyente || {};
  const establecimientos = (json.establecimientos || []).map((e) => ({
    numero: e.numeroEstablecimiento || null,
    tipo: e.tipoEstablecimiento || null,
    matriz: siNo(e.matriz) === true,
    nombreComercial: e.nombreFantasiaComercial || null,
    direccion: (e.direccionCompleta || '').replace(/\s*\/\s*$/, '').replace(/\s+/g, ' ').trim() || null,
    estado: e.estado || null,
  }));
  establecimientos.sort((a, b) => String(a.numero).localeCompare(String(b.numero)));

  return {
    ruc: json.numeroRuc || null,
    razonSocial: json.razonSocial || null,
    estado: json.estadoContribuyenteRuc || null,
    tipoContribuyente: json.tipoContribuyente || null,
    regimen: json.regimen || null,
    categoria: json.categoria || null,
    actividadPrincipal: json.actividadEconomicaPrincipal || null,
    ciiu: json.ciiu || null,
    tipoGasto: json.tipoGasto || null,
    obligadoContabilidad: siNo(json.obligadoLlevarContabilidad),
    agenteRetencion: siNo(json.agenteRetencion),
    contribuyenteEspecial: siNo(json.contribuyenteEspecial),
    contribuyenteFantasma: siNo(json.contribuyenteFantasma),
    transaccionesInexistentes: siNo(json.transaccionesInexistente),
    motivoCancelacionSuspension: json.motivoCancelacionSuspension || null,
    fechaInicioActividades: fechaISO(fechas.fechaInicioActividades),
    fechaCese: fechaISO(fechas.fechaCese),
    fechaReinicioActividades: fechaISO(fechas.fechaReinicioActividades),
    fechaActualizacionSRI: fechas.fechaActualizacion || null,
    fechaConsultaFuente: json.fechaUltimaActualizacion || null,
    representantesLegales: (json.representantesLegales || []).map((r) => ({
      identificacion: r.identificacion || null,
      nombre: r.nombre || null,
    })),
    establecimientos,
    resumenEstablecimientos: {
      total: establecimientos.length,
      abiertos: establecimientos.filter((e) => /ABIERT/i.test(e.estado || '')).length,
      cerrados: establecimientos.filter((e) => /CERRAD/i.test(e.estado || '')).length,
    },
  };
}

async function consultar(ruc) {
  const url = BASE + encodeURIComponent(ruc);

  if (process.env.MODO_DEMO === '1') {
    const archivo = path.join(__dirname, '..', '..', 'fixtures', `cipherbyte-${ruc}.json`);
    if (!fs.existsSync(archivo)) return { ok: false, fuente: 'cipherbyte', url, error: 'Sin datos de demostración para este RUC.' };
    return { ok: true, fuente: 'cipherbyte', url, datos: normalizar(JSON.parse(fs.readFileSync(archivo, 'utf8'))) };
  }

  const headers = { Accept: 'application/json' };
  if (TOKEN) headers.Authorization = `Bearer ${TOKEN}`;

  const resp = await obtener(url, { headers });
  if (resp.status === 404) return { ok: false, fuente: 'cipherbyte', url, error: 'RUC no encontrado en el SRI.' };
  if (!resp.ok) return { ok: false, fuente: 'cipherbyte', url, error: `La fuente respondió ${resp.status}.` };

  let json;
  try {
    json = JSON.parse(resp.texto);
  } catch {
    return { ok: false, fuente: 'cipherbyte', url, error: 'La fuente no devolvió JSON válido.' };
  }
  if (!json || !json.numeroRuc) {
    return { ok: false, fuente: 'cipherbyte', url, error: json && json.message ? json.message : 'RUC no encontrado en el SRI.' };
  }
  return { ok: true, fuente: 'cipherbyte', url, datos: normalizar(json) };
}

module.exports = { consultar, normalizar };
