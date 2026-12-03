// Cliente HTTP mínimo con tiempo de espera, sobre el fetch nativo de Node 18+.

const TIMEOUT_MS = Number(process.env.TIMEOUT_MS || 15000);
const USER_AGENT =
  process.env.USER_AGENT ||
  'Mozilla/5.0 (compatible; ConsultaRUC/1.0; +https://github.com/)';

async function obtener(url, { headers = {} } = {}) {
  const resp = await fetch(url, {
    headers: { 'User-Agent': USER_AGENT, 'Accept-Language': 'es-EC,es;q=0.9', ...headers },
    redirect: 'follow',
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const texto = await resp.text();
  return { ok: resp.ok, status: resp.status, urlFinal: resp.url, texto };
}

module.exports = { obtener };
