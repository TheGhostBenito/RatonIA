# 🐭 RatonIA — *Busca, ratonea, compra*

Comparador **estático** de precios de tecnología para el mercado argentino (teclados mecánicos, mouse, auriculares y micrófonos) entre **Mercado Libre, Amazon, AliExpress, Temu y Shopee**. Todo en **ARS**, con filtros combinables, comparador lado a lado y una sección **Super Ratón** con las mejores ofertas del día generadas automáticamente.

> **Stack:** HTML + CSS + JavaScript puro. Sin build, sin dependencias, sin backend. Funciona en GitHub Pages (incluso en un sitio de proyecto tipo `https://usuario.github.io/ratonIA/`).

---

## 1. Arquitectura y viabilidad real en GitHub Pages

### La regla de oro

El navegador **nunca** hace scraping. Lee tres archivos JSON versionados en el repositorio:

| Archivo | Quién lo escribe | Para qué sirve |
|---|---|---|
| `data/products.json` | Vos / tu automatización | Catálogo, precios, historial y enlaces |
| `data/daily-deals.json` | GitHub Actions (cron diario) | Ofertas ≥ 70% ya calculadas |
| `data/config.json` | Vos / GitHub Actions | Tipo de cambio, umbrales y metadata |

### Qué se puede consultar en tiempo real desde el navegador

- **Tus propios JSON del repositorio** → siempre (mismo origen, cero CORS).
- **APIs públicas que habilitan CORS**, por ejemplo cotizaciones de dólar (`api.bluelytics.com.ar/v2/latest`). Hay que verificarlo con DevTools → Network antes de depender de ellas; si fallan, el sitio conserva el último valor de `config.json`.
- **Enlaces a catálogo/búsqueda de cada tienda** → siempre vigentes. Ej.: `listado.mercadolibre.com.ar/teclado-mecanico`, `amazon.com/s?k=...`. Si el precio cambió, el usuario lo ve al abrir el link. Por eso las tarjetas muestran fecha de actualización.

### Qué requiere un flujo automatizado previo

- **Precios y descuentos reales de las tiendas.** Se ejecuta fuera del navegador, en GitHub Actions (o en un Worker propio), y el resultado se commitea como JSON. Fuentes legítimas:
  - API oficial de Mercado Libre (`api.mercadolibre.com`, con token OAuth).
  - feeds de afiliados / marketplaces que provean JSON propio.
  - un servicio intermediario propio con permisos y control de rate limits.
- **Historial de precios** para distinguir ofertas reales de tachados inflados: se acumula observación tras observación en `history`.

### Qué NO promete este proyecto

- ❌ Scraping desde el browser: las tiendas responden sin cabecera `Access-Control-Allow-Origin`, por lo que `fetch()` del navegador es bloqueado por CORS.
- ❌ Evadir anti-bot / Cloudflare / captchas: además de técnicamente improbable, viola sus términos de uso.
- ❌ Precio "final" en importaciones: USD se convierte con un FX editable y se marca como **estimado**; impuestos, aranceles y envío internacional **no** están incluidos.

### Flujo de datos

```
API oficial / feed de afiliados (fuera del navegador)
        ↓  GitHub Actions · cron 07:00 y 19:00 AR
scripts/update-deals.mjs  →  normaliza, calcula descuento y confiabilidad
        ↓  commit en la rama main
data/daily-deals.json + data/config.json
        ↓  GitHub Pages publica
Navegador: filtra / ordena / compara  →  link a la tienda
```

**CORS resuelto por diseño:** el frontend solo pide archivos del mismo repositorio (`new URL(path, document.baseURI)`, compatible con rutas con prefijo). No hay llamadas cross-origin a tiendas.

---

## 2. Estructura del proyecto

```
ratonia/
├── .github/
│   └── workflows/
│       └── update-deals.yml      # cron diario + commit + disparo de Pages
├── assets/
│   ├── css/
│   │   └── styles.css            # diseño gamer/tech, responsive, sin framework
│   └── js/
│       └── app.js                # filtros, búsqueda, FX, confianza, comparador
├── data/
│   ├── products.json             # 23 productos (18 con oferta + 5 a precio regular)
│   ├── daily-deals.json          # generado por el workflow (o fallback local)
│   └── config.json               # FX, umbrales y metadata
├── scripts/
│   └── update-deals.mjs          # script Node sin dependencias
├── index.html                    # branding, header, hero, ofertas, catálogo
└── README.md                     # esta guía
```

---

## 3. Probarlo en local

Los JSON se cargan con `fetch()`, así que necesitás un servidor local (abrir el HTML con doble clic no funciona por restricciones del navegador):

```powershell
# Desde la carpeta ratonia/
python -m http.server 8000
# o: npx serve .
```

