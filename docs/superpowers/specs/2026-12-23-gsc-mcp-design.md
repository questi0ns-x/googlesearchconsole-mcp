# googlesearchconsole-mcp — diseño

Fecha: 2026-12-23 · Estado: pendiente de aprobación

## Intención

Un servidor MCP propio y de código abierto que dé a cualquier IA compatible con MCP
(Claude Desktop, Claude Code, Cursor, y clientes que usen OpenRouter u otros modelos)
el control más amplio posible sobre Google Search Console, sin pagar suscripciones
ni depender de un servicio de terceros. Referencia a superar: mcpsearchconsole.com
(25 herramientas, de pago), searchconsole.ai (alojado, solo lectura) y
AminForou/mcp-gsc (abierto, Python, 23 herramientas).

## Objetivos

- Igualar las 25 herramientas de la referencia de pago y superarlas.
- Sin cuotas artificiales: el único límite es el de la API de Google.
- Los datos y los tokens se quedan en la máquina del usuario.
- Funciona con cualquier cliente MCP: local por stdio y remoto por HTTP.
- Escrituras (sitemaps, propiedades) disponibles pero protegidas.
- Respuestas pensadas para un modelo: compactas, con totales, con avisos de
  datos incompletos y con el siguiente paso sugerido.

## No objetivos

- No es un servicio alojado multiusuario con facturación.
- No hay panel web propio.
- No se hace scraping de la interfaz de Search Console.

## Anti-objetivos (fallo aunque funcione)

- Que una IA pueda borrar una propiedad o un sitemap sin permiso explícito.
- Que un token o secreto acabe en el repositorio, en un log o en una respuesta.
- Inventar datos: si Google no da una cifra, se dice que no la da.

## Límite real de "control total"

La API pública de Search Console solo expone: propiedades (listar, ver, añadir,
borrar), sitemaps (listar, ver, enviar, borrar), rendimiento de búsqueda e
inspección de URL. **No** existe API para: pedir indexación de una URL normal,
retiradas de URL, desautorizar enlaces, gestionar usuarios, informe de enlaces,
ni el informe de indexación de páginas. Este último se reconstruye inspeccionando
las URL de los sitemaps (ver Index Watch). "Control total" significa todo lo que
la API permite, más lo que se puede reconstruir encima.

## Enfoques considerados

1. **Local por stdio, TypeScript (elegido, con HTTP añadido).** Un paquete Node
   que se lanza con `npx`. Cada usuario usa su propio cliente OAuth de Google o
   una cuenta de servicio. Sin servidor que mantener; no sirve por sí solo para
   claude.ai web o móvil.
2. **Alojado en Cloudflare Workers con OAuth.** Sirve para clientes web y móvil,
   pero obliga a verificar la app OAuth con Google, a custodiar tokens de
   terceros y a mantener infraestructura. Es lo que venden las referencias de pago.
3. **Python con FastMCP, como mcp-gsc.** Válido, pero la instalación en clientes
   de escritorio es más frágil (versión de Python, uvx) y el SDK de TypeScript es
   el que mejor cubre HTTP y las interfaces en el chat.

Elegido: **1, con transporte doble**. El mismo binario habla stdio (por defecto)
y Streamable HTTP (`--http`), de modo que más adelante se puede poner en el VPS
detrás de un token para usarlo desde claude.ai web sin rehacer nada. El 2 queda
descartado porque convierte una herramienta personal en un servicio; el 3 por
instalación y por el SDK.

## Decisiones técnicas (mías, corregibles)

- Node 22+ (desarrollo en 24), TypeScript estricto, `@modelcontextprotocol/sdk`, `zod`.
- Llamadas a Google con `fetch` directo y `google-auth-library` para credenciales;
  no se usa `googleapis` (pesa mucho y no aporta).
- Almacén local en SQLite con `node:sqlite` (incluido en Node, sin dependencias
  nativas). Guarda notas, historial de Index Watch y caché corta de respuestas.
- Carpeta de configuración: `%LOCALAPPDATA%\gsc-mcp` en Windows,
  `~/.config/gsc-mcp` en Linux y macOS; `GSC_MCP_HOME` la cambia.
- Pruebas con `vitest`, HTTP simulado; cada herramienta nace con su prueba.
- Licencia MIT. Código, README y descripciones de herramientas en inglés
  (las lee el modelo y el repo es público); notas del cerebro en español.
- Publicación: `npx googlesearchconsole-mcp` desde GitHub primero; npm y `.mcpb` después.

## Autenticación

Orden de resolución:

1. Cuenta de servicio: `GSC_SERVICE_ACCOUNT_FILE` o `GSC_SERVICE_ACCOUNT_JSON`.
2. OAuth de escritorio: `GSC_OAUTH_CLIENT_FILE` o `GSC_OAUTH_CLIENT_JSON`, flujo
   con navegador y redirección a `127.0.0.1` en puerto libre, con PKCE.
   Se lanza con `gsc-mcp auth` o con la herramienta `auth_login`.

