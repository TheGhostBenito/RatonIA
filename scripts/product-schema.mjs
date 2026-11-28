/**
 * RatonIA · esquema v2 y validación compartida
 * -------------------------------------------
 * Un producto es una FICHA CONCRETA, nunca una búsqueda genérica.
 * Este módulo lo usan los scripts de Node. assets/js/app.js replica las
 * mismas reglas de descuento/confianza (marcadas como "sincronizadas").
 */

export const REQUIRED_FIELDS = [
  "id",
  "nombre",
  "tienda",
  "categoria",
  "precioARS",
  "urlProducto",
  "actualizadoEl",
];

export const CATEGORIAS = new Set(["teclados", "mouse", "auriculares", "microfonos"]);
export const TIENDAS = new Set(["Mercado Libre", "Amazon", "AliExpress", "Temu", "Shopee", "Fravega"]);

const CATEGORY_ALIASES = {
  teclados: "teclados", teclado: "teclados", tecladosmecanicos: "teclados",
  tecladomecanico: "teclados", keyboard: "teclados", keyboards: "teclados",
  mouse: "mouse", raton: "mouse", ratones: "mouse", mice: "mouse",
  auriculares: "auriculares", audifonos: "auriculares", headphones: "auriculares",
  microfonos: "microfonos", microfono: "microfonos", mic: "microfonos", microphone: "microfonos",
};

const STORE_ALIASES = {
  mercadolibre: "Mercado Libre", ml: "Mercado Libre",
  amazon: "Amazon", amazoncom: "Amazon", amazonus: "Amazon",
  aliexpress: "AliExpress", ali: "AliExpress",
  temu: "Temu", shopee: "Shopee",
  fravega: "Fravega",
};

