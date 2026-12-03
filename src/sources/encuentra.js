// Fuente 1: encuentra.ec (datos societarios y financieros de la Superintendencia de
// Compañías, más un resumen tributario del SRI).
//
// encuentra.ec no publica una API: se lee la ficha HTML pública
// https://encuentra.ec/empresa/{RUC}/  (redirige a la URL con el nombre).
// El análisis se hace por ETIQUETAS de texto ("Capital suscrito", "Ingresos"…),
// no por clases CSS, para que tolere cambios de diseño. Si el sitio cambia sus
// etiquetas, ajústelas en ETIQUETAS y verifique con /api/depurar/encuentra/{RUC}.

const fs = require('fs');
const path = require('path');
const cheerio = require('cheerio');
const { obtener } = require('../http');

const BASE = process.env.ENCUENTRA_URL || 'https://encuentra.ec/empresa/';

const MESES = {
  enero: 1, febrero: 2, marzo: 3, abril: 4, mayo: 5, junio: 6, julio: 7,
  agosto: 8, septiembre: 9, setiembre: 9, octubre: 10, noviembre: 11, diciembre: 12,
};

// ---------- utilidades de texto ----------

function sinTildes(s) {
  return String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '');
}
function clave(s) {
  return sinTildes(s).toLowerCase().replace(/[  \r\n]+/g, ' ').replace(/ *\t */g, '\t').replace(/[:：]\s*$/, '').trim();
}

/** Convierte "$568.352", "568 352", "1.234,56", "30,7 %", "−4,0 %" a número. */
function numero(texto) {
  if (texto === null || texto === undefined) return null;
  let s = String(texto).replace(/−/g, '-').replace(/ /g, ' ');
  const m = s.match(/-?\s*\$?\s*-?\d[\d.,\s]*/);
  if (!m) return null;
  s = m[0].replace(/[$\s]/g, '');
  const negativo = s.includes('-');
  s = s.replace(/-/g, '');
  if (s.includes(',')) {
    s = s.replace(/\./g, '').replace(',', '.');
  } else if (/^\d{1,3}(\.\d{3})+$/.test(s)) {
    s = s.replace(/\./g, '');
  }
  const n = Number(s);
  if (!Number.isFinite(n)) return null;
  return negativo ? -n : n;
}

