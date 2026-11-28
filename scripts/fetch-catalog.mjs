#!/usr/bin/env node
/**
 * RatonIA · obtención automática de FICHAS REALES (Node 20+, sin dependencias)
 * --------------------------------------------------------------------------
 * Fuentes automáticas verificadas hasta ahora:
 *   1) Fravega: GraphQL público (https://www.fravega.com/api/v2). Listing +
 *      detalle por SKU → https://www.fravega.com/p/<slug>-<code>/.
 *   2) AliExpress: itemList de sus listados oficiales en ARS. Cada item trae
 *      productId, título, salePrice y originalPrice → URL directa
 *      https://es.aliexpress.com/item/<productId>.html.
 *
 * Solo publica productos con URL directa de ficha, precio ARS observado,
 * precio anterior real (si es mayor) y fecha ISO de la observación.
 *
 * Reglas de seguridad:
 *   - Nunca genera URLs de búsqueda genérica como urlProducto.
 *   - Si una fuente/categoría falla, conserva los productos de esa tienda y
 *     categoría que ya existían. Si fallan todas, no modifica el catálogo.
 *   - Si el catálogo actual está roto, no escribe nada y falla el workflow.
 *   - Mercado Libre, Temu y Shopee no tienen API pública accesible: sus
 *     fichas completas se cargan desde data/feed-tiendas.json (verificado
 *     en update-deals.mjs). Nunca se inventan precios ni URLs de búsqueda.
 */

import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import {
  validateCatalog,
  normalizeStore,
  normalizeCategory,
  descuentoDe,
} from "./product-schema.mjs";

const DATA_DIR = fileURLToPath(new URL("../data/", import.meta.url));
const productsPath = path.join(DATA_DIR, "products.json");

const ENDPOINT = process.env.RATONIA_FRAVEGA_API || "https://www.fravega.com/api/v2";
const LIST_SIZE = Math.max(1, Number(process.env.RATONIA_FETCH_SIZE) || 12);
const KEEP_PER_CATEGORY = Math.max(1, Number(process.env.RATONIA_FETCH_KEEP) || 8);
const delayConfig = Number(process.env.RATONIA_FETCH_DELAY_MS);
const DELAY_MS = Number.isFinite(delayConfig) ? Math.max(0, delayConfig) : 120;

const CATEGORIAS = [
  {
    key: "teclados",
    nombre: "Teclados mecánicos",
    pathCategoria: "informatica/accesorios-de-informatica/teclados",
    keyword: "mecanico",
  },
  {
    key: "mouse",
    nombre: "Mouse",
    pathCategoria: "informatica/gaming-pc/mouses",
    keyword: "mouse",
  },
  {
    key: "auriculares",
    nombre: "Auriculares",
    pathCategoria: "audio/auriculares",
    keyword: "auriculares",
  },
  {
    key: "microfonos",
    nombre: "Micrófonos",
    pathCategoria: "audio/microfonos",
    keyword: "microfono",
  },
];

/** Listados oficiales de AliExpress que entregan precios en ARS por itemId. */
const ALI_SEEDS = [
  {
    key: "teclados",
    nombre: "Teclados mecánicos (AliExpress)",
    url: "https://es.aliexpress.com/w/wholesale-mechanical-keyboard.html",
  },
  {
    key: "mouse",
    nombre: "Mouse (AliExpress)",
    url: "https://es.aliexpress.com/w/wholesale-wireless-mouse.html",
  },
  {
    key: "auriculares",
    nombre: "Auriculares (AliExpress)",
    url: "https://es.aliexpress.com/w/wholesale-headphones.html",
  },
  {
    key: "microfonos",
    nombre: "Micrófonos (AliExpress)",
    url: "https://es.aliexpress.com/w/wholesale-microphone.html",
  },
];

const LIST_QUERY = `
query GetItems($filters: Filters, $presentationFilters: PresentationFilters, $pagination: Pagination, $sorting: SortOption) {
  items(filters: $filters, presentationFilters: $presentationFilters, pagination: $pagination, sorting: $sorting) {
    total
    results {
      code
      item { title slug brand { name } }
      pricing { channel salePrice listPrice discount }
    }
  }
}`;

const DETAIL_QUERY = `
query DetalleProducto($sku: NonEmptyString!) {
  sku(code: $sku) {
    code
    item {
      title
      slug
      brand { name }
      images
    }
    seller { commercialName }
    pricing(channel: "fravega-ecommerce") {
      channel
      listPrice
      salePrice
      discount
    }
  }
}`;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const redondear = (value) => Math.round(Number(value) * 100) / 100;

