# Consulta de empresas por RUC

Aplicación web que, a partir de un **RUC (13 dígitos)** o una **cédula (10 dígitos)**, consulta en paralelo dos fuentes públicas y presenta un informe combinado:

| Fuente | Qué aporta | Cómo se lee |
|---|---|---|
| **cipherbyte** (`aggregator.cipherbyte.ec/company/{RUC}`) | SRI casi en tiempo real: estado, régimen, obligaciones, representante legal, contribuyente fantasma, 13 establecimientos con su estado | JSON |
| **encuentra.ec** (`encuentra.ec/empresa/{RUC}/`) | Superintendencia de Compañías: tipo, constitución, capital, segmento, actividad, balances, indicadores y series anuales | Ficha HTML pública, leída por etiquetas de texto |

El resultado incluye: datos del SRI, datos societarios, información financiera (KPI, gráfico, estado de resultados, balance, series), **comparación campo a campo** entre fuentes, **alertas automáticas** (fantasma, RUC inactivo, balance desactualizado, resultado que no cuadra, patrimonio atípico, CIIU distinto entre instituciones) y la tabla de establecimientos. Se puede descargar en JSON o imprimir a PDF. La interfaz sigue el estilo del AS2 (barra azul, botonera, campos en cuatro columnas, tarjetas y secciones plegables) y no tiene inicio de sesión.

Botonera: nueva consulta · consultar · actualizar (vuelve a consultar las fuentes sin usar la caché) · imprimir/PDF · descargar JSON · limpiar.

## Estructura

```
server.js                  Servidor Express: /api/consulta/{id}, /api/log, límite por IP
src/almacen.js             Caché de 30 días por RUC y log de consultas (180 días) (SQLite integrado en Node)
src/identificacion.js      Validación de cédula/RUC (módulo 10 y 11)
src/sources/cipherbyte.js  Conector SRI (JSON)
src/sources/encuentra.js   Conector Superintendencia (lectura de la ficha HTML)
src/analisis.js            Comparación entre fuentes y alertas
public/index.html          Interfaz web con el estilo visual del AS2 (una sola página, sin dependencias)
public/as2-logo.png        Logo AS2 de la barra superior
fixtures/                  Datos de ejemplo para el modo demo
```

## Ejecutar en local

Requiere Node.js 20.18.1 o superior.

```bash
npm install
npm start            # consulta las fuentes reales  -> http://localhost:3000
npm run demo         # usa los datos de ejemplo (RUC 0993190888001)
```

También acepta enlaces directos: `https://su-dominio/?ruc=0993190888001`.

## API

`GET /api/consulta/{ruc_o_cedula}` devuelve JSON con `fuentes.cipherbyte.datos`, `fuentes.encuentra.datos`, `comparacion` y `alertas`. Si una fuente falla, la otra se muestra igual y se indica el motivo. Esto permite integrarla con el AS2 u otros sistemas.

## Publicar como sitio web

El navegador no puede consultar las fuentes directamente (CORS), por eso la aplicación necesita su pequeño servidor Node. Opciones:

**Docker (cualquier servidor o VPS)**
```bash
docker build -t consulta-ruc .
docker run -d -p 3000:3000 --env-file .env --restart unless-stopped consulta-ruc
```
Luego ponga delante Nginx o Caddy con HTTPS y su dominio.

**Render / Railway / Fly.io / Azure App Service**: cree un servicio web desde el repositorio; comando de inicio `npm start`; el puerto lo toma de `PORT`.

**Servidor con PM2**
```bash
npm ci --omit=dev
pm2 start server.js --name consulta-ruc
```

## Configuración (`.env`)

Ver `.env.example`. Lo más relevante:
- `MOSTRAR_ID_COMPLETA=0` enmascara la cédula del representante legal (recomendado por LOPDP).
- `CACHE_HORAS` (720 = 30 días por defecto), `LIMITE_POR_MINUTO` protegen a las fuentes de exceso de consultas.
- `CIPHERBYTE_URL` y `CIPHERBYTE_TOKEN` para cuando obtengan acceso de producción.
- `DEPURACION=1` habilita `GET /api/depurar/encuentra/{RUC}`, que muestra las líneas de texto leídas de la ficha y los campos encontrados.

## Caché de 30 días y log de consultas

Cada consulta exitosa se guarda por RUC durante `CACHE_HORAS` (720 h = 30 días). Si se vuelve a consultar el mismo RUC dentro de ese plazo, la respuesta sale de lo guardado (la interfaz muestra «Desde caché») sin consultar las fuentes. El botón **Actualizar** fuerza una consulta nueva y renueva lo guardado. Si una de las dos fuentes falló, el resultado parcial se guarda solo 1 hora para reintentarla pronto.

Cada consulta (incluso las respondidas desde caché o con identificación inválida) queda en el log con: fecha (UTC), identificación ingresada, RUC, nombre de la empresa, resultado (`consultado`, `cache`, `sin_datos`, `invalida`), IP de origen, equipo, usuario, DNS inverso de la IP y navegador.

