/* ============================================================
   RatonIA v2 — lógica del sitio estático
   - products.json = catálogo de FICHAS CONCRETAS (urlProducto directa)
   - daily-deals.json = vista derivada con ofertas reales
   - Precio obligatorio: precioARS. Descuento opcional y verificado.
   Reglas de descuento/confianza sincronizadas con scripts/product-schema.mjs
   ============================================================ */
(function () {
  "use strict";

  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));
  const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

  const ESCAPES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
  const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (ch) => ESCAPES[ch]);

  const normalize = (value) =>
    String(value || "")
      .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
      .toLowerCase().replace(/[^a-z0-9\s%]/g, " ")
      .replace(/\s+/g, " ").trim();

  const compact = (value) => normalize(value).replace(/\s+/g, "");
  const nf = new Intl.NumberFormat("es-AR", { maximumFractionDigits: 0 });
  const dateTimeFmt = new Intl.DateTimeFormat("es-AR", {
    day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit",
  });
  const dateFmt = new Intl.DateTimeFormat("es-AR", { day: "2-digit", month: "short", year: "numeric" });

  const formatARS = (value) => "$ " + nf.format(Math.round(Number(value) || 0));
  const formatFecha = (iso) => {
    const date = new Date(iso);
    return Number.isNaN(date.getTime()) ? "fecha desconocida" : dateTimeFmt.format(date);
  };
  const relativeDate = (iso) => {
    const days = daysSince(iso);
    if (days >= 999) return "fecha desconocida";
    if (days <= 0) return "hoy";
    if (days === 1) return "ayer";
    if (days < 30) return `hace ${days} días`;
    return dateFmt.format(new Date(iso));
  };

  function safeUrl(value) {
    try {
      const url = new URL(String(value));
      return url.protocol === "https:" ? url.href : "#";
    } catch (_) {
      return "#";
    }
  }

  function daysSince(iso) {
    const time = Date.parse(iso);
    return Number.isNaN(time) ? 999 : Math.floor((Date.now() - time) / 86400000);
  }

  const CATEGORY_LABELS = {
    teclados: "Teclados mecánicos",
    mouse: "Mouse",
    auriculares: "Auriculares",
    microfonos: "Micrófonos",
  };
  const STORES = ["Mercado Libre", "Amazon", "AliExpress", "Temu", "Shopee", "Fravega"];
  const STORE_SET = new Set(STORES);
  const CATEGORIAS = new Set(Object.keys(CATEGORY_LABELS));

  const CATEGORY_ALIASES = {
    teclados: "teclados", teclado: "teclados", tecladosmecanicos: "teclados",
    tecladomecanico: "teclados", keyboard: "teclados", keyboards: "teclados",
    mouse: "mouse", raton: "mouse", ratones: "mouse", mice: "mouse",
    auriculares: "auriculares", audifonos: "auriculares", headphones: "auriculares",
    microfonos: "microfonos", microfono: "microfonos", mic: "microfonos",
    microphone: "microfonos",
  };
  const STORE_ALIASES = {
    mercadolibre: "Mercado Libre", ml: "Mercado Libre",
    amazon: "Amazon", amazoncom: "Amazon", amazonus: "Amazon",
    aliexpress: "AliExpress", ali: "AliExpress",
    temu: "Temu", shopee: "Shopee",
    fravega: "Fravega",
  };

  const canonicalCategory = (value) => CATEGORY_ALIASES[compact(value)] || compact(value);
  const canonicalStore = (value) => STORE_ALIASES[compact(value)] || String(value || "").trim();
  const categoryLabel = (value) => CATEGORY_LABELS[canonicalCategory(value)] || value;
  const STORAGE_KEY = "ratonia:fx-rate";

  /* ---------- Estado ---------- */
  const state = {
    config: {
      fx: { usdToArs: 1350, source: "Referencia", note: "" },
      descuentos: { minimo: 70, extremo: 80, confianzaMinima: 50, maxOfertas: 8 },
      updatedAt: null,
    },
    catalog: [],
    invalidCount: 0,
    dealsMeta: null,
    dealsById: new Set(),
    fxRate: 1350,
    fxDefault: 1350,
    filters: {
      query: "", category: "all", stores: new Set(),
      priceMin: null, priceMax: null,
      descuento: 0, confianza: 0, soloOfertas: false,
      sort: "relevancia",
    },
    dealFilter: { minimo: 70, verificado: false, showAll: false },
    compare: [],
  };

  /* ---------- Validación defensiva en el navegador ---------- */
  function productIsValid(product) {
    return Boolean(
      product && typeof product === "object" &&
      typeof product.id === "string" && product.id.trim() &&
      typeof product.nombre === "string" && product.nombre.trim() &&
      CATEGORIAS.has(canonicalCategory(product.categoria)) &&
      STORE_SET.has(canonicalStore(product.tienda)) &&
      Number.isFinite(Number(product.precioARS)) && Number(product.precioARS) > 0 &&
      safeUrl(product.urlProducto) !== "#" &&
      Number.isFinite(Date.parse(product.actualizadoEl))
    );
  }

  /* ---------- Reglas de negocio ---------- */
  const precioARS = (product) => Number(product.precioARS);

  /** Descuento real: 0 si no hay precio anterior VERIFICADO y mayor. */
  function descuentoDe(product) {
    const current = precioARS(product);
    const prev = Number(product.precioAnteriorARS);
    if (product.precioAnteriorVerificado !== true || !Number.isFinite(prev) || !(prev > current)) return 0;
    return Math.round(((prev - current) / prev) * 1000) / 10;
  }

  function confianzaDe(product) {
    if (!descuentoDe(product)) return null;
    const base = { historial: 88, ficha: 72, lista: 68, tachado: 32 }[product.referenciaPrecioAnterior] ?? 40;
    let score = base;
    const motivos = [];
    const age = daysSince(product.actualizadoEl);
    if (age > 10) { score -= 18; motivos.push(`dato viejo (${age} días)`); }
    else if (age > 5) { score -= 8; motivos.push(`dato con ${age} días`); }
    if (product.precioEstimado) { score -= 8; motivos.push("precio convertido"); }
    score = clamp(score, 5, 100);
    const tier = score >= 75 ? "alta" : score >= 50 ? "media" : "baja";
    return {
      score,
      tier,
      etiqueta: { alta: "Alta · verificada", media: "Media · revisar", baja: "Baja · revisar" }[tier],
      motivo: [product.referenciaPrecioAnterior || "referencia no declarada", ...motivos].join(" · "),
    };
  }

  function esEstimado(product) {
    return product.precioEstimado === true || (product.monedaOrigen && product.monedaOrigen !== "ARS");
  }

  function priceNote(product) {
    if (esEstimado(product)) {
      const origen = product.monedaOrigen || "USD";
      const fx = product.tipoCambioUsado ? ` con FX ${product.tipoCambioUsado}` : "";
      return `Convertido desde ${origen}${fx} al cargar el dato · precio estimado, sujeto a cambios en la tienda.`;
    }
    return "Precio informado en ARS · sujeto a cambios en la tienda.";
  }

  /* ---------- Render de tarjetas ---------- */
  function badgesFor(product, descuento) {
    const badges = [];
    if (descuento > 0) {
      badges.push('<span class="badge badge--deal">Oferta verificada</span>');
      if (descuento >= (state.config.descuentos.extremo || 80)) {
        badges.push('<span class="badge badge--extreme">Extrema</span>');
      }
    } else {
      badges.push('<span class="badge badge--regular">Precio regular</span>');
    }
    if (esEstimado(product)) badges.push('<span class="badge badge--estimate">Estimado</span>');
    if (daysSince(product.actualizadoEl) > 10) badges.push('<span class="badge badge--stale">Dato antiguo</span>');
    return badges.join("");
  }

  function confidenceBlock(product) {
    const descuento = descuentoDe(product);
    if (!descuento) {
      return '<div class="confidence confidence--regular">Sin descuento verificado · no se muestra precio tachado</div>';
    }
    const confianza = confianzaDe(product);
    return `
      <div class="confidence">
        <div class="confidence__head">
          <span class="confidence__label">Confiabilidad <strong class="tier--${confianza.tier}">${esc(confianza.etiqueta)}</strong></span>
          <span class="confidence__score" style="color:${confianza.tier === "alta" ? "var(--lime)" : confianza.tier === "media" ? "var(--amber)" : "var(--red)"}">${confianza.score}</span>
        </div>
        <div class="confidence__bar"><span class="confidence__fill" style="width:${confianza.score}%"></span></div>
        <p class="confidence__reason">${esc(confianza.motivo)}</p>
      </div>`;
  }

  function cardFooter(product) {
    const store = canonicalStore(product.tienda);
    const similares = product.urlBusqueda
      ? `<a class="card__search-link" href="${safeUrl(product.urlBusqueda)}" target="_blank" rel="noopener noreferrer">Buscar similares en ${esc(store)}</a>`
      : "";
    return `
      <div class="card__footer">
        <div class="card__buttons">
          <a class="btn btn--primary btn--sm" href="${safeUrl(product.urlProducto)}" target="_blank" rel="noopener noreferrer">Ver producto ↗</a>
          ${similares}
        </div>
        <label class="compare-check" title="Agregar al comparador">
          <input type="checkbox" data-compare="${esc(product.id)}" /> Comparar
        </label>
      </div>`;
  }

  function productCard(product) {
    const descuento = descuentoDe(product);
    const precio = precioARS(product);
    const anterior = Number(product.precioAnteriorARS);
    const store = canonicalStore(product.tienda);
    return `
      <article class="card" data-store="${esc(store)}" style="--card-accent:var(--store-color, var(--cyan))" data-id="${esc(product.id)}">
        <div class="card__top">
          <span class="card__category">${esc(categoryLabel(product.categoria))}</span>
          <div class="card__badges">${badgesFor(product, descuento)}</div>
        </div>
        <h3 class="card__name">${esc(product.nombre)}</h3>
        <div class="card__meta" data-store="${esc(store)}">
          <span class="store-dot" aria-hidden="true"></span>
          <strong>${esc(store)}</strong>
          ${product.marca ? `<span class="sep">•</span><span>${esc(product.marca)}</span>` : ""}
        </div>
        <p class="card__updated">Actualizado: ${esc(formatFecha(product.actualizadoEl))}</p>
        <div class="card__price-row">
          <span class="card__price ${descuento >= 50 ? "card__price--deal" : ""}">${formatARS(precio)}</span>
          ${descuento > 0 ? `<span class="card__old">${formatARS(anterior)}</span><span class="card__off">−${descuento}%</span>` : ""}
        </div>
        <p class="card__price-note ${esEstimado(product) ? "card__price-note--warning" : ""}">${esc(priceNote(product))}</p>
        ${confidenceBlock(product)}
        ${cardFooter(product)}
      </article>`;
  }

  function dealCard(product) {
    const descuento = descuentoDe(product);
    const anterior = Number(product.precioAnteriorARS);
    const store = canonicalStore(product.tienda);
    return `
      <article class="card card--deal" data-store="${esc(store)}" data-id="${esc(product.id)}">
        <span class="card__ribbon">Oferta verificada</span>
        <div class="card__top">
          <div>
            <div class="deal-percent">−${descuento}%</div>
            <span class="card__category">${esc(categoryLabel(product.categoria))}</span>
          </div>
          <div class="card__badges">${descuento >= (state.config.descuentos.extremo || 80) ? '<span class="badge badge--extreme">Extrema</span>' : ""}</div>
        </div>
        <h3 class="card__name">${esc(product.nombre)}</h3>
        <div class="card__meta" data-store="${esc(store)}"><span class="store-dot" aria-hidden="true"></span><strong>${esc(store)}</strong></div>
        <p class="card__updated">Actualizado: ${esc(formatFecha(product.actualizadoEl))}</p>
        <div class="card__price-row">
          <span class="card__price">${formatARS(precioARS(product))}</span>
          <span class="card__old">${formatARS(anterior)}</span>
        </div>
        <p class="card__price-note ${esEstimado(product) ? "card__price-note--warning" : ""}">${esc(priceNote(product))}</p>
        ${confidenceBlock(product)}
        ${cardFooter(product)}
      </article>`;
  }

  /* ---------- Búsqueda y filtros (AND) ---------- */
  function matchesQuery(product, tokens) {
    if (!tokens.length) return true;
    const haystack = normalize([
      product.nombre, product.marca, product.descripcion, product.categoria,
      categoryLabel(product.categoria), product.tienda, canonicalStore(product.tienda),
      (product.tags || []).join(" "),
    ].join(" "));
    const words = haystack.split(" ").filter(Boolean);
    return tokens.every((token) => haystack.includes(token) || words.some((word) => word.startsWith(token)));
  }

  function filteredProducts() {
    const f = state.filters;
    const tokens = normalize(f.query).split(" ").filter(Boolean);

    const result = state.catalog.filter((product) => {
      if (f.category !== "all" && canonicalCategory(product.categoria) !== canonicalCategory(f.category)) return false;
      if (f.stores.size && !f.stores.has(canonicalStore(product.tienda))) return false;
      const ars = precioARS(product);
      if (f.priceMin !== null && Number.isFinite(f.priceMin) && ars < f.priceMin) return false;
      if (f.priceMax !== null && Number.isFinite(f.priceMax) && ars > f.priceMax) return false;
      if (f.descuento > 0 && descuentoDe(product) < f.descuento) return false;
      if (f.confianza > 0 && (descuentoDe(product) === 0 || confianzaDe(product).score < f.confianza)) return false;
      if (f.soloOfertas && !state.dealsById.has(product.id)) return false;
      return matchesQuery(product, tokens);
    });

    const sorters = {
      "precio-asc": (a, b) => precioARS(a) - precioARS(b),
      "precio-desc": (a, b) => precioARS(b) - precioARS(a),
      descuento: (a, b) => descuentoDe(b) - descuentoDe(a),
      confianza: (a, b) => (confianzaDe(b)?.score ?? 0) - (confianzaDe(a)?.score ?? 0),
      actualizado: (a, b) => Date.parse(b.actualizadoEl) - Date.parse(a.actualizadoEl),
      relevancia: (a, b) => {
        const score = (product) => {
          const name = normalize(product.nombre);
          return tokens.reduce((sum, token) => sum + (name.includes(token) ? 30 : 10), 0) + descuentoDe(product) / 100;
        };
        return score(b) - score(a);
      },
    };
    return result.sort(sorters[f.sort] || sorters.relevancia);
  }

  function describeActiveFilters() {
    const f = state.filters;
    const items = [];
    if (f.query.trim()) items.push(`Texto: “${f.query.trim()}”`);
    if (f.stores.size) items.push(`Tienda: ${Array.from(f.stores).join(", ")}`);
    if (f.category !== "all") items.push(`Categoría: ${categoryLabel(f.category)}`);
    if (f.priceMin !== null && f.priceMax !== null) items.push(`Precio: ${formatARS(f.priceMin)} – ${formatARS(f.priceMax)}`);
    else if (f.priceMin !== null) items.push(`Desde ${formatARS(f.priceMin)}`);
    else if (f.priceMax !== null) items.push(`Hasta ${formatARS(f.priceMax)}`);
    if (f.descuento > 0) items.push(`Descuento: ${f.descuento}%+`);
    if (f.confianza > 0) items.push(`Confiabilidad: ${f.confianza}+`);
    if (f.soloOfertas) items.push("Solo ofertas del día");
    return items.length
      ? items.map((text) => `<span class="pill">${esc(text)}</span>`).join("")
      : '<span class="pill">Sin filtros activos</span>';
  }

  /* ---------- Render ---------- */
  function emptyCatalogMessage() {
    return `
      <div class="empty-state empty-state--catalog" style="grid-column:1/-1">
        <span aria-hidden="true">🧭</span>
        <strong>Catálogo sin productos verificados</strong>
        <p>Para mostrar precios reales, cargá en <code>data/products.json</code> fichas concretas con
        <code>nombre</code>, <code>tienda</code>, <code>categoria</code>, <code>precioARS</code>,
        <code>urlProducto</code> (enlace directo https) y <code>actualizadoEl</code>.</p>
        <p><code>examples/productos-ejemplo.json</code> muestra el formato. Sus valores son ilustrativos y no se cargan en la app.</p>
      </div>`;
  }

  function renderDeals() {
    if (!state.catalog.length) {
      $("#dealsGrid").innerHTML = emptyCatalogMessage();
      $("#dealsCount").textContent = "0 ofertas";
      $("#dealsEmpty").hidden = true;
      $("#dealsShowAll").hidden = true;
      return;
    }
    const { minimo, verificado, showAll } = state.dealFilter;
    const candidatos = state.catalog
      .filter((product) => descuentoDe(product) >= minimo)
      .filter((product) => !verificado || confianzaDe(product)?.tier === "alta")
      .sort((a, b) => descuentoDe(b) - descuentoDe(a));

    $("#dealsCount").textContent = `${candidatos.length} oferta${candidatos.length === 1 ? "" : "s"}`;
    $("#dealsGrid").innerHTML = candidatos.slice(0, showAll ? candidatos.length : 4).map(dealCard).join("");
    $("#dealsEmpty").hidden = candidatos.length > 0;
    const button = $("#dealsShowAll");
    button.hidden = candidatos.length <= 4;
    button.textContent = showAll ? "Ver menos ↑" : `Ver todas las ofertas detectadas (${candidatos.length}) ↓`;
  }

  function renderProducts() {
    if (!state.catalog.length) {
      $("#productsGrid").innerHTML = emptyCatalogMessage();
      $("#resultCount").textContent = "0 productos · catálogo sin datos verificados";
      $("#emptyState").hidden = true;
      return;
    }
    const products = filteredProducts();
    $("#resultCount").textContent = `${products.length} producto${products.length === 1 ? "" : "s"} encontrado${products.length === 1 ? "" : "s"}`;
    $("#productsGrid").innerHTML = products.map(productCard).join("");
    $("#emptyState").hidden = products.length > 0;
    $("#activeFilters").innerHTML = describeActiveFilters();
  }

  function renderStats() {
    $("#statProducts").textContent = String(state.catalog.length);
    $("#statStores").textContent = String(new Set(state.catalog.map((p) => canonicalStore(p.tienda))).size);
    $("#statDeals").textContent = String(state.catalog.filter((p) => descuentoDe(p) >= (state.config.descuentos.minimo || 70)).length);
    $("#statUpdated").textContent = state.catalog.length ? relativeDate(state.config.updatedAt) : "—";
    $("#dealsGeneratedAt").textContent = `Generado: ${relativeDate(state.dealsMeta?.generatedAt || state.config.updatedAt)}`;
    const stores = new Set(state.catalog.map((p) => canonicalStore(p.tienda))).size;
    const warning = state.invalidCount ? ` · ${state.invalidCount} entradas inválidas ignoradas` : "";
    $("#dataStatus").textContent = `${state.catalog.length} productos · ${stores} tiendas${warning}`;
  }

  function render() {
    renderStats();
    renderDeals();
    renderProducts();
    renderCompareBar();
  }

  /* ---------- Comparador ---------- */
  function renderCompareBar() {
    $("#compareBar").hidden = state.compare.length === 0;
    $("#compareCount").textContent = `${state.compare.length} producto${state.compare.length === 1 ? "" : "s"}`;
    $("#compareOpen").disabled = state.compare.length < 2;
    $("#compareList").innerHTML = state.compare
      .map((id) => {
        const product = state.catalog.find((p) => p.id === id);
        return product ? `<span class="compare-thumb">${esc(product.nombre)}</span>` : "";
      }).join("");
  }

  function toggleCompare(id) {
    const index = state.compare.indexOf(id);
    if (index >= 0) state.compare.splice(index, 1);
    else {
      if (state.compare.length >= 4) {
        showToast("Podés comparar hasta 4 productos a la vez.");
        return;
      }
      state.compare.push(id);
    }
    renderCompareBar();
    $$("[data-compare]").forEach((input) => { input.checked = state.compare.includes(input.dataset.compare); });
  }

  function openCompareModal() {
    const chosen = state.compare.map((id) => state.catalog.find((p) => p.id === id)).filter(Boolean);
    if (chosen.length < 2) return;
    const prices = chosen.map((product) => precioARS(product));
    const best = prices.indexOf(Math.min(...prices));
    const row = (label, cells) => `<tr><th>${label}</th>${cells}</tr>`;

    $("#compareBody").innerHTML = `
      <table class="compare-table">
        <thead><tr><th>Producto</th>${chosen.map((p) => `<th>${esc(p.nombre)}<br><span class="card__category">${esc(canonicalStore(p.tienda))}</span></th>`).join("")}</tr></thead>
        <tbody>
          ${row("Precio en ARS", chosen.map((p, i) => `<td class="${i === best ? "best-price" : ""}"><strong>${formatARS(precioARS(p))}</strong></td>`).join(""))}
          ${row("Precio anterior verificado", chosen.map((p) => `<td>${descuentoDe(p) ? formatARS(p.precioAnteriorARS) : "—"}</td>`).join(""))}
          ${row("Descuento", chosen.map((p) => `<td>${descuentoDe(p) ? "−" + descuentoDe(p) + "%" : "Precio regular"}</td>`).join(""))}
          ${row("Confiabilidad", chosen.map((p) => `<td>${descuentoDe(p) ? esc(confianzaDe(p).etiqueta) + " · " + confianzaDe(p).score + "/100" : "Sin descuento verificado"}</td>`).join(""))}
          ${row("Categoría", chosen.map((p) => `<td>${esc(categoryLabel(p.categoria))}</td>`).join(""))}
          ${row("Actualizado", chosen.map((p) => `<td>${esc(formatFecha(p.actualizadoEl))}</td>`).join(""))}
          ${row("Aclaración", chosen.map((p) => `<td>${esc(priceNote(p))}</td>`).join(""))}
          ${row("Ficha directa", chosen.map((p) => `<td><a class="btn btn--primary btn--sm" href="${safeUrl(p.urlProducto)}" target="_blank" rel="noopener noreferrer">Ver producto ↗</a></td>`).join(""))}
        </tbody>
      </table>
      <p class="compare-note">El mejor precio se calcula sobre <code>precioARS</code> declarado en el dato verificado. Los precios estimados no incluyen impuestos, aranceles ni envío internacional.</p>`;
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
    toastTimer = setTimeout(() => { toast.hidden = true; }, 3800);
  }

  /* ---------- FX informativo (no recalcula precios) ---------- */
  function applyFx(value, persist) {
    const rate = Number(value);
    if (!Number.isFinite(rate) || rate <= 0) {
      showToast("Ingresá un tipo de cambio válido (mayor a cero).");
      return;
    }
    state.fxRate = Math.round(rate);
    $("#fxValue").textContent = `FX ref. 1 USD ≈ ${formatARS(state.fxRate)}`;
    $("#fxInput").value = state.fxRate;
    if (persist) localStorage.setItem(STORAGE_KEY, String(state.fxRate));
    showToast("Referencia FX guardada. Los precios en ARS verificados no se recalculan.");
  }

  /* ---------- Carga y eventos ---------- */
  async function loadJSON(path) {
    const response = await fetch(new URL(path, document.baseURI), { cache: "no-store" });
    if (!response.ok) throw new Error(`${path}: HTTP ${response.status}`);
    return response.json();
  }

  function buildStoreFilters() {
    const counts = {};
    state.catalog.forEach((p) => {
      const store = canonicalStore(p.tienda);
      counts[store] = (counts[store] || 0) + 1;
    });
    const stores = [
      ...STORES.filter((store) => counts[store]),
      ...Object.keys(counts).filter((store) => !STORES.includes(store)),
    ];
    $("#storeFilters").innerHTML = stores.map((store) => `
      <label class="store-option" data-store="${esc(store)}">
        <input type="checkbox" value="${esc(store)}" />
        <span class="store-dot" aria-hidden="true"></span>
        <span>${esc(store)}</span>
        <span class="store-option__count">${counts[store]}</span>
      </label>`).join("");
  }

  function syncStoreAll() {
    const active = state.filters.stores.size === 0;
    $("#storeAll").classList.toggle("is-active", active);
    $("#storeAll").setAttribute("aria-pressed", String(active));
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
      const active = Number(button.dataset.discount) === state.filters.descuento;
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
    f.descuento = 0;
    f.confianza = 0;
    f.soloOfertas = false;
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
      state.filters.descuento = Number(button.dataset.discount);
      syncDiscountButtons();
      renderProducts();
    });
    $("#confidenceFilter").addEventListener("change", (event) => {
      state.filters.confianza = Number(event.target.value);
      renderProducts();
    });
    $("#verifiedOnly").addEventListener("change", (event) => {
      state.filters.soloOfertas = event.target.checked;
      renderProducts();
    });
    $("#sort").addEventListener("change", (event) => {
      state.filters.sort = event.target.value;
      renderProducts();
    });
    $("#clearFilters").addEventListener("click", resetFilters);
    $("#emptyReset").addEventListener("click", resetFilters);

    $("#dealsThreshold").addEventListener("click", (event) => {
      const button = event.target.closest("button[data-threshold]");
      if (!button) return;
      state.dealFilter.minimo = Number(button.dataset.threshold);
      $$("#dealsThreshold button").forEach((item) => {
        const active = item === button;
        item.classList.toggle("is-active", active);
        item.setAttribute("aria-pressed", String(active));
      });
      renderDeals();
    });
    $("#dealsVerified").addEventListener("change", (event) => {
      state.dealFilter.verificado = event.target.checked;
      renderDeals();
    });
    $("#dealsShowAll").addEventListener("click", () => {
      state.dealFilter.showAll = !state.dealFilter.showAll;
      renderDeals();
    });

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
      showToast("Referencia FX del repositorio restablecida.");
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

    $("#toggleFilters").addEventListener("click", () => {
      const panel = $("#filtersPanel");
      panel.hidden = !panel.hidden;
      $("#toggleFilters").setAttribute("aria-expanded", String(!panel.hidden));
    });
  }

  function showFatalError(error) {
    const message = `<div class="empty-state" style="grid-column:1/-1">
      <span aria-hidden="true">⚠️</span><strong>No se pudieron cargar los datos</strong>
      <p>${esc(error.message)}</p>
      <p>Si abrís el HTML con doble clic, iniciá un servidor local: <code>python -m http.server 8000</code>.</p>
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

      if (configResult.status === "fulfilled") {
        state.config = configResult.value;
        state.config.descuentos = state.config.descuentos || state.config.deals || {};
      }
      if (catalogResult.status !== "fulfilled") throw catalogResult.reason;

      const raw = catalogResult.value.productos ?? catalogResult.value.products ?? [];
      raw.forEach((product) => {
        if (productIsValid(product)) state.catalog.push(product);
        else state.invalidCount++;
      });

      if (dealsResult.status === "fulfilled") {
        state.dealsMeta = dealsResult.value;
        const ofertas = state.dealsMeta.ofertas ?? state.dealsMeta.deals ?? [];
        state.dealsById = new Set(ofertas.filter((p) => p && p.id && productIsValid(p)).map((p) => p.id));
      }

      state.fxDefault = Number(state.config.fx?.usdToArs) || 1350;
      const stored = Number(localStorage.getItem(STORAGE_KEY));
      state.fxRate = stored > 0 ? stored : state.fxDefault;
      state.dealFilter.minimo = Number(state.config.descuentos?.minimo) || 70;

      $("#fxValue").textContent = `FX ref. 1 USD ≈ ${formatARS(state.fxRate)}`;
      $("#fxInput").value = state.fxRate;
      $("#fxNote").textContent = state.config.fx?.note || "Referencia informativa: no modifica los precios verificados en ARS.";

      buildStoreFilters();
      syncStoreAll();
      syncDiscountButtons();
      $$("#dealsThreshold button").forEach((button) => {
        const active = Number(button.dataset.threshold) === state.dealFilter.minimo;
        button.classList.toggle("is-active", active);
        button.setAttribute("aria-pressed", String(active));
      });

      render();
      if (state.invalidCount) showToast(`${state.invalidCount} producto(s) inválido(s) fueron ignorados.`);
    } catch (error) {
      console.error("[RatonIA]", error);
      showFatalError(error);
    }
  }

  document.addEventListener("DOMContentLoaded", init);
})();
