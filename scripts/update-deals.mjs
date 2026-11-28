#!/usr/bin/env node
/**
 * RatonIA · actualizador diario (Node 20+, sin dependencias)
 * ---------------------------------------------------------
 * 1. Valida el catálogo con el esquema v2. Si está roto, NO escribe nada.
 * 2. (Opcional) Acepta productos COMPLETOS desde un feed autorizado.
 * 3. Recalcula ofertas reales y escribe data/daily-deals.json.
 *
 * Regla de oro: nunca se reemplaza un producto válido por una entrada
 * parcial, vacía o inventada. Nunca se genera una URL de búsqueda como
 * sustituto de urlProducto.
 */

import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import {
  validateCatalog,
  validateProduct,
  descuentoDe,
  confianzaDe,
  normalizeStore,
  normalizeCategory,
} from "./product-schema.mjs";

const DATA_DIR = fileURLToPath(new URL("../data/", import.meta.url));
const paths = {
  products: path.join(DATA_DIR, "products.json"),
  deals: path.join(DATA_DIR, "daily-deals.json"),
  config: path.join(DATA_DIR, "config.json"),
  feed: path.join(DATA_DIR, "feed-tiendas.json"),
};

/** Tiendas que no tienen API pública: viven en el feed local con fichas completas. */
const TIENDAS_DEL_FEED = new Set(["Mercado Libre", "Temu", "Shopee"]);
const DOMINIOS_FEED = {
  "Mercado Libre": /(^|\.)mercadolibre\.com\.ar$/i,
  Temu: /(^|\.)temu\.com$/i,
  Shopee: /(^|\.)shopee\.com\.ar$/i,
};
/** La URL debe ser una ficha concreta, nunca un listado ni una búsqueda. */
const FICHA_FEED = {
  "Mercado Libre": /(^|\/)MLA-\d+/i,
  Temu: /-g-\d+\.html$|goods\.html\?goods_id=\d+/i,
  Shopee: /-i\.\d+\.\d+(?:\?|$)/i,
};

/** Escribe sólo si cambió, para evitar commits vacíos. */
async function writeIfChanged(filePath, data) {
  const next = JSON.stringify(data, null, 2) + "\n";
  const current = await readFile(filePath, "utf8").catch(() => "");
  if (current === next) return false;
  await writeFile(filePath, next, "utf8");
  return true;
}