Permisos: `webmasters.readonly` por defecto. `GSC_ALLOW_WRITE=1` pide `webmasters`
y activa el envío de sitemaps. `GSC_ALLOW_DESTRUCTIVE=1` activa además borrar
sitemaps y añadir o borrar propiedades. El token se guarda en la carpeta de
configuración con permisos restringidos y se carga con los permisos con que se
concedió. Si faltan permisos, la herramienta responde con el paso exacto para
conseguirlos, no con un error genérico.

Modo HTTP: exige `GSC_MCP_HTTP_TOKEN` (cabecera `Authorization: Bearer`), escucha
en `127.0.0.1` por defecto y se niega a arrancar en otra dirección sin token.

## Herramientas

Marcadas con ★ las que no ofrece la referencia de pago.

**Propiedades**
- `list_sites`, `get_site`
- `add_site`, `delete_site` ★ (destructivas, con `dry_run`)

**Rendimiento**
- `search_analytics`: todas las opciones de la API — dimensiones (incluida `hour` ★),
  tipo (`web`, `image`, `video`, `news`, `discover`, `googleNews`, `webMultimodal`),
  filtros con regex, listas de países y dispositivos, marca/no marca ★,
  `dataState`, paginación automática hasta 25.000 filas por petición con
  `fetch_all`, orden y salida en tabla compacta o JSON.
- `compare_periods`: dos periodos, deltas absolutos y relativos, y qué parte del
  cambio en clics se debe a impresiones, CTR o posición ★.
- `search_insights`: consultas a un paso de la primera página, páginas con CTR
  bajo para su posición, canibalización, subidas y bajadas, contenido en declive,
  consultas sin página que les corresponda ★. Cada hallazgo con su evidencia.
- `ai_performance` ★: clics e impresiones de AI Overviews y AI Mode
  (`scope: generativeAi`), por página, país, fecha y dispositivo, comparado con
  el periodo anterior. Avisa de que Google no da consultas ni posición aquí.
- `diagnose_traffic_drop` ★: localiza cuándo empezó la caída, qué páginas,
  consultas, países y dispositivos la explican, e inspecciona las más afectadas.
- `search_chart`: serie diaria como interfaz interactiva en clientes que lo
  soporten, y como tabla más gráfico de texto en el resto.

**Indexación**
- `inspect_url`, `inspect_urls` ★ (lote con concurrencia limitada y presupuesto de cuota).
- `index_watch_start`, `index_watch_run`, `index_watch_stop`, `index_report`:
  ver Index Watch.

**Sitemaps**
- `list_sitemaps`, `get_sitemap`
- `submit_sitemap` (escritura), `delete_sitemap` (destructiva); ambas con
  `dry_run` y registro de auditoría.
- `sitemap_urls` ★: descarga y recorre un sitemap o índice de sitemaps y
  devuelve sus URL, recuento y errores de formato.

**Comprobaciones del sitio** (sin credenciales de Google)
- `check_dns`, `check_redirects`, `check_robots`, `check_tls`
- `check_page` ★: estado HTTP, canonical, meta robots, `X-Robots-Tag`, título,
  descripción, hreflang y datos estructurados de una URL.
- `page_speed`: PageSpeed Insights y datos de usuarios reales (LCP, INP, CLS).
  `PAGESPEED_API_KEY` es opcional.

**Memoria y guías**
- `list_notes`, `add_note`, `delete_note`: contexto por propiedad entre sesiones.
- Guías de SEO como prompts y recursos MCP, y `read_skill` para clientes que no
  leen recursos. Diez guías: consultas a un paso de la primera página,
  canibalización, páginas con CTR bajo, contenido en declive, auditoría de
  indexación, informe semanal, comprobaciones de migración, auditoría técnica,
  rendimiento en IA generativa ★, explicación de pérdidas mensuales ★.

**Sistema**
- `get_capabilities` ★: qué está activado, con qué cuenta y permisos, y cuota
  consumida hoy.
- `auth_login`, `auth_status` ★.

**Datos de palabras clave y competencia (fase opcional)**
`keyword_data`, `keyword_ideas`, `serp_results`, `domain_keywords`,
`backlinks_overview`. Google no da estos datos; hace falta un proveedor de pago
con clave del usuario (DataForSEO es el habitual). Solo se registran si hay
clave configurada. `keyword_ideas` tiene además un modo gratuito con las
sugerencias de autocompletado de Google.

## Index Watch

Reconstruye el informe de indexación de páginas, que la API no ofrece.

- `index_watch_start(site, sitemaps?)` guarda la lista de URL a vigilar, sacada
  de los sitemaps de la propiedad.
- `index_watch_run(site, budget?)` inspecciona las URL más antiguas o nunca
  vistas, hasta el presupuesto (por defecto 500, máximo 2.000 al día por
  propiedad, que es el límite de Google), y guarda cada resultado con fecha.
