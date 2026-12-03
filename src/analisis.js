// Cruce de las dos fuentes: comparación campo a campo y alertas automáticas.

function letraCiiu(c) {
  return c ? String(c).trim().charAt(0).toUpperCase() : null;
}

function mediana(valores) {
  const v = valores.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  if (!v.length) return null;
  const m = Math.floor(v.length / 2);
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
}

function texto(v) {
  if (v === true) return 'Sí';
  if (v === false) return 'No';
  if (v === null || v === undefined || v === '') return null;
  return String(v);
}

function igualdad(a, b) {
  if (a === null || b === null) return null;
  return String(a).trim().toUpperCase() === String(b).trim().toUpperCase();
}

function comparar(sri, sc) {
  // sri = datos de cipherbyte, sc = datos de encuentra.ec
  const t = sc ? sc.tributario || {} : {};
  const filas = [
    ['Estado del RUC', sri && sri.estado, t.estadoRuc],
    ['Régimen', sri && sri.regimen, t.regimen],
    ['Obligado a llevar contabilidad', sri && sri.obligadoContabilidad, t.obligadoContabilidad],
    ['Agente de retención', sri && sri.agenteRetencion, t.agenteRetencion],
    ['Contribuyente especial', sri && sri.contribuyenteEspecial, t.contribuyenteEspecial],
    ['Contribuyente fantasma', sri && sri.contribuyenteFantasma, t.contribuyenteFantasma],
    ['Transacciones inexistentes', sri && sri.transaccionesInexistentes, t.transaccionesInexistentes],
    ['Inicio de actividades', sri && sri.fechaInicioActividades, sc && sc.inicioActividades],
    ['CIIU', sri && sri.ciiu, sc && sc.ciiu],
    [
      'Establecimientos (abiertos / cerrados)',
      sri ? `${sri.resumenEstablecimientos.abiertos} / ${sri.resumenEstablecimientos.cerrados}` : null,
      sc && sc.establecimientos ? `${sc.establecimientos.abiertos} / ${sc.establecimientos.cerrados}` : null,
    ],
  ];
  return filas.map(([campo, a, b]) => {
    const va = texto(a);
    const vb = texto(b);
    let coincide = igualdad(va, vb);
    if (campo === 'CIIU' && va && vb) coincide = va.replace(/\./g, '').startsWith(vb.replace(/\./g, '')) || vb.replace(/\./g, '').startsWith(va.replace(/\./g, ''));
    return { campo, sri: va, supercias: vb, coincide };
  });
}

function alertas(sri, sc) {
  const lista = [];
  const add = (nivel, mensaje) => lista.push({ nivel, mensaje });

  if (sri) {
    if (sri.contribuyenteFantasma) add('alta', 'El SRI marca al contribuyente como FANTASMA.');
    if (sri.transaccionesInexistentes) add('alta', 'El SRI registra al contribuyente con TRANSACCIONES INEXISTENTES.');
    if (sri.estado && !/ACTIVO/i.test(sri.estado)) add('alta', `El RUC no está activo en el SRI (estado: ${sri.estado}).`);
    if (sri.motivoCancelacionSuspension) add('media', `Motivo de cancelación/suspensión: ${sri.motivoCancelacionSuspension}.`);
    if (!sri.representantesLegales.length && /SOCIEDAD/i.test(sri.tipoContribuyente || '')) add('media', 'El SRI no reporta representante legal.');
  }

  if (sc) {
    if (sc.situacion && !/ACTIVA/i.test(sc.situacion)) add('alta', `Situación en la Superintendencia: ${sc.situacion}.`);

    const anioActual = new Date().getFullYear();
    if (sc.ultimoBalance && sc.ultimoBalance < anioActual - 2) {
      add('media', `El último balance presentado a la Superintendencia es de ${sc.ultimoBalance}.`);
    }

    const er = sc.estadoResultados || {};
    if ([er.ingresos, er.costoVentas, er.gastos, er.resultadoNeto].every(Number.isFinite)) {
      const antes = er.ingresos - er.costoVentas - er.gastos;
      const dif = antes - er.resultadoNeto;
      if (Math.abs(dif) > Math.max(1000, Math.abs(antes) * 0.05)) {
        add('info', `Ingresos − costo − gastos = ${fmt(antes)}, pero el resultado neto publicado es ${fmt(er.resultadoNeto)} (diferencia ${fmt(dif)}). Probablemente corresponde a participación de trabajadores e impuesto a la renta; no viene desglosado.`);
      }
    }

    const s = sc.series || [];
    const ratios = s.filter((x) => x.activo > 0 && Number.isFinite(x.patrimonio)).map((x) => ({ anio: x.anio, r: x.patrimonio / x.activo }));
    const med = mediana(ratios.map((x) => x.r));
    if (med !== null && ratios.length >= 3) {
      ratios.forEach((x) => {
        if (med > 0.3 && x.r < med * 0.35) {
          add('info', `Patrimonio de ${x.anio} atípico frente al activo (${Math.round(x.r * 100)} % vs. mediana ${Math.round(med * 100)} %). Conviene revisarlo en el balance original.`);
        }
      });
    }

    const conEmp = s.filter((x) => Number.isFinite(x.empleados) && x.empleados > 0);
    if (conEmp.length >= 2) {
      const ini = conEmp[0];
      const fin = conEmp[conEmp.length - 1];
      if (fin.empleados <= ini.empleados * 0.5) {
        add('info', `Empleados reportados: ${ini.empleados} (${ini.anio}) → ${fin.empleados} (${fin.anio}).`);
      }
    }
  }

  if (sri && sc) {
    if (sri.ciiu && sc.ciiu && letraCiiu(sri.ciiu) !== letraCiiu(sc.ciiu)) {
      add('info', `La actividad difiere entre instituciones: SRI ${sri.ciiu} (${sri.actividadPrincipal || 's/d'}) y Superintendencia ${sc.ciiu} (${sc.actividad || 's/d'}). Cada entidad clasifica por separado.`);
    }
    if (sc.establecimientos && sc.establecimientos.total !== sri.resumenEstablecimientos.total) {
      add('info', `Número de establecimientos distinto: SRI en vivo ${sri.resumenEstablecimientos.total}, encuentra.ec ${sc.establecimientos.total} (cortes de fecha diferentes).`);
    }
  }
  return lista;
}

function fmt(n) {
  return '$' + Math.round(n).toLocaleString('es-EC');
}

module.exports = { comparar, alertas };