- **IP**: se toma de `X-Forwarded-For` a través del proxy de Railway (`trust proxy`). Es la IP pública de la oficina o del proveedor de internet, no la IP interna del equipo.
- **Nombre del equipo**: el navegador no permite que una página web lea el nombre del computador. Por eso el CRM puede enviarlo en la URL del iframe: `?embebido=1&equipo=PC-VENTAS-01&usuario=jperez`. Si el CRM no lo conoce, conviene enviar al menos el usuario del CRM, que identifica igual a quién hizo la consulta. Además se guarda el DNS inverso de la IP, que normalmente es un nombre del proveedor de internet y no del equipo.
- **Consultar el log en la aplicación**: el botón **Consultar log** de la botonera (junto a Limpiar) abre la pantalla del log. Se elige un rango de fechas, se presiona Consultar y se ve cada consulta con fecha, identificación, nombre de la empresa, IP, equipo, usuario y resultado. El botón **Consultar** de cada fila vuelve a consultar ese RUC, y **Descargar Excel (CSV)** baja el rango elegido.
- **Clave del log**: si se define `LOG_TOKEN`, la pantalla pide esa clave una vez por sesión del navegador. Sin `LOG_TOKEN` el log queda abierto para cualquiera que tenga la URL de la aplicación, así que se recomienda definirla.
- **Retención**: el log se conserva `LOG_DIAS` (180 por defecto); lo más antiguo se borra solo cada hora. `0` lo conserva indefinidamente.
- **API**: `GET /api/log?formato=csv` (o JSON sin `formato`), con filtros opcionales `desde`, `hasta` (fechas ISO), `ruc` y `limite`, y la clave en `Authorization: Bearer CLAVE` o `?token=CLAVE`.

**Persistencia en Railway**: el disco del contenedor se borra en cada despliegue, por eso la base SQLite (`consulta-ruc.db`) debe estar en un **Volume**:
1. En el servicio: **New → Volume**, ruta de montaje `/data`. La app lo detecta con `RAILWAY_VOLUME_MOUNT_PATH`.
2. Agregue la variable `RAILWAY_RUN_UID=0`: el Dockerfile ejecuta la app con el usuario `node` y el volumen pertenece a root; sin esta variable no se puede escribir en él.
3. Verifique en `/api/salud` que `almacen.persistente` sea `true`.

## Lectura de encuentra.ec a través de Claude

encuentra.ec rechaza (403) las consultas directas que llegan desde servidores en la nube como Railway. Por eso, con `FUENTE_SUPERCIAS=auto` (valor por defecto), si la consulta directa es rechazada la aplicación le pide a Claude (API de Anthropic, herramienta *web fetch*) que lea la ficha pública y devuelva los datos en JSON. La aplicación valida que el RUC coincida y que los valores sean numéricos antes de mostrarlos.

- Configure `ANTHROPIC_API_KEY` (Claude Console → API Keys) y verifique que *web fetch* esté habilitado en Settings → Capabilities.
- Costo: tokens de la ficha leída más la respuesta, por cada RUC nuevo. Cada ficha se guarda 24 h (`CACHE_SUPERCIAS_HORAS`) para no pagar dos veces.
- Si encuentra.ec también restringe el acceso de Claude, la aplicación lo informa y sigue mostrando los datos del SRI; no intenta forzar el acceso.

## Mantenimiento del conector de encuentra.ec

encuentra.ec no tiene API. El conector busca los datos por las etiquetas visibles («Capital suscrito», «Fecha de constitución», «Ingresos», tabla con columnas Ejercicio/Ingresos/Patrimonio…), no por el diseño de la página. Si el sitio cambia sus etiquetas:
1. Active `DEPURACION=1` y abra `/api/depurar/encuentra/{RUC}`.
2. Busque en `lineas` cómo aparece ahora la etiqueta.
3. Agréguela a la lista correspondiente en `src/sources/encuentra.js` (`buscar([...])`).

## Consideraciones antes de publicar

- **cipherbyte**: el endpoint usado es el de *prueba* que el proveedor publica para evaluar. Para uso en producción solicite acceso a su API.
- **encuentra.ec**: revise sus términos de uso antes de explotar la ficha de forma automatizada o con fines comerciales; la caché y el límite por IP reducen la carga sobre el sitio.
- **Datos personales**: el nombre y la cédula del representante legal son datos personales; trátelos según la LOPDP.
- La información es referencial. Para trámites oficiales, verifique en el SRI y en la Superintendencia de Compañías.

## Publicar en Railway

1. Suba esta carpeta a un repositorio privado de GitHub (sin `node_modules`).
2. En Railway: **New Project → Deploy from GitHub repo** y elija el repositorio. Railway usa el `Dockerfile` y el `railway.json` (verificación de salud en `/api/salud`).
3. En **Variables** agregue al menos `FRAME_ANCESTORS` (ver abajo). No defina `PORT` ni `MODO_DEMO`.
4. En **Settings → Networking → Generate Domain** obtenga la URL pública (`https://….up.railway.app`) o configure su propio dominio.
5. Cada `git push` a la rama principal vuelve a desplegar automáticamente.

## Embeber en otro sitio (CRM)

```html
<iframe src="https://SU-URL.up.railway.app/?embebido=1"
        style="width:100%;height:900px;border:0"
        allow="clipboard-write" title="Consulta RUC"></iframe>
```

- `?embebido=1` oculta la barra superior y el pie (también se ocultan automáticamente dentro de un iframe; `?embebido=0` los fuerza a mostrarse).
- `&ruc=0993190888001` abre la consulta directamente, por ejemplo desde la ficha de un cliente del CRM.
- `FRAME_ANCESTORS` define qué sitios pueden embeberla. Por defecto `*` (cualquiera); en producción restrínjalo, por ejemplo: `'self' https://crm.su-dominio.com`.
- Tras cada consulta la app envía al sitio anfitrión un `postMessage` con `{tipo:'consulta-ruc', ruc, razonSocial, estado}`, por si el CRM quiere aprovechar el resultado.