const compact = (value) =>
  String(value || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase()
    .replace(/[^a-z0-9]/g, "");

export const normalizeCategory = (value) => {
  const key = compact(value);
  return CATEGORY_ALIASES[key] || key;
};

export const normalizeStore = (value) => STORE_ALIASES[compact(value)] || String(value || "").trim();

export function isHttpsUrl(value) {
  try {
    return new URL(String(value)).protocol === "https:";
  } catch (_) {
    return false;
  }
}

const isNonEmptyString = (value) => typeof value === "string" && value.trim().length > 0;
const isPositiveNumber = (value) => Number.isFinite(Number(value)) && Number(value) > 0;
const daysSince = (iso) => Math.floor((Date.now() - Date.parse(iso)) / 86400000);
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

/** Validación estricta de un producto. Devuelve { ok, errores }. */
export function validateProduct(product) {
  const errores = [];
  if (!product || typeof product !== "object" || Array.isArray(product)) {
    return { ok: false, errores: ["La entrada no es un objeto"] };
  }

  for (const field of REQUIRED_FIELDS) {
    const value = product[field];
    if (field === "precioARS") {
      if (!isPositiveNumber(value)) errores.push("precioARS debe ser un número > 0");
    } else if (!isNonEmptyString(value)) {
      errores.push(`${field} es obligatorio`);
    }
  }

  if (isNonEmptyString(product.id) && !/^[a-z0-9-]+$/i.test(product.id)) {
    errores.push("id sólo puede tener letras, números y guiones");
  }
  if (!isHttpsUrl(product.urlProducto)) {
    errores.push("urlProducto debe ser una URL https:// de la ficha concreta");
  } else if (/[?&]k=|[?&]keyword=|\/search_result|\/s\?|listado\./i.test(product.urlProducto)) {
    errores.push("urlProducto parece una búsqueda genérica, no una ficha de producto");
  }
  if (isNonEmptyString(product.actualizadoEl) && !Number.isFinite(Date.parse(product.actualizadoEl))) {
    errores.push("actualizadoEl no es una fecha válida (ISO 8601)");
  }
  if (isNonEmptyString(product.categoria) && !CATEGORIAS.has(normalizeCategory(product.categoria))) {
    errores.push(`categoria no reconocida: ${product.categoria}`);
  }
  if (isNonEmptyString(product.tienda) && !TIENDAS.has(normalizeStore(product.tienda))) {
    errores.push(`tienda no reconocida: ${product.tienda}`);
  }

  // Descuento: sólo si hay un precio anterior REAL y verificado.
  const prev = product.precioAnteriorARS;
  if (prev !== undefined && prev !== null && prev !== "") {
    if (!isPositiveNumber(prev)) {
      errores.push("precioAnteriorARS debe ser > 0 si se informa");
    } else if (product.precioAnteriorVerificado !== true) {
      errores.push("precioAnteriorARS requiere precioAnteriorVerificado: true");
    } else if (Number(prev) <= Number(product.precioARS)) {
      errores.push("precioAnteriorARS debe ser mayor que precioARS");
    }
  }
  if (product.precioAnteriorVerificado === true && (prev === undefined || prev === null || prev === "")) {
    errores.push("precioAnteriorVerificado: true sin precioAnteriorARS");
  }

  // Moneda de origen: si no es ARS, debe declarar el tipo de cambio usado.
  if (product.monedaOrigen && product.monedaOrigen !== "ARS") {
    if (!isPositiveNumber(product.tipoCambioUsado)) {
      errores.push("monedaOrigen distinta de ARS requiere tipoCambioUsado > 0");
    }
    if (product.precioEstimado !== true) {
      errores.push("monedaOrigen distinta de ARS requiere precioEstimado: true");
    }
  }

  for (const field of ["urlBusqueda", "imagen"]) {
    if (product[field] && !isHttpsUrl(product[field])) {
      errores.push(`${field} debe ser https:// si se informa`);
    }
  }

  return { ok: errores.length === 0, errores };
}

/** Valida un catálogo completo. Nunca devuelve entradas inválidas. */
export function validateCatalog(catalog) {
  const errores = [];
  const productosValidos = [];
  if (!Array.isArray(catalog)) {
    return { ok: false, errores: ["products/productos debe ser un array"], productosValidos };
  }

  const ids = new Set();
  catalog.forEach((product, index) => {
    const result = validateProduct(product);
    if (!result.ok) {
      result.errores.forEach((error) => errores.push(`producto[${index}] (${product?.id || "sin id"}): ${error}`));
      return;
    }
    if (ids.has(product.id)) {
      errores.push(`producto[${index}]: id duplicado "${product.id}"`);
      return;
    }
    ids.add(product.id);
    productosValidos.push(product);
  });

  return { ok: errores.length === 0, errores, productosValidos };
}

/** Descuento real: 0 cuando no hay precio anterior verificado. */
export function descuentoDe(product) {
  const current = Number(product.precioARS);
  const prev = Number(product.precioAnteriorARS);
  if (product.precioAnteriorVerificado !== true || !Number.isFinite(prev) || !(prev > current)) return 0;
  return Math.round(((prev - current) / prev) * 1000) / 10;
}

/** Confiabilidad del descuento verificado. Sincronizado con app.js. */
export function confianzaDe(product) {
  if (!descuentoDe(product)) return null;
  const base = {
    historial: 88,
    ficha: 72,
    lista: 68,
    tachado: 32,
  }[product.referenciaPrecioAnterior] ?? 40;
  let score = base;
  const motivos = [];

  const age = daysSince(product.actualizadoEl);
  if (age > 10) { score -= 18; motivos.push(`dato viejo (${age} días)`); }
  else if (age > 5) { score -= 8; motivos.push(`dato con ${age} días`); }
  if (product.precioEstimado) { score -= 8; motivos.push("precio convertido"); }

  score = clamp(score, 5, 100);
  const tier = score >= 75 ? "alta" : score >= 50 ? "media" : "baja";
  const etiqueta = { alta: "Alta · verificada", media: "Media · revisar", baja: "Baja · revisar" }[tier];
  return {
    score,
    tier,
    etiqueta,
    motivo: [product.referenciaPrecioAnterior || "referencia no declarada", ...motivos].join(" · "),
  };
}