/** FX informativo: ayuda a documentar el origen, NO recalcula precioARS. */
async function refreshFx(config) {
  if (process.env.RATONIA_SKIP_FX === "1") return null;
  try {
    const response = await fetch("https://api.bluelytics.com.ar/v2/latest", {
      signal: AbortSignal.timeout(8000),
      headers: { Accept: "application/json" },
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await response.json();
    const kind = process.env.RATONIA_FX_SOURCE === "oficial" ? "oficial" : "blue";
    const rate = Number(data?.[kind]?.value_sell);
    if (!Number.isFinite(rate) || rate <= 0) throw new Error("cotización inválida");
    config.fx.usdToArs = Math.round(rate);
    config.fx.source = kind === "blue" ? "Dólar blue (Bluelytics)" : "Dólar oficial (Bluelytics)";
    config.fx.fetchedAt = new Date().toISOString();
    return config.fx.usdToArs;
  } catch (error) {
    console.warn(`  ! FX no actualizado (${error.message}); se mantiene ${config.fx.usdToArs}.`);
    return null;
  }
}

/**
 * Feed autorizado de productos REALES. Por defecto se usa data/feed-tiendas.json
 * (fichas completas de Mercado Libre, Temu y Shopee con precios observados).
 * RATONIA_PRODUCT_FEED_URL permite reemplazarlo por un feed remoto propio.
 */
async function fetchProductUpdates() {
  const endpoint = process.env.RATONIA_PRODUCT_FEED_URL;
  if (!endpoint) {
    try {
      const data = JSON.parse(await readFile(paths.feed, "utf8"));
      const list = data.productos ?? data.products ?? [];
      if (!Array.isArray(list)) throw new Error("el feed local no devuelve una lista");
      return list;
    } catch (error) {
      console.warn(`  ! Feed local no disponible (${error.message}); se usa el catálogo actual.`);
      return [];
    }
  }
  try {
    const response = await fetch(endpoint, {
      signal: AbortSignal.timeout(10000),
      headers: {
        Accept: "application/json",
        ...(process.env.RATONIA_PRODUCT_FEED_TOKEN
          ? { Authorization: `Bearer ${process.env.RATONIA_PRODUCT_FEED_TOKEN}` }
          : {}),
      },
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await response.json();
    const list = Array.isArray(data) ? data : data.productos ?? data.products ?? [];
    if (!Array.isArray(list)) throw new Error("el feed no devuelve una lista");
    return list;
  } catch (error) {
    console.warn(`  ! Feed no disponible (${error.message}); se usa el catálogo actual.`);
    return [];
  }
}

/**
 * Filtro extra del feed: además del esquema v2, exige tienda del feed,
 * procedencia declarada y URL de ficha directa del dominio correspondiente.
 * Las entradas dudosas se descartan sin tocar el catálogo existente.
 */
function filtrarFeed(listado) {
  const validos = [];
  const errores = [];
  listado.forEach((item, index) => {
    const prefijo = `feed[${index}] (${item?.id || "sin id"})`;
    const tienda = normalizeStore(item?.tienda);
    const validacion = validateProduct(item);
    if (!validacion.ok) {
      errores.push(`${prefijo} descartado: ${validacion.errores.join("; ")}`);
      return;
    }
    if (!TIENDAS_DEL_FEED.has(tienda)) {
      errores.push(`${prefijo} descartado: tienda "${tienda}" no permitida en el feed`);
      return;
    }
    if (typeof item.fuenteDatos !== "string" || !item.fuenteDatos.trim()) {
      errores.push(`${prefijo} descartado: falta fuenteDatos verificable`);
      return;
    }
    let url;
    try {
      url = new URL(item.urlProducto);
    } catch (_) {
      errores.push(`${prefijo} descartado: urlProducto inválida`);
      return;
    }
    if (
      !DOMINIOS_FEED[tienda]?.test(url.hostname) ||
      !FICHA_FEED[tienda]?.test(`${url.pathname}${url.search}`)
    ) {
      errores.push(`${prefijo} descartado: urlProducto no es una ficha directa de ${tienda}`);
      return;
    }
    validos.push(item);
  });
  return { validos, errores };
}

/** El feed manda en sus tres tiendas; el resto del catálogo no se toca. */
function mergeValidProducts(catalog, updates, warnings) {
  const tiendasDelFeed = new Set(updates.map((product) => normalizeStore(product.tienda)));
  const byId = new Map(
    catalog
      .filter((product) => !tiendasDelFeed.has(normalizeStore(product.tienda)))
      .map((product) => [product.id, product])
  );
  const reemplazados = catalog.filter((product) =>
    tiendasDelFeed.has(normalizeStore(product.tienda))
  ).length;
  let accepted = 0;
  let changed = reemplazados;

  updates.forEach((item) => {
    const product = {
      ...item,
      tienda: normalizeStore(item.tienda),
      categoria: normalizeCategory(item.categoria),
    };
    const previous = catalog.find((original) => original.id === product.id);
    if (!previous || JSON.stringify(previous) !== JSON.stringify(product)) changed++;
    byId.set(product.id, product);
    accepted++;
  });

  const merged = Array.from(byId.values());
  const result = validateCatalog(merged);
  if (!result.ok) {
    warnings.push("El catálogo resultante sería inválido; se conserva el anterior sin cambios.");
    return { catalog, changed: 0, rejected: updates.length };
  }
  return { catalog: result.productosValidos, changed, rejected: updates.length - accepted };
}

async function main() {
  console.log("🐭 RatonIA · validando y actualizando ofertas reales…\n");

  const config = JSON.parse(await readFile(paths.config, "utf8"));
  const rawProducts = JSON.parse(await readFile(paths.products, "utf8"));
  const catalog = rawProducts.productos ?? rawProducts.products ?? [];

  // Gate de seguridad: si el catálogo actual está roto, no se escribe nada.
  const currentValidation = validateCatalog(catalog);
  if (!currentValidation.ok) {
    console.error("✗ Catálogo actual inválido. No se sobrescribe ningún archivo:");
    currentValidation.errores.forEach((error) => console.error(`  - ${error}`));
    process.exitCode = 1;
    return;
  }
  console.log(`  ✓ Catálogo actual válido: ${catalog.length} producto(s).`);

  const fx = await refreshFx(config);
  console.log(fx ? `  · FX informativo: 1 USD ≈ $${fx}` : `  · FX sin cambios: 1 USD ≈ $${config.fx.usdToArs}`);

  const warnings = [];
  const feedCrudo = await fetchProductUpdates();
  const { validos: updates, errores: erroresFeed } = filtrarFeed(feedCrudo);
  erroresFeed.forEach((error) => console.warn(`  ! ${error}`));
  const merged = mergeValidProducts(catalog, updates, warnings);
  warnings.forEach((warning) => console.warn(`  ! ${warning}`));
  console.log(
    `  · Feed ${process.env.RATONIA_PRODUCT_FEED_URL ? "remoto" : "local data/feed-tiendas.json"}: ` +
      `${updates.length} ficha(s) válida(s), ${feedCrudo.length - updates.length} descartada(s).`
  );

  const descuentoMinimo = Number(config.descuentos?.minimo ?? config.deals?.discountThreshold) || 70;
  const maxOfertas = Number(config.descuentos?.maxOfertas ?? config.deals?.maxItems) || 8;
  const confianzaMinima = Number(config.descuentos?.confianzaMinima ?? config.deals?.minConfidence) || 50;
  const generadoEl = new Date().toISOString();

  // Cada oferta es una copia del producto concreto, con su urlProducto.
  const ofertas = merged.catalog
    .map((product) => {
      const confianza = confianzaDe(product);
      return {
        ...product,
        descuentoPct: descuentoDe(product),
        confianza,
      };
    })
    .filter((product) => product.descuentoPct >= descuentoMinimo)
    .sort((a, b) => b.descuentoPct - a.descuentoPct || (b.confianza?.score ?? 0) - (a.confianza?.score ?? 0))
    .slice(0, maxOfertas);

  const dealsFile = {
    schemaVersion: 2,
    generatedAt: generadoEl,
    generatedBy: "scripts/update-deals.mjs",
    descuentoMinimo,
    confianzaMinima,
    nota: "Vista derivada de productos concretos. Cada oferta conserva urlProducto y actualizadoEl; el descuento sólo existe si precioAnteriorARS está verificado.",
    ofertas,
  };

  config.updatedAt = generadoEl;
  const productsFile = {
    ...rawProducts,
    estado: merged.catalog.length ? "activo" : "sin-datos-verificados",
    productos: merged.catalog,
  };

  const dealsChanged = await writeIfChanged(paths.deals, dealsFile);
  const configChanged = await writeIfChanged(paths.config, config);
  const productsChanged = merged.changed > 0 ? await writeIfChanged(paths.products, productsFile) : false;

  console.log(`\n  ✓ ${ofertas.length} oferta(s) reales ≥ ${descuentoMinimo}% (${ofertas.filter((o) => o.confianza?.tier === "alta").length} con confianza alta)`);
  console.log(`  ✓ Modificados: ${[dealsChanged && "daily-deals.json", configChanged && "config.json", productsChanged && "products.json"].filter(Boolean).join(", ") || "ninguno"}`);
}

main().catch((error) => {
  console.error("✗ Error:", error);
  process.exitCode = 1;
});