Entrá a **http://localhost:8000**. Probá:

- Buscar `teclado mecanico` con **precio máximo $50.000** → aparece el Royal Kludge RK61 a **precio regular**, sin tachado ni `0%`.
- Elegir tienda **Mercado Libre** → incluye el producto cuyo JSON dice `"store": "mercadolibre"` (alias normalizado).
- Filtrar por Temu + descuento 80%+ → aparece el teclado 60%. El descuento arranca en **Todos** y no oculta precios regulares.
- Activar **Solo ofertas verificadas** en Super Ratón → desaparecen los tachados inflados.
- Probar una combinación sin resultados (ej. `microfono` + Temu + hasta $5.000) → el estado vacío lista los filtros activos y ofrece **Limpiar filtros**.
- Cambiar el FX desde el botón `$` del header → todos los precios USD se recalculan.
- Tildar 2–4 productos en **Comparar** y usar **Comparar ahora**.

---

## 4. Subirlo a GitHub y activar GitHub Pages (paso a paso)

1. Creá un repositorio nuevo en GitHub, por ejemplo **`ratonia`** (público). No hace falta inicializarlo con README.
2. Dentro de la carpeta del proyecto:

   ```powershell
   git init
   git add .
   git commit -m "RatonIA: comparador de precios tech en ARS"
   git branch -M main
   git remote add origin https://github.com/TU-USUARIO/ratonia.git
   git push -u origin main
   ```

3. En el repo, ir a **Settings → Pages**.
4. En **Build and deployment**:
   - **Source:** `Deploy from a branch`
   - **Branch:** `main` · **Folder:** `/ (root)`
   - Guardar.
5. Esperar 1–2 minutos y abrir `https://TU-USUARIO.github.io/ratonia/`.
6. Ir a la pestaña **Actions** → habilitar workflows si GitHub lo pide.
7. Probar el cron manualmente: **Actions → 🐭 Super Ratón · ofertas diarias → Run workflow**. Debe actualizar `data/daily-deals.json` si hay cambios.
8. (Opcional) En **Settings → Actions → General → Workflow permissions**, confirmar **Read and write permissions** para que el bot pueda hacer commit.
9. (Opcional) Si querés dominio propio, agregá un `CNAME` en la raíz y configurá DNS + **Custom domain** en Pages.

> Si preferís Pages vía Actions en lugar de rama, cambiá el Source a **GitHub Actions** y agregá un job con `actions/configure-pages@v5`, `actions/upload-pages-artifact@v3` y `actions/deploy-pages@v4`. El commit del workflow actual ya dispara el deploy cuando Source = branch.

---

## 5. Formato de datos

Cada producto en `data/products.json`:

```jsonc
{
  "id": "ml-logitech-g203",
  "name": "Mouse gamer Logitech G203 Lightsync",
  "category": "mouse",              // teclados | mouse | auriculares | microfonos
  "store": "Mercado Libre",        // Mercado Libre | Amazon | AliExpress | Temu | Shopee
  "price": 39999,                   // precio actual
  "currency": "ARS",                // ARS = final | USD = estimado
  "previousPrice": 74999,           // precio de referencia
  "referenceType": "historical",    // historical | list_price | crossed_price
  "history": [{ "date": "2026-09-22", "price": 69999 }],
  "shipping": "Envío gratis · full filler",
  "taxesIncluded": true,
  "updatedAt": "2026-11-27T06:40:00-03:00",
  "url": "https://listado.mercadolibre.com.ar/mouse-logitech-g203"
}
```

**Producto a precio regular** (sin oferta): omití `previousPrice`, `referenceType` e `history`. Aparece igual en el buscador, con badge **Precio regular** y sin precio tachado:

```jsonc
{
  "id": "ml-rk-rk61",
  "name": "Teclado mecánico Royal Kludge RK61 60% inalámbrico",
  "category": "teclados",
  "store": "Mercado Libre",
  "price": 49999,
  "currency": "ARS"
  // ...resto de campos opcionales
}
```

**Normalización automática:** el buscador convierte alias antes de filtrar:

- Tienda: `mercadolibre`, `MercadoLibre`, `Mercado Libre` → **Mercado Libre**; `aliexpress`, `AliExpress ` → **AliExpress**; igual para Amazon, Temu y Shopee.
- Categoría: `teclado mecanico`, `teclados-mecanicos`, `keyboards` → **teclados**; `raton`/`mice` → **mouse**; `audifonos`/`headphones` → **auriculares**; `microfono`/`mic` → **microfonos**.
- Texto: sin tildes, sin mayúsculas y por tokens parciales (`microfono` encuentra `Micrófonos`).