function fecha(texto) {
  if (!texto) return null;
  const t = sinTildes(String(texto)).toLowerCase();
  let m = t.match(/(\d{1,2})\s+de\s+([a-z]+)\s+(?:de|del)\s+(\d{4})/);
  if (m && MESES[m[2]]) return `${m[3]}-${String(MESES[m[2]]).padStart(2, '0')}-${m[1].padStart(2, '0')}`;
  m = t.match(/(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (m) return `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
  m = t.match(/(\d{4})-(\d{2})-(\d{2})/);
  if (m) return m[0];
  return null;
}

function siNo(texto) {
  if (texto === null || texto === undefined) return null;
  const t = clave(texto);
  if (/^(si|sí|yes|activo)\b/.test(t)) return true;
  if (/^no\b/.test(t)) return false;
  return null;
}

function limpiarEtiqueta(valor) {
  if (!valor) return valor;
  return valor.replace(/^(descripci[oó]n|actividad(?: econ[oó]mica)?)\s*:\s*/i, '').trim();
}

// ---------- extracción de líneas ----------

const BLOQUES = 'p,div,section,article,header,li,dt,dd,h1,h2,h3,h4,h5,h6,tr,table,ul,ol,dl,figcaption,caption';

function lineasDeTexto($) {
  $('script,style,noscript,svg,nav,footer,iframe,form').remove();
  $('br').replaceWith('\n');
  $('td,th').each((_, el) => { $(el).append('\t'); });
  $(BLOQUES).each((_, el) => { $(el).append('\n'); });
  const texto = $('main').length ? $('main').text() : $('body').text();
  return texto
    .split('\n')
    .map((l) => l.replace(/[  ]+/g, ' ').replace(/\t+\s*$/, '').trim())
    .filter((l) => l.length > 0);
}

/**
 * Busca el valor de una etiqueta. Acepta:
 *   "Etiqueta: valor" | "Etiqueta<TAB>valor" | "Etiqueta" seguido del valor en la línea siguiente.
 */
function crearBuscador(lineas) {
  const claves = lineas.map(clave);
  return function buscar(etiquetas, { desde = 0 } = {}) {
    for (const etq of etiquetas) {
      const e = clave(etq);
      for (let i = desde; i < lineas.length; i++) {
        const c = claves[i];
        if (c === e) {
          const sig = lineas[i + 1];
          if (sig !== undefined) return sig.replace(/\t/g, ' ').trim();
        }
        if (c.startsWith(e + ':') || c.startsWith(e + ' :') || c.startsWith(e + '\t')) {
          const resto = lineas[i].slice(lineas[i].search(/[:\t]/) + 1).replace(/\t/g, ' ').trim();
          if (resto) return resto;
          const sig = lineas[i + 1];
          if (sig !== undefined) return sig.replace(/\t/g, ' ').trim();
        }
      }
    }
    return null;
  };
}

// ---------- tabla de series anuales ----------

function leerSeries($) {
  let mejor = null;
  $('table').each((_, tabla) => {
    const filas = $(tabla).find('tr').toArray().map((tr) =>
      $(tr).find('th,td').toArray().map((c) => $(c).text().replace(/\s+/g, ' ').trim())
    ).filter((f) => f.length > 0);
    if (filas.length < 2) return;
    const enc = filas[0].map(clave);
    const idx = (re) => enc.findIndex((h) => re.test(h));
    const col = {
      anio: idx(/^(ejercicio|ano|año|periodo)/),
      ingresos: idx(/ingres|ventas/),
      neto: idx(/resultado|utilidad|neto/),
      activo: idx(/^activo/),
      patrimonio: idx(/patrimon/),
      empleados: idx(/emplead|trabajador/),
    };
    if (col.ingresos < 0 || col.patrimonio < 0) return;
    if (col.anio < 0) col.anio = 0;
    const series = filas.slice(1).map((f) => ({
      anio: Number((f[col.anio] || '').match(/\d{4}/)?.[0]) || null,
      ingresos: numero(f[col.ingresos]),
      resultadoNeto: col.neto >= 0 ? numero(f[col.neto]) : null,
      activo: col.activo >= 0 ? numero(f[col.activo]) : null,
      patrimonio: numero(f[col.patrimonio]),
      empleados: col.empleados >= 0 ? numero(f[col.empleados]) : null,
    })).filter((s) => s.anio);
    if (!mejor || series.length > mejor.length) mejor = series;
  });
  return (mejor || []).sort((a, b) => a.anio - b.anio);
}

// ---------- análisis de la ficha ----------

function analizarFicha(html, urlFinal) {
  const $ = cheerio.load(html);
  const titulo = $('h1').first().text().replace(/\s+/g, ' ').trim()
    || ($('title').text().split('·')[0] || '').trim() || null;
  const series = leerSeries($);
  const lineas = lineasDeTexto($);
  const buscar = crearBuscador(lineas);
  const textoCompleto = lineas.join('\n');

  const capital = buscar(['Capital suscrito']);
  const constitucion = buscar(['Fecha de constitución', 'Constitución', 'Fecha de constitucion']);
  const ciiuTxt = buscar(['CIIU', 'Código CIIU']);
  const corteSri = textoCompleto.match(/SRI[^\n]{0,40}?actualizad[oa][^\d\n]{0,10}(\d{1,2}\/\d{1,2}\/\d{4}|\d{1,2} de [a-záéíóú]+ de \d{4})/i);

  const posicion = lineas.filter((l) => /(supera|superior)[^\n]*%/i.test(l)).slice(0, 5);

  const establecimientosTxt = textoCompleto.match(/(\d+)\s+registrados?[^\n]*?(\d+)\s+abiertos?[^\n]*?(\d+)\s+cerrados?/i);

  const datos = {
    nombre: titulo,
    razonSocial: buscar(['Razón social']),
    nombresComerciales: buscar(['Nombres comerciales', 'Nombre comercial']),
    expediente: buscar(['Expediente']),
    tipoCompania: buscar(['Tipo de compañía', 'Tipo de compania', 'Tipo']),
    segmento: buscar(['Segmento (SCVS)', 'Segmento']),
    situacion: buscar(['Situación registrada', 'Situación legal', 'Situación']),
    fechaConstitucion: fecha(constitucion),
    inicioActividades: fecha(buscar(['Inicio de actividades (SRI)', 'Inicio de actividades'])),
    capitalSuscrito: numero(capital),
    ultimoBalance: numero(buscar(['Último año con balance presentado', 'Último año con balance', 'Último balance'])),
    actividad: limpiarEtiqueta(buscar(['Descripción', 'Actividad económica', 'Actividad'])),
    ciiu: ciiuTxt ? (ciiuTxt.match(/[A-Z]\d[\d.]*/)?.[0] || ciiuTxt) : null,
    direccion: buscar(['Dirección', 'Domicilio']),
    telefono: buscar(['Teléfono']),
    tributario: {
      fechaCorte: corteSri ? fecha(corteSri[1]) : null,
      estadoRuc: buscar(['Estado del RUC']),
      contribuyenteFantasma: siNo(buscar(['Contribuyente fantasma'])),
      transaccionesInexistentes: siNo(buscar(['Transacciones inexistentes'])),
      regimen: buscar(['Régimen tributario', 'Régimen']),
      obligadoContabilidad: siNo(buscar(['Obligado a llevar contabilidad'])),
      agenteRetencion: siNo(buscar(['Agente de retención'])),
      contribuyenteEspecial: siNo(buscar(['Contribuyente especial'])),
    },
    indicadores: {
      liquidezCorriente: numero(buscar(['Liquidez corriente'])),
      endeudamientoPct: numero(buscar(['Endeudamiento'])),
      margenNetoPct: numero(buscar(['Margen neto'])),
      roePct: numero(buscar(['Rentabilidad (ROE)', 'ROE'])),
      variacionIngresosPct: numero(buscar(['Variación de ingresos frente a 2024', 'Ingresos frente a 2024', 'Variación de ingresos'])),
    },
    estadoResultados: {
      ingresos: numero(buscar(['Ingresos'])),
      costoVentas: numero(buscar(['Costo de ventas'])),
      gastos: numero(buscar(['Gastos'])),
      resultadoNeto: numero(buscar(['Resultado neto', 'Utilidad neta'])),
    },
    balance: {
      activoCorriente: numero(buscar(['Activo corriente'])),
      activoNoCorriente: numero(buscar(['Activo no corriente'])),
      totalActivo: numero(buscar(['Total activo', 'Activo total'])),
      pasivoCorriente: numero(buscar(['Pasivo corriente'])),
      pasivoNoCorriente: numero(buscar(['Pasivo no corriente'])),
      patrimonio: numero(buscar(['Patrimonio'])),
    },
    series,
    posicionRelativa: posicion,
    establecimientos: establecimientosTxt
      ? { total: Number(establecimientosTxt[1]), abiertos: Number(establecimientosTxt[2]), cerrados: Number(establecimientosTxt[3]) }
      : null,
    urlFicha: urlFinal,
  };

  // Completar el último año con la serie si las etiquetas no se encontraron
  const ultimo = series[series.length - 1];
  if (ultimo) {
    if (datos.estadoResultados.ingresos === null) datos.estadoResultados.ingresos = ultimo.ingresos;
    if (datos.estadoResultados.resultadoNeto === null) datos.estadoResultados.resultadoNeto = ultimo.resultadoNeto;
    if (datos.balance.totalActivo === null) datos.balance.totalActivo = ultimo.activo;
    if (datos.balance.patrimonio === null) datos.balance.patrimonio = ultimo.patrimonio;
    if (datos.ultimoBalance === null) datos.ultimoBalance = ultimo.anio;
  }
  if (datos.balance.totalActivo === null && datos.balance.activoCorriente !== null && datos.balance.activoNoCorriente !== null) {
    datos.balance.totalActivo = datos.balance.activoCorriente + datos.balance.activoNoCorriente;
  }

  const camposEncontrados = [datos.razonSocial, datos.capitalSuscrito, datos.fechaConstitucion, datos.actividad, series.length || null]
    .filter((v) => v !== null && v !== undefined).length;

  return { datos, lineas, camposEncontrados };
}

async function descargar(ruc) {
  if (process.env.MODO_DEMO === '1') {
    const archivo = path.join(__dirname, '..', '..', 'fixtures', `encuentra-${ruc}.html`);
    if (!fs.existsSync(archivo)) return { status: 404, texto: '', urlFinal: BASE + ruc + '/' };
    return { status: 200, ok: true, texto: fs.readFileSync(archivo, 'utf8'), urlFinal: BASE + ruc + '/' };
  }
  return obtener(BASE + encodeURIComponent(ruc) + '/', { headers: { Accept: 'text/html' } });
}

async function consultar(ruc) {
  const url = BASE + ruc + '/';
  const resp = await descargar(ruc);
  if (resp.status === 404) {
    return { ok: false, fuente: 'encuentra.ec', url, error: 'La compañía no está en el registro de la Superintendencia (las personas naturales no aparecen aquí).' };
  }
  if (!resp.ok) return { ok: false, fuente: 'encuentra.ec', url, status: resp.status, error: `La fuente respondió ${resp.status}.` };

  const { datos, camposEncontrados } = analizarFicha(resp.texto, resp.urlFinal || url);
  if (!resp.texto.includes(ruc)) {
    return { ok: false, fuente: 'encuentra.ec', url, error: 'La ficha devuelta no corresponde al RUC consultado.' };
  }
  if (camposEncontrados < 2) {
    return { ok: false, fuente: 'encuentra.ec', url: resp.urlFinal || url, error: 'No se pudo interpretar la ficha (es posible que el sitio haya cambiado su diseño).' };
  }
  return { ok: true, fuente: 'encuentra.ec', url: resp.urlFinal || url, datos };
}

async function depurar(ruc) {
  const resp = await descargar(ruc);
  const { datos, lineas } = analizarFicha(resp.texto || '', resp.urlFinal);
  return { status: resp.status, urlFinal: resp.urlFinal, datos, lineas };
}

module.exports = { consultar, depurar, analizarFicha, numero, fecha };
