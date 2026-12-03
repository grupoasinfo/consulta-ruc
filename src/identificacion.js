// Normalización y validación de identificaciones ecuatorianas (cédula / RUC).
// La validación del dígito verificador se reporta como advertencia y no bloquea
// la consulta: algunos RUC de sociedades emitidos en años recientes no cumplen
// el módulo 11 y aun así son válidos en el SRI.

const PROVINCIAS_VALIDAS = (p) => (p >= 1 && p <= 24) || p === 30;

function soloDigitos(valor) {
  return String(valor || '').replace(/\D/g, '');
}

function verificaCedula(d) {
  // Módulo 10 sobre los 9 primeros dígitos
  const coef = [2, 1, 2, 1, 2, 1, 2, 1, 2];
  let suma = 0;
  for (let i = 0; i < 9; i++) {
    let v = Number(d[i]) * coef[i];
    if (v > 9) v -= 9;
    suma += v;
  }
  const verificador = (10 - (suma % 10)) % 10;
  return verificador === Number(d[9]);
}

function verificaModulo11(d, coef, posVerificador) {
  let suma = 0;
  for (let i = 0; i < coef.length; i++) suma += Number(d[i]) * coef[i];
  const residuo = suma % 11;
  const verificador = residuo === 0 ? 0 : 11 - residuo;
  return verificador === Number(d[posVerificador]);
}

/**
 * Normaliza la identificación ingresada.
 * - 10 dígitos (cédula)  -> RUC de persona natural (cédula + "001")
 * - 13 dígitos (RUC)     -> se usa tal cual
 * Devuelve { ok, ruc, tipo, advertencias[], error }
 */
function normalizarIdentificacion(entrada) {
  const d = soloDigitos(entrada);
  const advertencias = [];

  if (d.length !== 10 && d.length !== 13) {
    return { ok: false, error: 'La identificación debe tener 10 dígitos (cédula) o 13 dígitos (RUC).' };
  }

  const provincia = Number(d.slice(0, 2));
  if (!PROVINCIAS_VALIDAS(provincia)) {
    return { ok: false, error: `Código de provincia inválido (${d.slice(0, 2)}).` };
  }

  const tercer = Number(d[2]);
  let tipo;
  let digitoOk;

  if (tercer < 6) {
    tipo = 'Persona natural';
    digitoOk = verificaCedula(d);
  } else if (tercer === 6) {
    tipo = 'Entidad pública';
    digitoOk = verificaModulo11(d, [3, 2, 7, 6, 5, 4, 3, 2], 8);
  } else if (tercer === 9) {
    tipo = 'Sociedad privada';
    digitoOk = verificaModulo11(d, [4, 3, 2, 7, 6, 5, 4, 3, 2], 9);
  } else {
    return { ok: false, error: `Tercer dígito inválido (${tercer}).` };
  }

  if (!digitoOk) {
    advertencias.push('El dígito verificador no cumple el algoritmo tradicional; se consulta igualmente.');
  }

  let ruc = d;
  if (d.length === 10) {
    if (tipo !== 'Persona natural') {
      return { ok: false, error: 'Una identificación de 10 dígitos solo puede ser una cédula de persona natural.' };
    }
    ruc = d + '001';
    advertencias.push('Se ingresó una cédula; se consulta el RUC ' + ruc + '.');
  } else if (d.slice(10) === '000') {
    return { ok: false, error: 'Los tres últimos dígitos del RUC no pueden ser 000.' };
  }

  return { ok: true, ruc, tipo, advertencias };
}

module.exports = { normalizarIdentificacion, soloDigitos };