- Como un servidor stdio solo vive mientras el cliente está abierto, la
  ejecución periódica se hace con `gsc-mcp watch --site …` desde el Programador
  de tareas o cron. La herramienta `index_watch_run` hace lo mismo a demanda.
- `index_report(site)` devuelve: indexadas y no indexadas, cada motivo de no
  indexación con URL de ejemplo, canonical elegido por Google distinto del
  declarado, y qué entró o salió del índice desde la pasada anterior.
- Sin límite de propiedades ni de URL más allá de la cuota de Google.
- `index_watch_stop(site, purge?)` deja de vigilar y, si se pide, borra el historial.

## Seguridad

- Tres niveles: lectura (siempre), escritura (`GSC_ALLOW_WRITE`), destructivo
  (`GSC_ALLOW_DESTRUCTIVE`). Las herramientas no permitidas no se registran.
- `dry_run` en toda escritura; muestra la petición que se haría.
- Registro de auditoría de cada intento de escritura en la carpeta de configuración.
- Las comprobaciones del sitio rechazan direcciones privadas y de bucle local
  salvo que se active `GSC_ALLOW_PRIVATE_HOSTS`, para que una IA no pueda usar
  el servidor para sondear la red interna.
- Los secretos nunca aparecen en respuestas ni en logs. `.gitignore` cubre
  credenciales, tokens y la base de datos.
- Todas las herramientas llevan anotaciones MCP de solo lectura o destructiva.

## Cuotas y errores

- Limitador por propiedad: 1.200 peticiones por minuto en rendimiento;
  600 por minuto y 2.000 al día en inspección de URL, con contador persistente.
- Reintento con espera creciente en 429 y 5xx; sin reintento en 4xx de permisos.
- Errores traducidos a una causa y una acción: propiedad no encontrada (se
  sugiere la variante `sc-domain:` o con barra final), permisos insuficientes,
  cuota agotada (cuándo se recupera).
- Cada respuesta de rendimiento dice si los datos son provisionales y hasta qué fecha.

## Fases

1. Base: proyecto, autenticación, propiedades, `search_analytics`,
   `inspect_url`, sitemaps, niveles de escritura, `get_capabilities`.
2. Análisis: `compare_periods`, `search_insights`, `ai_performance`,
   `diagnose_traffic_drop`.
3. Index Watch e `index_report`, `inspect_urls`, `sitemap_urls`.
4. Comprobaciones del sitio y `page_speed`.
5. Notas y guías.
6. Transporte HTTP, `search_chart` interactivo, empaquetado y README completo.
7. Opcional: proveedor de palabras clave.

Cada fase termina con pruebas en verde, commits pequeños subidos a `main` y una
nota en el cerebro de la nave.

## Aclaraciones tras la revisión

- **Repositorio:** `questi0ns-x/googlesearchconsole-mcp`, público, rama `main`.
  Se publica desde el primer commit; por eso ningún secreto entra en el repo.
- **Funciones de la API comprobadas en la documentación de Google (2026-12-23):**
  `scope: generativeAi` (datos desde 2026-05-18), filtro `brandedClassification`
  (desde 2026-02-21), tipo `webMultimodal`, dimensión `hour` con
  `dataState: hourly_all`. Si una propiedad no devuelve datos de alguna, la
  herramienta lo dice; no se aproxima con otra cosa.
- **Permiso explícito en acciones destructivas (decisión mía):** además de
  `GSC_ALLOW_DESTRUCTIVE`, `delete_site` y `delete_sitemap` exigen un parámetro
  `confirm` con la URL exacta de lo que se borra, y piden confirmación al
  usuario por el mecanismo de MCP (elicitation) cuando el cliente lo soporta.
- **Varias cuentas de Google (decisión mía):** perfiles con nombre desde el
  principio. Cada perfil tiene su token; las herramientas aceptan `account`
  opcional y `list_sites` muestra las propiedades de todos los perfiles. Con un
  solo perfil no se nota.
- **claude.ai web y móvil (decisión mía):** el modo HTTP con token fijo sirve
  para Claude Code, Cursor y demás clientes que admiten cabeceras. Los
  conectores de claude.ai exigen OAuth propio de MCP; eso es una fase 8 aparte y
  no entra en este diseño.
- **Atribución en `compare_periods` (decisión mía):** el cambio en clics se
  reparte de forma exacta entre impresiones y CTR. La posición se muestra como
  contexto, sin atribuirle una parte, porque exigiría suponer una curva de CTR.

## Lo que queda a quien lo construya

- Estructura interna de módulos y nombres de ficheros.
- Umbrales exactos de `search_insights` (posiciones, impresiones mínimas), como
  parámetros con valores por defecto razonables.
- Formato exacto de las tablas de salida.
- Esquema de la base de datos.

## Lo que hace falta del usuario

- Un proyecto de Google Cloud con la API de Search Console activada y un cliente
  OAuth de tipo "aplicación de escritorio" (o una cuenta de servicio añadida a
  las propiedades). Solo hace falta para las pruebas reales, no para construir.