Usá siempre URLs de **búsqueda/catálogo** en lugar de un producto puntual: no se rompen cuando cambia el stock.

---

## 6. Tipo de cambio y estimaciones

- `data/config.json` → `fx.usdToArs` (por defecto 1350), `fx.source` y `fx.fetchedAt`.
- El botón **FX** del header permite overridear el valor; se guarda en `localStorage` (`ratonia:fx-rate`) y **no** modifica el repo. *Restablecer* vuelve al valor del JSON.
- Precio ARS: se muestra como final, con impuestos incluidos si `taxesIncluded: true`.
- Precio USD: se convierte y se redondea a $100, con etiqueta **USD → ARS** y aviso de **estimado sin impuestos/envío internacional**.

---

## 7. Indicador de confiabilidad del descuento

El descuento es `(anterior - actual) / anterior`. La **confiabilidad** es independiente y se calcula así (misma fórmula en `app.js` y `scripts/update-deals.mjs`):

| Referencia | Base | Significado |
|---|---|---|
| `historical` | 88 | precio de referencia respaldado por historial propio |
| `list_price` | 68 | precio de lista / MSRP |
| `crossed_price` | 32 | precio tachado del retailer (puede estar inflado) |

Ajustes: `+6` si el precio actual es un mínimo histórico confirmado (≥3 muestras), `−12` si está por encima del historial, `−8/−18` si el dato tiene más de 5/10 días, `−8` si viene en USD, `−6` si no incluye impuestos. Resultado 5–100:

- **≥ 75 → Alta · verificada** (color verde)
- **50–74 → Media · revisar** (ámbar)
- **< 50 → Baja · tachado** (rojo)

Los productos **sin descuento no muestran esta barra**: indican `Precio regular · sin descuento informado` y no generan precio anterior falso ni `−0%`. La confiabilidad tampoco se aplica en el comparador para esos productos.

En Super Ratón podés filtrar `50%+`, `70%+`, `80%+` y activar **Solo ofertas verificadas**. Los tachados inflados se muestran, pero marcados: por ejemplo el Redragon Kumara marca −71% con un histórico que nunca superó $89.990 → **baja confianza**.

---

## 8. Catálogo general vs. ofertas destacadas

- `products.json` es la **fuente única del buscador**: entran todos los productos, tengan o no descuento.
- `daily-deals.json` sólo **etiqueta** las ofertas del día y alimenta la sección Super Ratón; nunca se usa para ocultar productos del catálogo.
- El filtro de descuento empieza en **Todos (0%)**. Recién filtra si elegís `20%+`, `50%+` o `80%+`. El checkbox **Solo ofertas del día** es el otro filtro explícito que puede ocultar precios regulares.
- Todas las condiciones se combinan con **AND**: texto + tienda + categoría + precio + descuento + confiabilidad + ofertas.

---

## 9. Automatización

`.github/workflows/update-deals.yml`:

- `cron: '0 7 * * *'` y `cron: '0 19 * * *'` (UTC → 04:00 y 16:00 AR).
- `workflow_dispatch` para ejecución manual.
- Corre `node scripts/update-deals.mjs`, hace commit solo si `data/` cambió y el push dispara GitHub Pages.

El script:

1. Actualiza FX desde Bluelytics (desactivar con `RATONIA_SKIP_FX=1`, elegir oficial con `RATONIA_FX_SOURCE=oficial`).
2. Aplica parches de precios desde `RATONIA_PRICE_FEED_URL` + `RATONIA_PRICE_FEED_TOKEN` (guardar como **Actions Secrets**). Sin esas variables, no intenta redes de tiendas.
3. Recalcula `discount` + `confidence` y reescribe `daily-deals.json` (máximo 8 ofertas, ordenadas por descuento y confiabilidad).
4. Evita commits vacíos comparando el JSON antes de escribir.

Para conectar una fuente real, completar `fetchMarketplaceUpdates()` en `scripts/update-deals.mjs` devolviendo parches como:

```js
[{ id: "ml-logitech-g203", price: 37999, previousPrice: 74999, currency: "ARS",
   updatedAt: new Date().toISOString() }]
```

**Nota de GitHub:** los workflows programados pueden demorarse en iniciar en horas pico y se desactivan tras ~60 días de inactividad del repositorio. Para producción crítica, usá un scheduler externo que llame `workflow_dispatch` vía API.

---

## 10. Límites y aviso legal

Los precios son **informativos**, pueden cambiar sin aviso y no constituyen oferta comercial. RatonIA no es tienda, no procesa pagos y no está afiliado a las marcas. Respetá los términos de servicio de cada marketplace y sus `robots.txt`: cualquier integración futura debe usar APIs autorizadas o feeds propios.
