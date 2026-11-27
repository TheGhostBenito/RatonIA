#!/usr/bin/env node
/**
 * RatonIA · actualizador diario de "Mejores ofertas del día"
 * ---------------------------------------------------------
 * Corre en GitHub Actions (sin dependencias externas, Node 20+).
 *
 * Qué hace:
 *  1. (Opcional) Actualiza el tipo de cambio desde una API pública de cotizaciones.
 *  2. (Opcional) Aplica actualizaciones de precios provistas por adaptadores oficiales.
 *  3. Recalcula descuento + confiabilidad y escribe data/daily-deals.json.
 *
 * Qué NO hace:
 *  - No hace scraping de Mercado Libre / Amazon / AliExpress / Temu / Shopee.
 *    Esos sitios bloquean CORS, usan anti-bot y sus ToS no permiten rasparlos.
 *    Para datos reales, completar fetchMarketplaceUpdates() con APIs oficiales
 *    o feeds de afiliados provistos por variables de entorno/secrets.
 */

import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";

const DATA_DIR = fileURLToPath(new URL("../data/", import.meta.url));
const paths = {
  products: path.join(DATA_DIR, "products.json"),
  deals: path.join(DATA_DIR, "daily-deals.json"),
  config: path.join(DATA_DIR, "config.json"),
};

const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

function discountOf(product) {
  const prev = Number(product.previousPrice);
  const current = Number(product.price);
  if (!prev || !current || prev <= current) return 0;
  return Math.round(((prev - current) / prev) * 1000) / 10;
}

function median(values) {
  if (!values.length) return null;
  const sorted = values.slice().sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function daysSince(iso) {
  if (!iso) return 999;
  const time = Date.parse(iso);
  if (Number.isNaN(time)) return 999;
  return Math.floor((Date.now() - time) / 86400000);
}

/** IMPORTANTE: mantener sincronizado con confidenceOf() en assets/js/app.js. */
function confidenceOf(product) {
  const baseByType = { historical: 88, list_price: 68, crossed_price: 32 };
  let score = baseByType[product.referenceType] ?? 32;
  const adjustments = [];

  const prices = (product.history || [])
    .map((point) => Number(point.price))
    .filter((value) => Number.isFinite(value) && value > 0);
  const med = median(prices);

  if (prices.length >= 3 && med) {
    if (product.price <= med * 0.85) {
      score += 6;
      adjustments.push("mínimo histórico confirmado");
    } else if (product.price > med * 0.95) {
      score -= 12;
      adjustments.push("precio por encima del historial");
    }
  }

  const age = daysSince(product.updatedAt);
  if (age > 10) {
    score -= 18;
    adjustments.push(`dato viejo (${age} días)`);
  } else if (age > 5) {
    score -= 8;
    adjustments.push(`dato con ${age} días`);
  }
  if (product.currency === "USD") {
    score -= 8;
    adjustments.push("USD convertido");
  }
  if (!product.taxesIncluded) {
    score -= 6;
    adjustments.push("impuestos no incluidos");
  }

  score = clamp(score, 5, 100);
  const tier = score >= 75 ? "alta" : score >= 50 ? "media" : "baja";
  const sourceLabel = {
    historical: `Historial de ${prices.length} precios`,
    list_price: "Precio de lista",
    crossed_price: "Precio tachado del retailer",
  }[product.referenceType] || "Referencia no especificada";

  return { score, tier, reason: [sourceLabel, ...adjustments].join(" · ") };
}

/** Escribe solo si el contenido cambió, para no generar commits vacíos. */
async function writeIfChanged(filePath, data) {
  const next = JSON.stringify(data, null, 2) + "\n";
  const current = await readFile(filePath, "utf8").catch(() => "");
  if (current === next) return false;
  await writeFile(filePath, next, "utf8");
  return true;
}

/**
 * Tipo de cambio opcional.
 * API pública con CORS: https://api.bluelytics.com.ar/v2/latest
 * Se puede desactivar con RATONIA_SKIP_FX=1 (útil para probar offline).
 */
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
    if (!Number.isFinite(rate) || rate <= 0) throw new Error("Respuesta sin cotización válida");
    const rounded = Math.round(rate);
    config.fx.usdToArs = rounded;
    config.fx.source = kind === "blue" ? "Dólar blue (Bluelytics)" : "Dólar oficial (Bluelytics)";
    config.fx.fetchedAt = new Date().toISOString();
    return rounded;
  } catch (error) {
    console.warn(`  ! No se pudo actualizar FX: ${error.message}. Se mantiene ${config.fx.usdToArs} ARS/USD.`);
    return null;
  }
}

