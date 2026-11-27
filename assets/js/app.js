/* ============================================================
   RatonIA — lógica del sitio estático
   - Carga JSON local (products.json / daily-deals.json / config.json)
   - Filtra, ordena, compara y formatea todo en ARS
   - Sin dependencias, sin backend, compatible con GitHub Pages
   ============================================================ */
(function () {
  "use strict";

  /* ---------- 0. Utilidades DOM y helpers generales ---------- */
  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));
  const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

  const ESCAPES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
  const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (ch) => ESCAPES[ch]);

  /** Normaliza acentos y caracteres especiales para búsquedas tolerantes. */
  const normalize = (value) =>
    String(value || "")
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase()
      .replace(/[^a-z0-9\s%]/g, " ")
      .replace(/\s+/g, " ")
      .trim();

  const nf = new Intl.NumberFormat("es-AR", { maximumFractionDigits: 0 });
  const dateFmt = new Intl.DateTimeFormat("es-AR", { day: "2-digit", month: "short", year: "numeric" });

  /** Formato argentino explícito: "$ 125.000". */
  function formatARS(value, estimated) {
    const rounded = estimated ? Math.round(value / 100) * 100 : Math.round(value);
    return "$ " + nf.format(rounded);
  }

  function safeUrl(url) {
    try {
      const parsed = new URL(url, window.location.href);
      return ["http:", "https:"].includes(parsed.protocol) ? parsed.href : "#";
    } catch (_) {
      return "#";
    }
  }

  function daysSince(iso) {
    if (!iso) return 999;
    const time = Date.parse(iso);
    if (Number.isNaN(time)) return 999;
    return Math.floor((Date.now() - time) / 86400000);
  }

  function relativeDate(iso) {
    const days = daysSince(iso);
    if (days <= 0) return "hoy";
    if (days === 1) return "ayer";
    if (days < 30) return `hace ${days} días`;
    return dateFmt.format(new Date(iso));
  }

  const CATEGORY_LABELS = {
    teclados: "Teclados mecánicos",
    mouse: "Mouse",
    auriculares: "Auriculares",
    microfonos: "Micrófonos",
  };

  const STORES = ["Mercado Libre", "Amazon", "AliExpress", "Temu", "Shopee"];

  /* --- Normalización de datos de entrada ----------------------------------
     El catálogo puede venir con variantes de nombre ("mercadolibre",
     "AliExpress ", "teclado mecanico"). Todo se lleva a un valor canónico
     antes de filtrar o mostrar, para que la tienda/categoría nunca se pierda. */
  const CATEGORY_ALIASES = {
    all: "all", todas: "all", todos: "all",
    teclados: "teclados", teclado: "teclados", tecladosmecanicos: "teclados",
    tecladomecanico: "teclados", tecladomecanicas: "teclados",
    keyboard: "teclados", keyboards: "teclados", mecanico: "teclados", mecanicos: "teclados",
    mouse: "mouse", raton: "mouse", ratones: "mouse", mice: "mouse",
    auriculares: "auriculares", audifonos: "auriculares",
    headphones: "auriculares", headset: "auriculares",
    microfonos: "microfonos", microfono: "microfonos", mic: "microfonos",
    microphone: "microfonos", microphones: "microfonos",
  };

  const STORE_ALIASES = {
    mercadolibre: "Mercado Libre", ml: "Mercado Libre", mercadolibrear: "Mercado Libre",
    amazon: "Amazon", amazoncom: "Amazon", amazonus: "Amazon", amazonar: "Amazon",
    aliexpress: "AliExpress", ali: "AliExpress", aliexpresscom: "AliExpress",
    temu: "Temu",
    shopee: "Shopee", shopeear: "Shopee",
  };

  /** Quita tildes, espacios y signos para comparar alias. */
  const compact = (value) => normalize(value).replace(/\s+/g, "");

  function canonicalCategory(value) {
    const key = compact(value);
    if (!key) return "all";
    return CATEGORY_ALIASES[key] || key;
  }

  function canonicalStore(value) {
    const key = compact(value);
    return STORE_ALIASES[key] || String(value || "").trim();
  }

  function categoryLabel(value) {
    const category = canonicalCategory(value);
    return CATEGORY_LABELS[category] || value;
  }

  const STORAGE_KEY = "ratonia:fx-rate";

  /* ---------- 1. Estado de la aplicación ---------- */
  const state = {
    config: {
      fx: { usdToArs: 1350, source: "Dólar blue referencial", note: "" },
      deals: { discountThreshold: 70, extremeThreshold: 80, minConfidence: 50, maxItems: 8 },
      updatedAt: null,
    },
    catalog: [],
    deals: [],
    dealsMeta: null,
    dealsById: new Set(),
    fxRate: 1350,
    fxDefault: 1350,
    filters: {
      query: "",
      category: "all",
      stores: new Set(),
      priceMin: null,
      priceMax: null,
      discount: 0,
      confidence: 0,
      verifiedOnly: false,
      sort: "relevancia",
    },
    dealFilter: { threshold: 70, verified: false, showAll: false },
    compare: [],
  };

  /* ---------- 2. Cálculos de negocio ---------- */

  /** Descuento porcentual contra el precio de referencia. */
  function discountOf(product) {
    const prev = Number(product.previousPrice);
    const current = Number(product.price);
    if (!prev || !current || prev <= current) return 0;
    return Math.round(((prev - current) / prev) * 1000) / 10;
  }

  /** Un producto tiene oferta sólo si hay un precio anterior válido y mayor. */
  function hasDiscount(product) {
    return discountOf(product) > 0;
  }

  /** Mediana de una lista de precios históricos. */
  function median(values) {
    if (!values.length) return null;
    const sorted = values.slice().sort((a, b) => a - b);
    const middle = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
  }

  /**
   * Confiabilidad del descuento (0-100).
   * Regla: historial propio > precio de lista > precio tachado del retailer.
   * IMPORTANTE: mantener esta fórmula sincronizada con scripts/update-deals.mjs.
   */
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
    const labels = {
      alta: "Alta · verificada",
      media: "Media · revisar",
      baja: "Baja · tachado",
    };
    const sourceLabel = {
      historical: `Historial de ${prices.length} precios`,
      list_price: "Precio de lista",
      crossed_price: "Precio tachado del retailer",
    }[product.referenceType] || "Referencia no especificada";

    return {
      score,
      tier,
      label: labels[tier],
      color: tier === "alta" ? "var(--lime)" : tier === "media" ? "var(--amber)" : "var(--red)",
      reason: [sourceLabel, ...adjustments].join(" · "),
    };
  }

  /** Precio de un producto convertido a ARS. */
  function toARS(product, field = "price") {
    const value = Number(product[field]) || 0;
    return product.currency === "ARS" ? value : value * state.fxRate;
  }

  function isEstimated(product) {
    return product.currency === "USD";
  }

  /** Score de relevancia para la búsqueda por palabra clave. */
  function relevanceScore(product, query, tokens) {
    if (!query) return discountOf(product);
    const haystack = normalize(
      [product.name, product.brand, product.category, categoryLabel(product.category), product.store, canonicalStore(product.store), (product.tags || []).join(" ")].join(" ")
    );
    const name = normalize(product.name);
    let score = 0;
    if (haystack.includes(query)) score += 100;
    if (name.includes(query)) score += 80;
    if (name.startsWith(query)) score += 40;
    tokens.forEach((token) => {
      if (name.includes(token)) score += 30;
      else if (haystack.includes(token)) score += 12;
    });
    return score + discountOf(product) / 100;
  }

  /* ---------- 3. Render de tarjetas ---------- */
  function priceNote(product) {
    const regular = hasDiscount(product) ? "" : " · precio regular, sin descuento informado";
    if (isEstimated(product)) {
      return `<p class="card__price-note card__price-note--warning">Estimado con FX ${state.fxRate} ARS/USD · sin impuestos ni envío internacional${regular}.</p>`;
    }
    return `<p class="card__price-note">Precio final en ARS · ${product.taxesIncluded ? "impuestos incluidos" : "impuestos no especificados"} · ${esc(product.shipping || "Envío a consultar")}${regular}.</p>`;
  }

  function confidenceBlock(product) {
    // Sin descuento no hay nada que verificar: mostramos un estado neutro.
    if (!hasDiscount(product)) {
      return '<div class="confidence confidence--regular">Precio regular · sin descuento informado</div>';
    }
    const confidence = confidenceOf(product);
    return `
      <div class="confidence">
        <div class="confidence__head">
          <span class="confidence__label">Confiabilidad <strong class="tier--${confidence.tier}">${esc(confidence.label)}</strong></span>
          <span class="confidence__score" style="color:${confidence.color}">${confidence.score}</span>
        </div>
        <div class="confidence__bar"><span class="confidence__fill" style="width:${confidence.score}%;--confidence-color:${confidence.color}"></span></div>
        <p class="confidence__reason">${esc(confidence.reason)}</p>
      </div>`;
  }

  function badgesFor(product, discount) {
    const badges = [];
    if (state.dealsById.has(product.id)) badges.push('<span class="badge badge--deal">Oferta del día</span>');
    if (discount >= (state.config.deals.extremeThreshold || 80)) badges.push('<span class="badge badge--extreme">Extrema</span>');
    if (!hasDiscount(product)) badges.push('<span class="badge badge--regular">Precio regular</span>');
    badges.push(isEstimated(product) ? '<span class="badge badge--ars">USD → ARS</span>' : '<span class="badge badge--ars">ARS final</span>');
    return badges.join("");
  }

  function storeMeta(product) {
    const store = canonicalStore(product.store);
    return `
      <div class="card__meta" data-store="${esc(store)}">
        <span class="store-dot" aria-hidden="true"></span>
        <strong>${esc(store)}</strong>
        <span class="sep">•</span>
        <span>★ ${esc(product.rating)} (${nf.format(product.reviews || 0)})</span>
      </div>`;
  }

  function compareCheckbox(product) {
    const checked = state.compare.includes(product.id) ? "checked" : "";
    return `<label class="compare-check" title="Agregar al comparador">
      <input type="checkbox" data-compare="${esc(product.id)}" ${checked} /> Comparar
    </label>`;
  }

  function productCard(product) {
    const discount = discountOf(product);
    const ars = toARS(product);
    const oldArs = toARS(product, "previousPrice");
    const estimated = isEstimated(product);
    return `
      <article class="card" data-store="${esc(canonicalStore(product.store))}" style="--card-accent:var(--store-color, var(--cyan))" data-id="${esc(product.id)}">
        <div class="card__top">
          <span class="card__category">${esc(categoryLabel(product.category))}</span>
          <div class="card__badges">${badgesFor(product, discount)}</div>
        </div>
        <h3 class="card__name">${esc(product.name)}</h3>
        ${storeMeta(product)}
        <div class="card__price-row">
          <span class="card__price ${discount >= 50 ? "card__price--deal" : ""}">${formatARS(ars, estimated)}</span>
          ${hasDiscount(product) && oldArs > ars ? `<span class="card__old">${formatARS(oldArs, estimated)}</span>` : ""}
          ${hasDiscount(product) ? `<span class="card__off">−${discount}%</span>` : ""}
        </div>
        ${priceNote(product)}
        ${confidenceBlock(product)}
        <div class="card__footer">
          ${compareCheckbox(product)}
          <a class="card__link" href="${safeUrl(product.url)}" target="_blank" rel="noopener noreferrer">Ver en ${esc(canonicalStore(product.store))} ↗</a>
        </div>
      </article>`;
  }

  function dealCard(product) {
    const discount = discountOf(product);
    const ars = toARS(product);
    const oldArs = toARS(product, "previousPrice");
    const estimated = isEstimated(product);
    const ribbon = state.dealsById.has(product.id) ? '<span class="card__ribbon">Oferta del día</span>' : "";
    return `
      <article class="card card--deal" style="--card-accent:var(--lime)" data-id="${esc(product.id)}">
        ${ribbon}
        <div class="card__top">
          <div>
            <div class="deal-percent">−${discount}%</div>
            <span class="card__category">${esc(categoryLabel(product.category))}</span>
          </div>
          <div class="card__badges">${discount >= (state.config.deals.extremeThreshold || 80) ? '<span class="badge badge--extreme">Extrema</span>' : ""}</div>
        </div>
        <h3 class="card__name">${esc(product.name)}</h3>
        ${storeMeta(product)}
        <div class="card__price-row">
          <span class="card__price">${formatARS(ars, estimated)}</span>
          ${oldArs > ars ? `<span class="card__old">${formatARS(oldArs, estimated)}</span>` : ""}
        </div>
        ${priceNote(product)}
        ${confidenceBlock(product)}
        <div class="card__footer">
          ${compareCheckbox(product)}
          <a class="card__link" href="${safeUrl(product.url)}" target="_blank" rel="noopener noreferrer">Ir a la tienda ↗</a>
        </div>
      </article>`;
  }

  /* ---------- 4. Filtrado, orden y render principal ---------- */
  function filteredProducts() {
    const f = state.filters;
    const query = normalize(f.query);
    const tokens = query.split(" ").filter(Boolean);

    // Coincidencia parcial por token ("teclado mecanico" = "Teclado mecánico").
    const matchesQuery = (product) => {
      if (!tokens.length) return true;
      const haystack = normalize(
        [product.name, product.brand, product.category, categoryLabel(product.category), product.store, canonicalStore(product.store), (product.tags || []).join(" ")].join(" ")
      );
      const words = haystack.split(" ").filter(Boolean);
      // startsWith también cubre plurales: "microfono" ↔ "microfonos".
      return tokens.every((token) => haystack.includes(token) || words.some((word) => word.startsWith(token)));
    };

    const result = state.catalog.filter((product) => {
      if (f.category !== "all" && canonicalCategory(product.category) !== canonicalCategory(f.category)) return false;
      if (f.stores.size && !f.stores.has(canonicalStore(product.store))) return false;
      const ars = toARS(product);
      if (f.priceMin !== null && Number.isFinite(f.priceMin) && ars < f.priceMin) return false;
      if (f.priceMax !== null && Number.isFinite(f.priceMax) && ars > f.priceMax) return false;
      // Sólo se aplica si el usuario eligió explícitamente un descuento mínimo.
      if (f.discount > 0 && discountOf(product) < f.discount) return false;
      if (f.confidence > 0 && (!hasDiscount(product) || confidenceOf(product).score < f.confidence)) return false;
      if (f.verifiedOnly && !state.dealsById.has(product.id)) return false;
      return matchesQuery(product);
    });

    const sorters = {
      "precio-asc": (a, b) => toARS(a) - toARS(b),
      "precio-desc": (a, b) => toARS(b) - toARS(a),
      descuento: (a, b) => discountOf(b) - discountOf(a),
      confianza: (a, b) => confidenceOf(b).score - confidenceOf(a).score,
      actualizado: (a, b) => Date.parse(b.updatedAt || 0) - Date.parse(a.updatedAt || 0),
      relevancia: (a, b) => relevanceScore(b, query, tokens) - relevanceScore(a, query, tokens),
    };
    return result.sort(sorters[f.sort] || sorters.relevancia);
  }

  function renderDeals() {
    const { threshold, verified, showAll } = state.dealFilter;
    const candidates = state.catalog
      .filter((product) => discountOf(product) >= threshold)
      .filter((product) => !verified || confidenceOf(product).tier === "alta")
      .sort((a, b) => discountOf(b) - discountOf(a));

    $("#dealsCount").textContent = `${candidates.length} oferta${candidates.length === 1 ? "" : "s"}`;
    $("#dealsGrid").innerHTML = candidates.slice(0, showAll ? candidates.length : 4).map(dealCard).join("");
    $("#dealsEmpty").hidden = candidates.length > 0;
    const showAllButton = $("#dealsShowAll");
    showAllButton.hidden = candidates.length <= 4;
    showAllButton.textContent = showAll ? "Ver menos ↑" : `Ver todas las ofertas detectadas (${candidates.length}) ↓`;
  }

  /** Resumen de filtros activos para el estado vacío. */
  function describeActiveFilters() {
    const f = state.filters;
    const items = [];
    if (f.query.trim()) items.push(`Texto: “${f.query.trim()}”`);
    if (f.stores.size) items.push(`Tienda: ${Array.from(f.stores).join(", ")}`);
    if (f.category !== "all") items.push(`Categoría: ${categoryLabel(f.category)}`);
    if (f.priceMin !== null && f.priceMax !== null) items.push(`Precio: ${formatARS(f.priceMin)} – ${formatARS(f.priceMax)}`);
    else if (f.priceMin !== null) items.push(`Desde ${formatARS(f.priceMin)}`);
    else if (f.priceMax !== null) items.push(`Hasta ${formatARS(f.priceMax)}`);
    if (f.discount > 0) items.push(`Descuento: ${f.discount}%+`);
    if (f.confidence > 0) items.push(`Confiabilidad: ${f.confidence}+`);
    if (f.verifiedOnly) items.push("Solo ofertas del día");
    return items.length
      ? items.map((text) => `<span class="pill">${esc(text)}</span>`).join("")
      : '<span class="pill">Sin filtros activos</span>';
  }

  function renderProducts() {
    const products = filteredProducts();
    $("#resultCount").textContent = `${products.length} producto${products.length === 1 ? "" : "s"} encontrado${products.length === 1 ? "" : "s"}`;
    $("#productsGrid").innerHTML = products.map(productCard).join("");
    $("#emptyState").hidden = products.length > 0;
    $("#activeFilters").innerHTML = describeActiveFilters();
  }

  function renderStats() {
    $("#statProducts").textContent = String(state.catalog.length);
    $("#statStores").textContent = String(new Set(state.catalog.map((p) => canonicalStore(p.store))).size);
    $("#statDeals").textContent = String(
      state.catalog.filter((p) => discountOf(p) >= (state.config.deals.discountThreshold || 70)).length
    );
    $("#statUpdated").textContent = relativeDate(state.config.updatedAt || state.dealsMeta?.generatedAt);
    $("#dealsGeneratedAt").textContent = `Generado: ${relativeDate(state.dealsMeta?.generatedAt)}`;

    const stores = new Set(state.catalog.map((p) => canonicalStore(p.store))).size;
    $("#dataStatus").textContent = `${state.catalog.length} productos · ${stores} tiendas · actualizado ${relativeDate(state.config.updatedAt)}`;
  }

  function render() {
    renderStats();
    renderDeals();
    renderProducts();
    renderCompareBar();
  }

  /* ---------- 5. Comparador ---------- */
  function renderCompareBar() {
    const bar = $("#compareBar");
    bar.hidden = state.compare.length === 0;
    $("#compareCount").textContent = `${state.compare.length} producto${state.compare.length === 1 ? "" : "s"}`;
    $("#compareOpen").disabled = state.compare.length < 2;
    $("#compareList").innerHTML = state.compare
      .map((id) => {
        const product = state.catalog.find((p) => p.id === id);
        return product ? `<span class="compare-thumb">${esc(product.name)}</span>` : "";
      })
      .join("");
  }

  function toggleCompare(id) {
    const index = state.compare.indexOf(id);
    if (index >= 0) {
      state.compare.splice(index, 1);
    } else {
      if (state.compare.length >= 4) {
        showToast("Podés comparar hasta 4 productos a la vez.");
        return;
      }
      state.compare.push(id);
    }
    renderCompareBar();
    // Sincronizar todas las casillas (una tarjeta puede aparecer en dos secciones).
    $$("[data-compare]").forEach((input) => {
      input.checked = state.compare.includes(input.dataset.compare);
    });
  }

  function openCompareModal() {
    const chosen = state.compare
      .map((id) => state.catalog.find((p) => p.id === id))
      .filter(Boolean);
    if (chosen.length < 2) return;

    // Ojo: pasar toARS directo a map() le daría el índice como segundo argumento.
    const prices = chosen.map((product) => toARS(product));
    const bestIndex = prices.indexOf(Math.min(...prices));
    const headers = `<thead><tr><th>Producto</th>${chosen.map((p) => `<th>${esc(p.name)}<br><span class="card__category">${esc(canonicalStore(p.store))}</span></th>`).join("")}</tr></thead>`;
    const row = (label, cells) => `<tr><th>${label}</th>${cells}</tr>`;

    $("#compareBody").innerHTML = `
      <table class="compare-table">
        ${headers}
        <tbody>
          ${row(
            "Precio en ARS",
            chosen
              .map((p, i) => `<td class="${i === bestIndex ? "best-price" : ""}"><strong>${formatARS(prices[i], isEstimated(p))}</strong></td>`)
              .join("")
          )}
          ${row("Precio anterior", chosen.map((p) => `<td>${hasDiscount(p) ? formatARS(toARS(p, "previousPrice"), isEstimated(p)) : "—"}</td>`).join(""))}
          ${row("Descuento", chosen.map((p) => `<td>${hasDiscount(p) ? "−" + discountOf(p) + "%" : "Precio regular"}</td>`).join(""))}
          ${row("Confiabilidad", chosen.map((p) => `<td>${hasDiscount(p) ? '<span class="tier--' + confidenceOf(p).tier + '">' + esc(confidenceOf(p).label) + "</span> · " + confidenceOf(p).score + "/100" : "Sin descuento informado"}</td>`).join(""))}
          ${row("Categoría", chosen.map((p) => `<td>${esc(CATEGORY_LABELS[p.category] || p.category)}</td>`).join(""))}
          ${row("Entrega", chosen.map((p) => `<td>${isEstimated(p) ? "Estimado · sin impuestos ni envío internacional" : esc(p.shipping || "A consultar")}</td>`).join(""))}
          ${row("Actualizado", chosen.map((p) => `<td>${relativeDate(p.updatedAt)}</td>`).join(""))}
          ${row(
            "Enlace",
            chosen.map((p) => `<td><a class="card__link" href="${safeUrl(p.url)}" target="_blank" rel="noopener noreferrer">Ver en ${esc(canonicalStore(p.store))} ↗</a></td>`).join("")
          )}
        </tbody>
      </table>
      <p class="compare-note">El mejor precio se calcula sobre el valor convertido a ARS. En productos USD la cifra es estimada y no incluye impuestos, aranceles ni envío internacional.</p>`;

    $("#compareModal").hidden = false;
    document.body.style.overflow = "hidden";
    $("#compareClose").focus();
  }

  function closeCompareModal() {
    $("#compareModal").hidden = true;
    document.body.style.overflow = "";
  }

  let toastTimer;
  function showToast(message) {
    const toast = $("#toast");
    toast.textContent = message;
    toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { toast.hidden = true; }, 3200);
  }

  /* ---------- 6. Cambio de tipo de cambio ---------- */
  function applyFx(value, persist) {
    const rate = Number(value);
    if (!Number.isFinite(rate) || rate <= 0) {
      showToast("Ingresá un tipo de cambio válido (mayor a cero).");
      return;
    }
    state.fxRate = Math.round(rate);
    $("#fxValue").textContent = `FX 1 USD ≈ ${formatARS(state.fxRate)}`;
    $("#fxInput").value = state.fxRate;
    if (persist) localStorage.setItem(STORAGE_KEY, String(state.fxRate));
    render();
    showToast(`Tipo de cambio actualizado: 1 USD ≈ ${formatARS(state.fxRate)}`);
  }

  /* ---------- 7. Carga de datos y enlace de eventos ---------- */
  async function loadJSON(path) {
    const response = await fetch(new URL(path, document.baseURI), { cache: "no-store" });
    if (!response.ok) throw new Error(`${path}: HTTP ${response.status}`);
    return response.json();
  }

  function buildStoreFilters() {
    const counts = {};
    state.catalog.forEach((p) => {
      const store = canonicalStore(p.store);
      counts[store] = (counts[store] || 0) + 1;
    });
    // Primero las tiendas conocidas; después cualquier tienda extra del JSON.
    const stores = [
      ...STORES.filter((store) => counts[store]),
      ...Object.keys(counts).filter((store) => !STORES.includes(store)),
    ];
    $("#storeFilters").innerHTML = stores.map(
      (store) => `
        <label class="store-option" data-store="${esc(store)}">
          <input type="checkbox" value="${esc(store)}" />
          <span class="store-dot" aria-hidden="true"></span>
          <span>${esc(store)}</span>
          <span class="store-option__count">${counts[store]}</span>
        </label>`
    ).join("");
  }

  /** El botón "Todas las tiendas" queda activo cuando no hay tiendas marcadas. */
  function syncStoreAll() {
    const active = state.filters.stores.size === 0;
    const button = $("#storeAll");
    button.classList.toggle("is-active", active);
    button.setAttribute("aria-pressed", String(active));
  }

  function syncQuickButtons() {
    const min = $("#priceMin").value;
    const max = $("#priceMax").value;
    $$("#priceQuick button").forEach((button) => {
      button.classList.toggle("is-active", button.dataset.min === min && button.dataset.max === max);
    });
  }

  function syncDiscountButtons() {
    $$("#discountFilter button").forEach((button) => {
      const active = Number(button.dataset.discount) === state.filters.discount;
      button.classList.toggle("is-active", active);
      button.setAttribute("aria-pressed", String(active));
    });
  }

  function resetFilters() {
    const f = state.filters;
    f.query = "";
    f.category = "all";
    f.stores.clear();
    f.priceMin = null;
    f.priceMax = null;
    f.discount = 0;
    f.confidence = 0;
    f.verifiedOnly = false;
    f.sort = "relevancia";

    $("#search").value = "";
    $$("#categoryChips .chip").forEach((chip) => {
      const active = chip.dataset.category === "all";
      chip.classList.toggle("is-active", active);
      chip.setAttribute("aria-pressed", String(active));
    });
    $$("#storeFilters input").forEach((input) => { input.checked = false; });
    $("#priceMin").value = "";
    $("#priceMax").value = "";
    $("#confidenceFilter").value = "0";
    $("#verifiedOnly").checked = false;
    $("#sort").value = "relevancia";
    syncQuickButtons();
    syncDiscountButtons();
    syncStoreAll();
    renderProducts();
  }

  function bindEvents() {
    // Búsqueda y filtros combinables
    $("#search").addEventListener("input", (event) => {
      state.filters.query = event.target.value;
      renderProducts();
    });

    $("#categoryChips").addEventListener("click", (event) => {
      const chip = event.target.closest("[data-category]");
      if (!chip) return;
      state.filters.category = chip.dataset.category;
      $$("#categoryChips .chip").forEach((item) => {
        const active = item === chip;
        item.classList.toggle("is-active", active);
        item.setAttribute("aria-pressed", String(active));
      });
      renderProducts();
    });

    $("#storeAll").addEventListener("click", () => {
      state.filters.stores.clear();
      $$("#storeFilters input").forEach((input) => { input.checked = false; });
      syncStoreAll();
      renderProducts();
    });

    $("#storeFilters").addEventListener("change", (event) => {
      const input = event.target.closest("input[type=checkbox]");
      if (!input) return;
      const store = canonicalStore(input.value);
      if (input.checked) state.filters.stores.add(store);
      else state.filters.stores.delete(store);
      syncStoreAll();
      renderProducts();
    });

    $("#priceMin").addEventListener("input", (event) => {
      state.filters.priceMin = event.target.value === "" ? null : Number(event.target.value);
      syncQuickButtons();
      renderProducts();
    });
    $("#priceMax").addEventListener("input", (event) => {
      state.filters.priceMax = event.target.value === "" ? null : Number(event.target.value);
      syncQuickButtons();
      renderProducts();
    });

    $("#priceQuick").addEventListener("click", (event) => {
      const button = event.target.closest("button[data-min]");
      if (!button) return;
      $("#priceMin").value = button.dataset.min;
      $("#priceMax").value = button.dataset.max;
      state.filters.priceMin = Number(button.dataset.min);
      state.filters.priceMax = button.dataset.max === "" ? null : Number(button.dataset.max);
      syncQuickButtons();
      renderProducts();
    });

    $("#discountFilter").addEventListener("click", (event) => {
      const button = event.target.closest("button[data-discount]");
      if (!button) return;
      state.filters.discount = Number(button.dataset.discount); // 0 = "Todos" (default)
      syncDiscountButtons();
      renderProducts();
    });

    $("#confidenceFilter").addEventListener("change", (event) => {
      state.filters.confidence = Number(event.target.value);
      renderProducts();
    });
    $("#verifiedOnly").addEventListener("change", (event) => {
      state.filters.verifiedOnly = event.target.checked;
      renderProducts();
    });
    $("#sort").addEventListener("change", (event) => {
      state.filters.sort = event.target.value;
      renderProducts();
    });
    $("#clearFilters").addEventListener("click", resetFilters);
    $("#emptyReset").addEventListener("click", resetFilters);

    // Controles de "Super Ratón"
    $("#dealsThreshold").addEventListener("click", (event) => {
      const button = event.target.closest("button[data-threshold]");
      if (!button) return;
      state.dealFilter.threshold = Number(button.dataset.threshold);
      $$("#dealsThreshold button").forEach((item) => {
        const active = item === button;
        item.classList.toggle("is-active", active);
        item.setAttribute("aria-pressed", String(active));
      });
      renderDeals();
    });
    $("#dealsVerified").addEventListener("change", (event) => {
      state.dealFilter.verified = event.target.checked;
      renderDeals();
    });
    $("#dealsShowAll").addEventListener("click", () => {
      state.dealFilter.showAll = !state.dealFilter.showAll;
      renderDeals();
    });

    // Comparador (delegado: las tarjetas se vuelven a crear en cada render)
    document.addEventListener("change", (event) => {
      const input = event.target.closest("[data-compare]");
      if (input) toggleCompare(input.dataset.compare);
    });
    $("#compareOpen").addEventListener("click", openCompareModal);
    $("#compareClear").addEventListener("click", () => {
      state.compare = [];
      renderCompareBar();
      $$("[data-compare]").forEach((input) => { input.checked = false; });
    });
    $("#compareClose").addEventListener("click", closeCompareModal);
    $("#compareModal").addEventListener("click", (event) => {
      if (event.target.closest("[data-close-modal]")) closeCompareModal();
    });

    // Panel de tipo de cambio
    $("#fxToggle").addEventListener("click", () => {
      const panel = $("#fxPanel");
      panel.hidden = !panel.hidden;
      $("#fxToggle").setAttribute("aria-expanded", String(!panel.hidden));
    });
    $("#fxApply").addEventListener("click", () => applyFx($("#fxInput").value, true));
    $("#fxInput").addEventListener("keydown", (event) => {
      if (event.key === "Enter") applyFx(event.target.value, true);
    });
    $("#fxReset").addEventListener("click", () => {
      localStorage.removeItem(STORAGE_KEY);
      applyFx(state.fxDefault, false);
      showToast("Tipo de cambio del repositorio restablecido.");
    });
    document.addEventListener("click", (event) => {
      if (!event.target.closest(".fx-control")) {
        $("#fxPanel").hidden = true;
        $("#fxToggle").setAttribute("aria-expanded", "false");
      }
    });

    document.addEventListener("keydown", (event) => {
      if (event.key !== "Escape") return;
      if (!$("#compareModal").hidden) closeCompareModal();
      $("#fxPanel").hidden = true;
      $("#fxToggle").setAttribute("aria-expanded", "false");
    });

    // Filtros colapsables en mobile
    $("#toggleFilters").addEventListener("click", () => {
      const panel = $("#filtersPanel");
      panel.hidden = !panel.hidden;
      $("#toggleFilters").setAttribute("aria-expanded", String(!panel.hidden));
    });
  }

  function showFatalError(error) {
    const message = `<div class="empty-state" style="grid-column:1/-1">
      <span aria-hidden="true">⚠️</span>
      <strong>No se pudieron cargar los datos</strong>
      <p>${esc(error.message)}</p>
      <p>Si estás abriendo el HTML con doble clic, iniciá un servidor local: <code>python -m http.server 8000</code> y entrá a <code>http://localhost:8000</code>.</p>
    </div>`;
    $("#productsGrid").innerHTML = message;
    $("#dealsGrid").innerHTML = message;
    $("#dataStatus").textContent = "Error cargando datos locales";
  }

  async function init() {
    bindEvents();

    try {
      const [configResult, catalogResult, dealsResult] = await Promise.allSettled([
        loadJSON("data/config.json"),
        loadJSON("data/products.json"),
        loadJSON("data/daily-deals.json"),
      ]);

      if (configResult.status === "fulfilled") state.config = configResult.value;
      if (catalogResult.status !== "fulfilled") throw catalogResult.reason;
      state.catalog = Array.isArray(catalogResult.value.products) ? catalogResult.value.products : [];

      if (dealsResult.status === "fulfilled") {
        state.deals = Array.isArray(dealsResult.value.deals) ? dealsResult.value.deals : [];
        state.dealsMeta = dealsResult.value;
        state.dealsById = new Set(state.deals.map((deal) => deal.id));
      } else {
        // Fallback: si el workflow aún no generó el archivo, calculamos ofertas igual.
        state.catalog.forEach((product) => {
          if (discountOf(product) >= (state.config.deals.discountThreshold || 70)) state.dealsById.add(product.id);
        });
      }

      state.fxDefault = Number(state.config.fx?.usdToArs) || 1350;
      const stored = Number(localStorage.getItem(STORAGE_KEY));
      state.fxRate = stored > 0 ? stored : state.fxDefault;
      state.dealFilter.threshold = Number(state.config.deals?.discountThreshold) || 70;

      $("#fxValue").textContent = `FX 1 USD ≈ ${formatARS(state.fxRate)}`;
      $("#fxInput").value = state.fxRate;
      $("#fxNote").textContent = state.config.fx?.note || "Los precios en USD son estimados: no incluyen impuestos ni envío internacional.";

      buildStoreFilters();
      syncStoreAll();
      syncDiscountButtons();
      // Sincronizar botón del umbral configurado.
      $$("#dealsThreshold button").forEach((button) => {
        const active = Number(button.dataset.threshold) === state.dealFilter.threshold;
        button.classList.toggle("is-active", active);
        button.setAttribute("aria-pressed", String(active));
      });

      render();
    } catch (error) {
      console.error("[RatonIA]", error);
      showFatalError(error);
    }
  }

  document.addEventListener("DOMContentLoaded", init);
})();
