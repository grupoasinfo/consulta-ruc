// Almacenamiento persistente: caché de consultas por RUC y log de consultas.
// Usa SQLite integrado en Node (node:sqlite, sin dependencias externas).
//
// En Railway el disco del contenedor se borra en cada despliegue, por eso la base
// debe vivir en un Volume. Monte un Volume en /data y la app lo usa automáticamente
// (Railway define RAILWAY_VOLUME_MOUNT_PATH). También se puede fijar con DATOS_DIR.

const fs = require('fs');
const path = require('path');

// Silencia solo el aviso "SQLite is an experimental feature" para no ensuciar los logs
const emitirOriginal = process.emitWarning;
process.emitWarning = function (aviso, ...resto) {
  const texto = typeof aviso === 'string' ? aviso : aviso && aviso.message;
  if (texto && texto.includes('SQLite is an experimental feature')) return;
  return emitirOriginal.call(process, aviso, ...resto);
};
const { DatabaseSync } = require('node:sqlite');

const DIR = process.env.DATOS_DIR || process.env.RAILWAY_VOLUME_MOUNT_PATH || path.join(__dirname, '..', 'datos');
const PERSISTENTE = Boolean(process.env.DATOS_DIR || process.env.RAILWAY_VOLUME_MOUNT_PATH);
const CACHE_HORAS = Number(process.env.CACHE_HORAS || 720); // 30 días
const LOG_DIAS = Number(process.env.LOG_DIAS || 180);       // 0 = conservar el log indefinidamente

fs.mkdirSync(DIR, { recursive: true });
const ARCHIVO = path.join(DIR, 'consulta-ruc.db');
const db = new DatabaseSync(ARCHIVO);

db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA busy_timeout = 5000;
  CREATE TABLE IF NOT EXISTS cache (
    ruc        TEXT PRIMARY KEY,
    guardado   INTEGER NOT NULL,      -- epoch ms
    respuesta  TEXT NOT NULL          -- JSON completo devuelto al cliente
  );
  CREATE TABLE IF NOT EXISTS log_consultas (
    id               INTEGER PRIMARY KEY AUTOINCREMENT,
    fecha            TEXT NOT NULL,   -- ISO 8601 UTC
    identificacion   TEXT NOT NULL,   -- lo que se ingresó (solo dígitos)
    ruc              TEXT,            -- RUC consultado (cédula + 001 si aplica)
    nombre_empresa   TEXT,
    resultado        TEXT NOT NULL,   -- consultado | cache | sin_datos | invalida
    ip               TEXT,
    equipo           TEXT,            -- nombre del equipo enviado por el CRM (?equipo=)
    usuario          TEXT,            -- usuario del CRM enviado por el CRM (?usuario=)
    host_inverso     TEXT,            -- DNS inverso de la IP (si existe)
    navegador        TEXT             -- User-Agent
  );
  CREATE INDEX IF NOT EXISTS ix_log_fecha ON log_consultas(fecha);
  CREATE INDEX IF NOT EXISTS ix_log_ruc ON log_consultas(ruc);
`);

const stLeer = db.prepare('SELECT guardado, respuesta FROM cache WHERE ruc = ?');
const stGuardar = db.prepare('INSERT OR REPLACE INTO cache (ruc, guardado, respuesta) VALUES (?, ?, ?)');
const stBorrarVencidos = db.prepare('DELETE FROM cache WHERE guardado < ?');
const stLog = db.prepare(`INSERT INTO log_consultas
  (fecha, identificacion, ruc, nombre_empresa, resultado, ip, equipo, usuario, host_inverso, navegador)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
const stActualizarHost = db.prepare('UPDATE log_consultas SET host_inverso = ? WHERE id = ?');

const vigenciaMs = () => CACHE_HORAS * 3600_000;

/** Devuelve { respuesta, guardado } si el RUC está en caché y no venció; si no, null. */
function leerCache(ruc) {
  const fila = stLeer.get(ruc);
  if (!fila || Date.now() - fila.guardado >= vigenciaMs()) return null;
  try {
    return { respuesta: JSON.parse(fila.respuesta), guardado: fila.guardado };
  } catch {
    return null;
  }
}

// completa = false (una de las fuentes falló): se guarda con vigencia de 1 hora, para que
// la fuente que falló se vuelva a intentar pronto en lugar de esperar los 30 días.
function guardarCache(ruc, respuesta, completa = true) {
  const guardado = completa ? Date.now() : Date.now() - Math.max(vigenciaMs() - 3600_000, 0);
  stGuardar.run(ruc, guardado, JSON.stringify(respuesta));
}

const corta = (v, n) => (v == null || v === '' ? null : String(v).slice(0, n));

/** Registra una consulta. Devuelve el id de la fila (para completar luego el DNS inverso). */
function registrar(e) {
  const r = stLog.run(
    new Date().toISOString(),
    corta(e.identificacion, 20) || '',
    corta(e.ruc, 13),
    corta(e.nombreEmpresa, 300),
    e.resultado,
    corta(e.ip, 64),
    corta(e.equipo, 100),
    corta(e.usuario, 100),
    corta(e.hostInverso, 255),
    corta(e.navegador, 300),
  );
  return Number(r.lastInsertRowid);
}

function actualizarHostInverso(id, host) {
  if (host) stActualizarHost.run(corta(host, 255), id);
}

/** Lista el log con filtros opcionales { desde, hasta, ruc, limite }. Más reciente primero. */
function listarLog({ desde, hasta, ruc, limite = 1000 } = {}) {
  const cond = [];
  const args = [];
  if (desde) { cond.push('fecha >= ?'); args.push(desde); }
  if (hasta) { cond.push('fecha < ?'); args.push(hasta); }
  if (ruc) { cond.push('(ruc = ? OR identificacion = ?)'); args.push(ruc, ruc); }
  const lim = Math.min(Math.max(Number(limite) || 1000, 1), 50_000);
  const sql = `SELECT * FROM log_consultas ${cond.length ? 'WHERE ' + cond.join(' AND ') : ''} ORDER BY id DESC LIMIT ${lim}`;
  return db.prepare(sql).all(...args);
}

function limpiar() {
  stBorrarVencidos.run(Date.now() - vigenciaMs());
  if (LOG_DIAS > 0) {
    db.prepare('DELETE FROM log_consultas WHERE fecha < ?').run(new Date(Date.now() - LOG_DIAS * 86_400_000).toISOString());
  }
}
limpiar();
setInterval(limpiar, 3600_000).unref();

function estado() {
  return {
    persistente: PERSISTENTE,
    cacheHoras: CACHE_HORAS,
    logDias: LOG_DIAS,
    rucEnCache: db.prepare('SELECT COUNT(*) AS n FROM cache').get().n,
    consultasRegistradas: db.prepare('SELECT COUNT(*) AS n FROM log_consultas').get().n,
  };
}

if (!PERSISTENTE) {
  console.log(`Aviso: la base ${ARCHIVO} no está en un volumen persistente; en Railway se borrará en cada despliegue. Monte un Volume en /data.`);
}

module.exports = { leerCache, guardarCache, registrar, actualizarHostInverso, listarLog, estado, CACHE_HORAS };