/**
 * PUNTO DE EXTENSIÓN PARA DATOS REALES.
 *
 * Devolver un array de parches:
 *   [{ id: "ml-logitech-g203", price: 37999, currency: "ARS",
 *      previousPrice: 74999, updatedAt: "2026-11-27T..." }]
 *
 * Fuentes viables (nunca scraping directo):
 *  - API oficial de Mercado Libre (https://api.mercadolibre.com, con token OAuth).
 *  - Programas de afiliados con feeds JSON/XML propios.
 *  - Un servicio propio (Cloudflare Worker / Lambda) que consulte con permisos.
 * Guardar credenciales en GitHub Actions Secrets, jamás en el repositorio.
 */
async function fetchMarketplaceUpdates() {
  const endpoint = process.env.RATONIA_PRICE_FEED_URL;
  if (!endpoint) return [];
  try {
    const response = await fetch(endpoint, {
      signal: AbortSignal.timeout(10000),
      headers: { Accept: "application/json", Authorization: process.env.RATONIA_PRICE_FEED_TOKEN ? `Bearer ${process.env.RATONIA_PRICE_FEED_TOKEN}` : "" },
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await response.json();
    return Array.isArray(data) ? data : [];
  } catch (error) {
    console.warn(`  ! Feed de precios no disponible: ${error.message}. Se usa el catálogo actual.`);
    return [];
  }
}

function applyUpdates(catalog, updates) {
  if (!updates.length) return 0;
  let changed = 0;
  const today = new Date().toISOString().slice(0, 10);

  for (const update of updates) {
    const product = catalog.find((item) => item.id === update.id);
    if (!product) continue;
    let touched = false;
    for (const field of ["price", "previousPrice", "currency", "referenceType", "updatedAt", "shipping", "taxesIncluded"]) {
      if (update[field] !== undefined && update[field] !== product[field]) {
        product[field] = update[field];
        touched = true;
      }
    }
    if (touched) {
      product.history = Array.isArray(product.history) ? product.history : [];
      if (!product.history.some((point) => point.date === today)) {
        product.history.push({ date: today, price: product.price });
        if (product.history.length > 30) product.history.shift();
      }
      changed++;
    }
  }
  return changed;
}

async function main() {
  console.log("🐭 RatonIA · actualizando ofertas del día…\n");

  const config = JSON.parse(await readFile(paths.config, "utf8"));
  const catalogFile = JSON.parse(await readFile(paths.products, "utf8"));
  const catalog = Array.isArray(catalogFile.products) ? catalogFile.products : [];

  const fx = await refreshFx(config);
  console.log(fx ? `  ✓ FX actualizado: 1 USD ≈ $${fx} ARS` : `  · FX sin cambios: 1 USD ≈ $${config.fx.usdToArs} ARS`);

  const updates = await fetchMarketplaceUpdates();
  const patched = applyUpdates(catalog, updates);
  console.log(`  · Parches de tiendas aplicados: ${patched}`);

  const threshold = Number(config.deals.discountThreshold) || 70;
  const maxItems = Number(config.deals.maxItems) || 8;
  const generatedAt = new Date().toISOString();

  // Los productos de precio regular (sin previousPrice) dan discount 0 y
  // quedan fuera del destacado, pero siguen disponibles en el buscador.
  const deals = catalog
    .map((product) => {
      const discount = discountOf(product);
      const confidence = confidenceOf(product);
      return {
        id: product.id,
        discount,
        confidence: confidence.score,
        tier: confidence.tier,
        reason: confidence.reason,
      };
    })
    .filter((deal) => deal.discount >= threshold)
    .sort((a, b) => b.discount - a.discount || b.confidence - a.confidence)
    .slice(0, maxItems);

  const dealsFile = {
    schemaVersion: 1,
    generatedAt,
    generatedBy: "scripts/update-deals.mjs",
    discountThreshold: threshold,
    extremeThreshold: Number(config.deals.extremeThreshold) || 80,
    fx: { usdToArs: config.fx.usdToArs, source: config.fx.source },
    note: "Generado automáticamente por GitHub Actions. confidence mide la confiabilidad del descuento (historial > precio de lista > precio tachado).",
    deals,
  };

  config.updatedAt = generatedAt;
  const dealsChanged = await writeIfChanged(paths.deals, dealsFile);
  const configChanged = await writeIfChanged(paths.config, config);
  const catalogChanged = patched > 0 ? await writeIfChanged(paths.products, catalogFile) : false;

  console.log(`\n  ✓ ${deals.length} ofertas ≥ ${threshold}% (${deals.filter((d) => d.tier === "alta").length} verificadas)`);
  console.log(`  ✓ Archivos modificados: ${[dealsChanged && "daily-deals.json", configChanged && "config.json", catalogChanged && "products.json"].filter(Boolean).join(", ") || "ninguno"}`);
}

main().catch((error) => {
  console.error("✗ Error:", error);
  process.exitCode = 1;
});