async function graphql(payload) {
  const response = await fetch(ENDPOINT, {
    method: "POST",
    headers: {
      accept: "*/*",
      "content-type": "application/json",
      origin: "https://www.fravega.com",
      referer: "https://www.fravega.com/",
      "user-agent": "RatonIA catalog updater (static price comparator)",
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(20000),
  });

  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const json = await response.json();
  if (Array.isArray(json.errors) && json.errors.length) {
    throw new Error(json.errors.map((error) => error.message).join(" | "));
  }
  return json.data;
}

/** Primer bloque de pricing del canal de e-commerce (o el que haya). */
function pricingDe(sku) {
  const bloques = Array.isArray(sku?.pricing) ? sku.pricing : sku?.pricing ? [sku.pricing] : [];
  return (
    bloques.find((item) => item?.channel === "fravega-ecommerce") ||
    bloques[0] ||
    {}
  );
}

function imagenDe(sku) {
  const imagenes = sku?.item?.images;
  const primera = Array.isArray(imagenes) ? imagenes.find(Boolean) : imagenes;
  if (!primera) return undefined;
  const nombre = String(primera).trim();
  if (/^https?:\/\//i.test(nombre)) return nombre;
  return `https://images.fravega.com/f500/${nombre}`;
}

/** Detalle concreto → producto del esquema v2. Devuelve null si no es válido. */
async function productoDesdeDetalle(sku, categoria) {
  const code = String(sku?.code || "").trim();
  const slug = String(sku?.item?.slug || "").trim();
  const titulo = String(sku?.item?.title || "").trim();
  if (!/^[a-z0-9-]+$/i.test(code) || !slug || !titulo) return null;

  const pricing = pricingDe(sku);
  const precioARS = Number(pricing.salePrice);
  const precioAnteriorARS = Number(pricing.listPrice);
  if (!Number.isFinite(precioARS) || precioARS <= 0) return null;

  const urlProducto = `https://www.fravega.com/p/${encodeURI(slug)}-${code}/`;
  const producto = {
    id: `fravega-${code}`,
    nombre: titulo,
    tienda: "Fravega",
    categoria: categoria.key,
    marca: String(sku?.item?.brand?.name || "").trim() || undefined,
    precioARS: redondear(precioARS),
    urlProducto,
    actualizadoEl: new Date().toISOString(),
    monedaOrigen: "ARS",
    precioEstimado: false,
    sujetoACambios: true,
    fuenteDatos: "Fravega GraphQL /api/v2 · getProductDetails_Shopping",
    fuenteCategoria: categoria.pathCategoria,
    imagen: imagenDe(sku),
  };

  if (
    Number.isFinite(precioAnteriorARS) &&
    precioAnteriorARS > precioARS
  ) {
    producto.precioAnteriorARS = redondear(precioAnteriorARS);
    producto.precioAnteriorVerificado = true;
    producto.referenciaPrecioAnterior = "ficha";
  }

  return producto;
}

/** Lista + detalle de una categoría. Si algo falla, lanza y se conserva lo anterior. */
async function fetchCategoria(categoria) {
  const data = await graphql({
    operationName: "GetItems",
    variables: {
      filters: {
        keywords: categoria.keyword,
        categories: { path: categoria.pathCategoria, attributes: [] },
      },
      presentationFilters: {
        priceChannel: "fravega-ecommerce",
        cockadeTag: "listing",
        collections: { aggregable: true, onlyThoseWithCockade: true },
      },
      pagination: { size: LIST_SIZE, from: 0 },
      sorting: "HIGHEST_DISCOUNT",
    },
    query: LIST_QUERY,
  });

  const candidatos = Array.isArray(data?.items?.results) ? data.items.results : [];
  if (!candidatos.length) throw new Error("el listing no devolvió resultados");

  const productos = [];
  for (const candidato of candidatos) {
    const code = String(candidato?.code || "").trim();
    if (!/^[a-z0-9-]+$/i.test(code)) continue;
    try {
      const detalle = await graphql({
        operationName: "DetalleProducto",
        variables: { sku: code },
        query: DETAIL_QUERY,
      });
      const producto = await productoDesdeDetalle(detalle?.sku, categoria);
      if (producto) productos.push(producto);
    } catch (error) {
      console.warn(`    ! SKU ${code} omitido: ${error.message}`);
    }
    if (DELAY_MS) await sleep(DELAY_MS);
  }

  // Prioriza descuentos reales; el catálogo se arma con todos los válidos.
  productos.sort(
    (a, b) =>
      descuentoDe(b) - descuentoDe(a) ||
      Number(a.precioARS) - Number(b.precioARS)
  );
  return productos.slice(0, KEEP_PER_CATEGORY);
}

async function fetchHtml(url) {
  const response = await fetch(url, {
    headers: {
      accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8",
      "accept-language": "es-AR,es;q=0.9,en;q=0.8",
      "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    },
    signal: AbortSignal.timeout(25000),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.text();
}

/** Extrae un array JSON del HTML respetando comillas y escapes. */
function extraerArrayJson(texto, marcador) {
  const inicio = texto.indexOf(marcador);
  if (inicio < 0) return null;
  let desde = texto.indexOf("[", inicio + marcador.length);
  if (desde < 0) return null;
  let profundidad = 0;
  let enCadena = false;
  let escapado = false;
  for (let i = desde; i < texto.length; i++) {
    const ch = texto[i];
    if (enCadena) {
      if (escapado) escapado = false;
      else if (ch === "\\") escapado = true;
      else if (ch === '"') enCadena = false;
      continue;
    }
    if (ch === '"') {
      enCadena = true;
      continue;
    }
    if (ch === "[") profundidad++;
    else if (ch === "]") {
      profundidad--;
      if (profundidad === 0) return texto.slice(desde, i + 1);
    }
  }
  return null;
}

/** Tarjeta del itemList de AliExpress → producto v2, o null si no es verificable. */
function productoDesdeAli(item, categoria) {
  const id = String(item?.productId || "").trim();
  const titulo = String(item?.title?.displayTitle || "").trim();
  const precioARS = Number(item?.prices?.salePrice?.minPrice);
  const moneda = item?.prices?.salePrice?.currencyCode;
  if (!/^\d+$/.test(id) || !titulo || moneda !== "ARS") return null;
  if (!Number.isFinite(precioARS) || precioARS <= 0) return null;

  const imagen = String(item?.image?.imgUrl || "").trim();
  const producto = {
    id: `aliexpress-${id}`,
    nombre: titulo,
    tienda: "AliExpress",
    categoria: categoria.key,
    precioARS: redondear(precioARS),
    urlProducto: `https://es.aliexpress.com/item/${id}.html`,
    actualizadoEl: new Date().toISOString(),
    monedaOrigen: "ARS",
    precioEstimado: false,
    sujetoACambios: true,
    fuenteDatos: "AliExpress · itemList del listado oficial (ARS)",
    fuenteCategoria: categoria.url,
  };
  if (imagen) producto.imagen = imagen.startsWith("//") ? `https:${imagen}` : imagen;

  const precioAnteriorARS = Number(item?.prices?.originalPrice?.minPrice);
  if (Number.isFinite(precioAnteriorARS) && precioAnteriorARS > precioARS) {
    producto.precioAnteriorARS = redondear(precioAnteriorARS);
    producto.precioAnteriorVerificado = true;
    producto.referenciaPrecioAnterior = "ficha";
  }
  return producto;
}

/** Página de listado de AliExpress → fichas concretas con precio en ARS. */
async function fetchAliExpress(categoria) {
  const html = await fetchHtml(categoria.url);
  const crudo = extraerArrayJson(html, '"itemList":{"content":');
  if (!crudo) throw new Error("el listado no expone itemList");
  const items = JSON.parse(crudo);
  if (!Array.isArray(items) || !items.length) throw new Error("itemList vacío");

  const productos = items
    .map((item) => productoDesdeAli(item, categoria))
    .filter(Boolean);
  if (!productos.length) throw new Error("sin precios ARS verificables");

  productos.sort(
    (a, b) =>
      descuentoDe(b) - descuentoDe(a) ||
      Number(a.precioARS) - Number(b.precioARS)
  );
  return productos.slice(0, KEEP_PER_CATEGORY);
}

/** Reemplaza sólo el bloque (tienda + categoría) que se acaba de verificar. */
function reemplazarBloque(porId, catalogoActual, tienda, categoriaKey, productos) {
  catalogoActual
    .filter(
      (producto) =>
        normalizeStore(producto.tienda) === tienda &&
        (!categoriaKey || normalizeCategory(producto.categoria) === categoriaKey)
    )
    .forEach((producto) => porId.delete(producto.id));
  productos.forEach((producto) => porId.set(producto.id, producto));
}

async function writeIfChanged(filePath, data) {
  const next = JSON.stringify(data, null, 2) + "\n";
  const current = await readFile(filePath, "utf8").catch(() => "");
  if (current === next) return false;
  await writeFile(filePath, next, "utf8");
  return true;
}

async function main() {
  console.log("🐭 RatonIA · obteniendo fichas reales de Fravega y AliExpress…\n");

  const raw = JSON.parse(await readFile(productsPath, "utf8"));
  const catalogoActual = raw.productos ?? raw.products ?? [];
  const validacionActual = validateCatalog(catalogoActual);
  if (!validacionActual.ok) {
    console.error("✗ Catálogo actual inválido. No se sobrescribe nada:");
    validacionActual.errores.forEach((error) => console.error(`  - ${error}`));
    process.exitCode = 1;
    return;
  }

  const porId = new Map(catalogoActual.map((producto) => [producto.id, producto]));
  const fallos = [];
  let obtenidos = 0;

  for (const categoria of CATEGORIAS) {
    try {
      const productos = await fetchCategoria(categoria);
      if (!productos.length) throw new Error("sin productos válidos en el detalle");

      reemplazarBloque(porId, catalogoActual, "Fravega", categoria.key, productos);
      obtenidos += productos.length;
      console.log(
        `  ✓ ${categoria.nombre}: ${productos.length} ficha(s) ` +
          `(${productos.filter((p) => descuentoDe(p) > 0).length} con descuento verificado).`
      );
    } catch (error) {
      fallos.push(`${categoria.key}: ${error.message}`);
      console.warn(`  ! ${categoria.nombre}: se conserva el bloque anterior (${error.message}).`);
    }
  }

  for (const categoria of ALI_SEEDS) {
    try {
      const productos = await fetchAliExpress(categoria);
      if (!productos.length) throw new Error("sin fichas válidas en el itemList");

      reemplazarBloque(porId, catalogoActual, "AliExpress", categoria.key, productos);
      obtenidos += productos.length;
      console.log(
        `  ✓ ${categoria.nombre}: ${productos.length} ficha(s) ` +
          `(${productos.filter((p) => descuentoDe(p) > 0).length} con descuento verificado).`
      );
    } catch (error) {
      fallos.push(`aliexpress/${categoria.key}: ${error.message}`);
      console.warn(
        `  ! ${categoria.nombre}: se conserva el bloque anterior (${error.message}).`
      );
    }
    if (DELAY_MS) await sleep(DELAY_MS);
  }

  console.log(
    "  · Mercado Libre, Temu y Shopee: fichas completas desde data/feed-tiendas.json " +
      "(se integran en update-deals.mjs; aquí no se sobrescriben)."
  );

  if (!obtenidos) {
    console.warn("\n! No se obtuvo ninguna ficha nueva. El catálogo queda intacto.");
    return;
  }

  const fusionados = Array.from(porId.values());
  const validacion = validateCatalog(fusionados);
  if (!validacion.ok) {
    console.error("\n✗ El catálogo resultante sería inválido. No se escribe nada:");
    validacion.errores.forEach((error) => console.error(`  - ${error}`));
    process.exitCode = 1;
    return;
  }

  const ahora = new Date().toISOString();
  const siguiente = {
    ...raw,
    schemaVersion: 2,
    estado: validacion.productosValidos.length ? "activo" : "sin-datos-verificados",
    nota:
      "Catálogo general. Cada entrada es una ficha concreta con urlProducto directa. " +
      "Fravega se obtiene de su GraphQL público y se verifica contra el detalle del SKU; " +
      "AliExpress se obtiene del itemList oficial de cada listado, con precios en ARS por productId; " +
      "Mercado Libre, Temu y Shopee se cargan desde data/feed-tiendas.json con fichas completas y precios observados.",
    camposRequeridos: [
      "id", "nombre", "tienda", "categoria", "precioARS", "urlProducto", "actualizadoEl",
    ],
    ultimaSincronizacion: ahora,
    fuenteAutomatica: "https://www.fravega.com/api/v2",
    fuentesAutomaticas: [
      "https://www.fravega.com/api/v2",
      "https://es.aliexpress.com/w/wholesale-mechanical-keyboard.html",
      "https://es.aliexpress.com/w/wholesale-wireless-mouse.html",
      "https://es.aliexpress.com/w/wholesale-headphones.html",
      "https://es.aliexpress.com/w/wholesale-microphone.html",
    ],
    productos: validacion.productosValidos,
  };

  const cambio = await writeIfChanged(productsPath, siguiente);
  console.log(
    `\n✓ ${obtenidos} ficha(s) procesada(s); catálogo final: ${validacion.productosValidos.length} producto(s).`
  );
  if (fallos.length) console.warn(`  · Categorías con datos conservados: ${fallos.join(" | ")}`);
  console.log(`  · products.json: ${cambio ? "actualizado" : "sin cambios"}.`);
}

main().catch((error) => {
  console.error("✗ Error:", error);
  process.exitCode = 1;
});
