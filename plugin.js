const IMG = "https://image.tmdb.org/t/p/";
const LANG = "es-MX";
const REGION = "MX";
const TTL_MS = 10 * 60 * 1000;
const PROV = {
  netflix: "8",
  prime: "119|9",
  hbo: "1899|384",
  disney: "337",
  apple: "350",
  paramount: "531",
  mgm: "34",
  todas: "8|1899|384|119|9|337",
};

const memo = new Map();

// TMDB se satura si se le piden muchas cosas a la vez (Inicio llega a pedir unas 70). Solo MAX_PARALLEL peticiones
// van juntas; las demas esperan turno. resetLimiter() se llama al empezar Inicio o una pestaña, por si una llamada
// anterior se corto a medias y dejo turnos ocupados.
const MAX_PARALLEL = 5;
let active = 0;
let waiting = [];
function resetLimiter() {
  active = 0;
  waiting = [];
}
function acquire() {
  return new Promise((resolve) => {
    if (active < MAX_PARALLEL) {
      active += 1;
      resolve();
    } else {
      waiting.push(resolve);
    }
  });
}
function release() {
  const next = waiting.shift();
  if (next) next();
  else active = Math.max(0, active - 1);
}

function en() {
  return kino.lang === "en-US";
}
function t(es, enText) {
  return en() ? enText : es;
}
function errText(e) {
  return e && (e.code || e.message) ? (e.code || "") + " " + (e.message || "") : String(e);
}

async function tmdb(path, params) {
  await null;
  if (typeof kino.tmdb !== "function") {
    throw kino.error("unavailable", "kino.tmdb no existe", {
      userMessage: "Actualiza la app para ver este contenido.",
    });
  }
  const p = Object.assign({ language: LANG }, params || {});
  const key = path + "?" + JSON.stringify(p);
  const hit = memo.get(key);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.data;
  let data;
  await acquire();
  try {
    for (let attempt = 0; ; attempt++) {
      try {
        data = await kino.tmdb(path, p);
        break;
      } catch (e) {
        // Demasiadas peticiones juntas: se espera un poco y se reintenta (hasta 2 veces).
        if (!e || e.code !== "rate_limited" || attempt >= 2) throw e;
        await kino.sleep(1200 * (attempt + 1));
      }
    }
  } finally {
    release();
  }
  memo.set(key, { at: Date.now(), data });
  return data;
}

function day(offsetDays) {
  return new Date(Date.now() + offsetDays * 86400000).toISOString().slice(0, 10);
}

function toItem(r, kind) {
  const title = r && (r.title || r.name);
  if (!title || !r.id) return null;
  const date = String(r.release_date || r.first_air_date || "");
  const item = {
    id: (kind === "movie" ? "m" : "s") + r.id,
    ref: (kind === "movie" ? "movie:" : "tv:") + r.id,
    title: String(title).slice(0, 200),
    kind,
    ids: { tmdb: r.id },
  };
  if (/^\d{4}/.test(date)) item.year = date.slice(0, 4);
  if (r.poster_path) item.poster = IMG + "w500" + r.poster_path;
  if (r.backdrop_path) item.backdrop = IMG + "w780" + r.backdrop_path;
  if (r.overview) item.overview = String(r.overview).slice(0, 2000);
  if (r.vote_average > 0) item.rating = Math.round(r.vote_average * 10) / 10;
  return item;
}

async function raw(kind, path, params) {
  const d = await tmdb(path, params);
  const results = Array.isArray(d) ? d : d && Array.isArray(d.results) ? d.results : [];
  return results.map((r) => ({ r, kind }));
}

// Varias paginas de TMDB (20 por pagina). Con n <= 20 es una sola llamada, igual que antes.
// Si una pagina falla, esa pagina queda vacia y la fila sale con menos titulos; pero si fallan TODAS se lanza el
// error real (antes se tragaba y la fila salia "vacia" sin decir por que).
async function rawPages(kind, path, params, n) {
  const count = Math.max(1, Math.ceil((n || 20) / 20));
  if (count === 1) return raw(kind, path, params);
  const results = await Promise.allSettled(
    Array.from({ length: count }, (_, i) => raw(kind, path, Object.assign({}, params, { page: i + 1 })))
  );
  const ok = results.filter((r) => r.status === "fulfilled");
  if (!ok.length) throw results[0].reason;
  return [].concat(...ok.map((r) => r.value));
}

function items(list, limit) {
  const out = [];
  const seen = new Set();
  for (const { r, kind } of list) {
    const it = toItem(r, kind);
    if (!it || seen.has(it.id)) continue;
    seen.add(it.id);
    out.push(it);
    if (out.length >= limit) break;
  }
  return out;
}

function trending(kind, n) {
  return rawPages(kind, "/trending/" + (kind === "movie" ? "movie" : "tv") + "/week", {}, n);
}

// Más vistas: tendencia general (50%) + populares de Paramount+ (25%) y MGM+ (25%)
async function vistasMix(kind, lim) {
  const [tr, pa, mg] = await Promise.all([
    trending(kind, lim),
    popular(kind, PROV.paramount, 20).catch(() => []),
    popular(kind, PROV.mgm, 20).catch(() => []),
  ]);
  const mixed = [];
  const max = Math.max(tr.length, pa.length, mg.length);
  for (let i = 0; i < max; i++) {
    if (tr[i * 2]) mixed.push(tr[i * 2]);
    if (tr[i * 2 + 1]) mixed.push(tr[i * 2 + 1]);
    if (pa[i]) mixed.push(pa[i]);
    if (mg[i]) mixed.push(mg[i]);
  }
  return items(mixed, lim);
}

function premieres(kind, providers, n) {
  const isMovie = kind === "movie";
  const f = isMovie ? "primary_release_date" : "first_air_date";
  const params = {
    watch_region: REGION,
    with_watch_providers: providers,
    with_watch_monetization_types: "flatrate",
    sort_by: "popularity.desc",
  };
  params[f + ".gte"] = day(-45);
  params[f + ".lte"] = day(0);
  return rawPages(kind, "/discover/" + (isMovie ? "movie" : "tv"), params, n);
}

function popular(kind, providers, n) {
  const isMovie = kind === "movie";
  return rawPages(
    kind,
    "/discover/" + (isMovie ? "movie" : "tv"),
    {
      watch_region: REGION,
      with_watch_providers: providers,
      with_watch_monetization_types: "flatrate",
      sort_by: "popularity.desc",
    },
    n
  );
}

// Estrenos de la plataforma; si hay menos de "limit", se rellena con lo popular.
// Si los estrenos fallan, se prueba con lo popular; si tambien falla, se lanza el error.
async function premieresFilled(kind, providers, limit) {
  const lim = limit || 20;
  let out = [];
  try {
    out = items(await premieres(kind, providers, lim), lim);
  } catch (e) {
    try { kino.log("estrenos fallaron (" + kind + " " + providers + "): " + errText(e)); } catch (_) {}
    const fill = items(await popular(kind, providers, lim), lim);
    if (!fill.length) throw e;
    return fill;
  }
  if (out.length >= lim) return out;
  const seen = new Set(out.map((x) => x.id));
  const fill = items(await popular(kind, providers, lim), lim * 2).filter((it) => !seen.has(it.id));
  for (const it of fill) {
    seen.add(it.id);
    out.push(it);
    if (out.length >= lim) break;
  }
  return out;
}

// ===== Tendencias en tus plataformas =====
// Lo que mas suena HOY en TMDB (tendencias del dia, que TMDB renueva cada dia) y que esta en Netflix, Prime Video, HBO,
// Disney o Apple TV en Mexico. Primero salen los que estan en las tendencias del dia, en ese orden; si faltan, se
// completa con lo mas popular de esas plataformas. Se vuelve a pedir cada vez que se abre Inicio (la memoria dura 10 min).
const TEND_PROVS = [PROV.netflix, PROV.prime, PROV.hbo, PROV.disney, PROV.apple].join("|");

async function tendencias(kind, limit) {
  const lim = limit || 20;
  const isMovie = kind === "movie";
  const [tr, pl] = await Promise.all([
    rawPages(kind, "/trending/" + (isMovie ? "movie" : "tv") + "/day", {}, 40).catch(() => []),
    rawPages(
      kind,
      "/discover/" + (isMovie ? "movie" : "tv"),
      { watch_region: REGION, with_watch_providers: TEND_PROVS, with_watch_monetization_types: "flatrate", sort_by: "popularity.desc" },
      40
    ).catch(() => []),
  ]);
  if (!tr.length && !pl.length) throw new Error("Tendencias " + kind + ": TMDB no respondio");
  const enPlataformas = new Set(pl.map(({ r }) => r.id));
  const primero = tr.filter(({ r }) => enPlataformas.has(r.id));
  const usados = new Set(primero.map(({ r }) => r.id));
  const resto = pl.filter(({ r }) => !usados.has(r.id));
  return items(primero.concat(resto), lim);
}

// ===== Filtros K-Dramas =====
const KD_IDS_BLOQUEADOS = []; // IDs de TMDB a ocultar, ej. [12345, 67890]
const KD_PALABRAS_BLOQUEADAS = [
  "suicidio", "suicida", "violacion", "abuso sexual", "abuso",
  "acoso sexual", "agresion sexual", "autolesion", "incesto",
  "pedofilia", "tortura", "violencia sexual", "erotic", "sexo explicito",
];

function kdHangul(s) {
  return /[\u1100-\u11FF\u3130-\u318F\uAC00-\uD7AF]/.test(String(s || ""));
}

// Sin hangul en el titulo y con sinopsis en español
function kdEnEspanol(r) {
  if (!r) return false;
  const title = r.name || r.title || "";
  if (!title || kdHangul(title)) return false;
  const ov = String(r.overview || "").trim();
  if (!ov || kdHangul(ov)) return false;
  return true;
}

function kdSensible(r) {
  if (KD_IDS_BLOQUEADOS.includes(r.id)) return true;
  const texto = norm((r.name || r.title || "") + " " + (r.overview || ""));
  return KD_PALABRAS_BLOQUEADAS.some((p) => texto.includes(norm(p)));
}

// Una serie recien estrenada (como "Gift" / "El don") a veces todavia no tiene titulo ni sinopsis en español en TMDB:
// el titulo llega en hangul y el filtro la tiraba. Para las primeras "max" con titulo en hangul se pide su titulo en
// ingles (una peticion cada una, con memoria) y se usa ese.
async function kdTitulos(list, max) {
  const out = list.slice();
  let pedidos = 0;
  await Promise.all(
    out.map(async (x, i) => {
      const r = x && x.r;
      const title = r && (r.name || r.title);
      if (!r || !title || !kdHangul(title) || pedidos >= max) return;
      pedidos += 1;
      try {
        const d = await tmdb("/tv/" + r.id, { language: "en-US" });
        const nombre = d && (d.name || d.original_name);
        if (nombre && !kdHangul(nombre)) out[i] = { r: Object.assign({}, r, { name: String(nombre) }), kind: x.kind };
      } catch (e) {
        // se queda con el titulo en hangul y el filtro lo quita
      }
    })
  );
  return out;
}

// Primero los de siempre (titulo sin hangul y sinopsis en español). Si salen menos de 8, se agregan tambien los que
// tienen titulo sin hangul y poster pero todavia no tienen sinopsis en español, para que la fila no quede vacia.
function kdFiltrar(list) {
  const strict = list.filter(({ r }) => kdEnEspanol(r) && !kdSensible(r));
  if (strict.length >= 8) return strict;
  const seen = new Set(strict.map(({ r }) => r.id));
  const loose = list.filter(({ r }) => {
    const title = r && (r.name || r.title);
    return r && r.poster_path && title && !kdHangul(title) && !seen.has(r.id) && !kdSensible(r);
  });
  return strict.concat(loose);
}

function kdramaParams(extra) {
  return Object.assign(
    { with_origin_country: "KR", with_original_language: "ko", sort_by: "popularity.desc" },
    extra || {}
  );
}

// K-Dramas en emisión de todas las plataformas (Netflix, Disney+, Prime Video, HBO Max, Apple TV y Viki),
// filtrados para México, en una sola fila. 344 = Rakuten Viki.
const KD_PLATAFORMAS = [PROV.netflix, PROV.disney, PROV.prime, PROV.hbo, PROV.apple, "344"].join("|");

// Solo los que están en emisión (con un capítulo en los últimos 30 días), sin relleno y sin animación (género 16).
async function kdEmisionFilled(limit) {
  const lim = limit || 20;
  const base = {
    watch_region: REGION,
    with_watch_providers: KD_PLATAFORMAS,
    with_watch_monetization_types: "flatrate",
  };
  const lista = await rawPages(
    "series",
    "/discover/tv",
    kdramaParams(Object.assign({}, base, { with_status: "0", "air_date.gte": day(-30), without_genres: "16" })),
    lim * (lim > 20 ? 3 : 2)
  );
  // Aqui lo que cuenta es que este en emision: no se pide sinopsis en español, solo titulo sin hangul y sin palabras bloqueadas.
  const conTitulo = await kdTitulos(lista, 8);
  const out = items(
    conTitulo.filter(({ r }) => {
      const title = r && (r.name || r.title);
      return title && !kdHangul(title) && !kdSensible(r);
    }),
    lim
  );
  if (!out.length) throw new Error("K-Dramas en emision: TMDB dio " + lista.length + ", 0 pasaron el filtro");
  return out;
}

// K-dramas por grupos: 1) ultimos 90 dias, 2) ultimo año, 3) populares de siempre.
// Dentro de cada grupo se ordena por popularidad.
async function kdramasFilled(limit) {
  const lim = limit || 20;
  const pedir = lim * (lim > 20 ? 3 : 2);
  let vistos = 0;
  const out = [];
  const seen = new Set();

  const agregar = async (lista) => {
    vistos += lista.length;
    lista = await kdTitulos(lista, 6);
    for (const it of items(kdFiltrar(lista), lim * 3)) {
      if (seen.has(it.id)) continue;
      seen.add(it.id);
      out.push(it);
      if (out.length >= lim) return;
    }
  };

  // 1) Estrenos de los ultimos 90 dias
  await agregar(
    await rawPages(
      "series",
      "/discover/tv",
      kdramaParams({ "first_air_date.gte": day(-90), "first_air_date.lte": day(0) }),
      pedir
    )
  );
  if (out.length >= lim) return out;

  // 2) Estrenos del ultimo año (antes de los 90 dias)
  await agregar(
    await rawPages(
      "series",
      "/discover/tv",
      kdramaParams({ "first_air_date.gte": day(-365), "first_air_date.lte": day(-91) }),
      pedir
    )
  );
  if (out.length >= lim) return out;

  // 3) Relleno: los mas populares de siempre
  await agregar(await rawPages("series", "/discover/tv", kdramaParams(), pedir));
  if (!out.length) throw new Error("K-Dramas: TMDB dio " + vistos + ", 0 pasaron el filtro");
  return out;
}

// ===== Viki + iQIYI (coreano, con sinopsis en español latino) =====
// 344 = Rakuten Viki y 581 = iQIYI en TMDB. Además se buscan por nombre en la lista
// de TMDB (México y EE. UU.), por si cambian; si esa consulta falla se usan solo estos dos números.
const VIKI_FALLBACK = ["344", "581"];
const VIKI_REGIONES = [REGION, "US"];
let vikiProv = null;

async function vikiProviders() {
  if (vikiProv) return vikiProv;
  const ids = new Set(VIKI_FALLBACK);
  for (const region of VIKI_REGIONES) {
    try {
      const d = await tmdb("/watch/providers/tv", { watch_region: region });
      const list = d && Array.isArray(d.results) ? d.results : [];
      for (const p of list) {
        if (p && /viki|iqiyi/i.test(String(p.provider_name || ""))) ids.add(String(p.provider_id));
      }
    } catch (e) {
      // se queda con lo que ya tiene
    }
  }
  vikiProv = Array.from(ids).join("|");
  return vikiProv;
}

// Lo más popular de siempre (sin filtro de fecha) en Viki e iQIYI, solo coreano,
// sin hangul y con sinopsis en español. Primero México; si faltan títulos, se completa con EE. UU.
async function vikiFilled(kind, limit) {
  const lim = limit || 20;
  const pedir = lim * (lim > 20 ? 3 : 2);
  const isMovie = kind === "movie";
  const prov = await vikiProviders();
  const out = [];
  const seen = new Set();
  for (const region of VIKI_REGIONES) {
    if (out.length >= lim) break;
    let lista = [];
    try {
      lista = await rawPages(
        kind,
        "/discover/" + (isMovie ? "movie" : "tv"),
        {
          watch_region: region,
          with_watch_providers: prov,
          with_original_language: "ko",
          sort_by: "popularity.desc",
        },
        pedir
      );
    } catch (e) {
      lista = [];
    }
    for (const it of items(kdFiltrar(lista), lim * 3)) {
      if (seen.has(it.id)) continue;
      seen.add(it.id);
      out.push(it);
      if (out.length >= lim) break;
    }
  }
  return out;
}

// ===== Series turcas =====
function turcaParams(extra) {
  return Object.assign(
    { with_origin_country: "TR", with_original_language: "tr", sort_by: "popularity.desc" },
    extra || {}
  );
}

// Con titulo y con sinopsis en español (si no hay traduccion, TMDB la deja vacia)
function turEnEspanol(r) {
  if (!r) return false;
  const title = r.name || r.title || "";
  if (!title) return false;
  return String(r.overview || "").trim().length > 0;
}

// Turcas: 1) 60% populares de siempre, 2) 40% estrenos 90 dias, 3) de 91 a 365 dias.
async function turcasFilled(limit) {
  const lim = limit || 20;
  const pedir = lim * 3;
  const metaPopulares = Math.round(lim * 0.6);
  const metaEstrenos = lim; // llega al total: 60% populares + 40% estrenos
  const out = [];
  const seen = new Set();

  const agregar = (lista, meta) => {
    const filtrada = lista.filter(({ r }) => turEnEspanol(r));
    for (const it of items(filtrada, lim * 3)) {
      if (out.length >= meta) return;
      if (seen.has(it.id)) continue;
      seen.add(it.id);
      out.push(it);
    }
  };

  const populares = await rawPages("series", "/discover/tv", turcaParams(), pedir);

  // 1) Las mas populares de siempre (60%)
  agregar(populares, metaPopulares);

  // 2) Estrenos de los ultimos 90 dias (40%)
  agregar(
    await rawPages(
      "series",
      "/discover/tv",
      turcaParams({ "first_air_date.gte": day(-90), "first_air_date.lte": day(0) }),
      pedir
    ),
    metaEstrenos
  );

  if (out.length >= lim) return out;

  // 3) Si faltan estrenos: de 91 dias hasta 1 año
  agregar(
    await rawPages(
      "series",
      "/discover/tv",
      turcaParams({ "first_air_date.gte": day(-365), "first_air_date.lte": day(-91) }),
      pedir
    ),
    lim
  );

  // Si aun falta, se completa con mas populares
  agregar(populares, lim);
  return out;
}

// Para Ti a partir de lo que la persona ya vio. Si no hay historial
// (o kino.library no existe) devuelve una lista vacia.
async function fromHistory(limit) {
  await null;
  if (typeof kino.library !== "object") return [];
  let seen = [];
  try {
    seen = (await kino.library.watched({ limit: 30 })) || [];
  } catch (e) {
    return [];
  }
  const valid = seen.filter((e) => e && e.ids && e.ids.tmdb);
  if (!valid.length) return [];
  const watchedKeys = new Set(valid.map((e) => e.kind + ":" + e.ids.tmdb));
  const base = valid.slice(0, 6);
  const lists = await Promise.all(
    base.map(async (e) => {
      const kind = e.kind === "movie" ? "movie" : "series";
      try {
        return await raw(kind, "/" + (kind === "movie" ? "movie" : "tv") + "/" + e.ids.tmdb + "/recommendations", {});
      } catch (err) {
        return [];
      }
    })
  );
  const mixed = [];
  const max = Math.max(0, ...lists.map((l) => l.length));
  for (let i = 0; i < max; i++) {
    for (const l of lists) {
      if (l[i] && !watchedKeys.has(l[i].kind + ":" + l[i].r.id)) mixed.push(l[i]);
    }
  }
  return items(mixed, limit || 20);
}

// Respaldo de Para Ti: lo mas popular de la semana y lo mejor calificado,
// mezclando peliculas y series.
async function fallbackParaTi(limit) {
  const lists = await Promise.all([
    raw("movie", "/trending/movie/week", {}).catch(() => []),
    raw("series", "/trending/tv/week", {}).catch(() => []),
    raw("movie", "/movie/top_rated", {}).catch(() => []),
    raw("series", "/tv/top_rated", {}).catch(() => []),
  ]);
  const mixed = [];
  const max = Math.max(0, ...lists.map((l) => l.length));
  for (let i = 0; i < max; i++) {
    for (const l of lists) {
      if (l[i]) mixed.push(l[i]);
    }
  }
  return items(mixed, limit || 20);
}

async function paraTi(limit) {
  await null;
  const lim = limit || 20;
  let hist = [];
  try {
    hist = await fromHistory(lim);
  } catch (e) {
    hist = [];
  }
  // Con buen historial, solo recomendaciones personales.
  if (hist.length >= 10) return hist;
  // Sin historial (o poco): se completa con el respaldo, sin repetir.
  const fb = await fallbackParaTi(lim);
  const seen = new Set(hist.map((x) => x.id));
  const out = hist.slice();
  for (const it of fb) {
    if (seen.has(it.id)) continue;
    seen.add(it.id);
    out.push(it);
    if (out.length >= lim) break;
  }
  return out;
}

// limit = cuantos titulos por fila: 20 en Inicio (por defecto), 50 en el catalogo
// (la fila de K-Dramas en emision se queda en 35 en el catalogo).
function rowDefs(limit) {
  const lim = limit || 20;
  const platform = (key, name) => [
    {
      id: key + "-pelis",
      title: t(name + ": Películas", name + ": Movies"),
      genre: "peliculas",
      load: async () => premieresFilled("movie", PROV[key], lim),
    },
    {
      id: key + "-series",
      title: t(name + ": Series", name + ": Series"),
      genre: "series",
      load: async () => premieresFilled("series", PROV[key], lim),
    },
  ];
  return {
    tendencias: [
      {
        id: "tendencias-pelis",
        title: t("Tendencias: Películas", "Trending: Movies"),
        genre: "peliculas",
        load: async () => tendencias("movie", lim),
      },
      {
        id: "tendencias-series",
        title: t("Tendencias: Series", "Trending: Series"),
        genre: "series",
        load: async () => tendencias("series", lim),
      },
    ],
    parati: [
      {
        id: "para-ti",
        title: t("Para Ti", "For You"),
        load: async () => paraTi(lim),
      },
    ],
    vistas: [
      {
        id: "vistas-pelis",
        title: t("Más vistas: Películas", "Most watched: Movies"),
        genre: "peliculas",
        load: async () => vistasMix("movie", lim),
      },
      {
        id: "vistas-series",
        title: t("Más vistas: Series", "Most watched: Series"),
        genre: "series",
        load: async () => vistasMix("series", lim),
      },
    ],
    netflix: platform("netflix", "Netflix"),
    prime: platform("prime", "Prime Video"),
    hbo: platform("hbo", "HBO"),
    disney: platform("disney", "Disney"),
    apple: platform("apple", "Apple TV"),
    kdramas: [
      {
        id: "kdramas-emision",
        title: t("K-Dramas en emisión", "K-Dramas on air"),
        genre: "doramas",
        load: async () => kdEmisionFilled(lim > 20 ? 35 : lim),
      },
      {
        id: "top-kdramas",
        title: t("K-Dramas", "K-Dramas"),
        genre: "doramas",
        load: async () => kdramasFilled(lim),
      },
    ],
    viki: [
      {
        id: "viki-pelis",
        title: t("Viki: Películas", "Viki: Movies"),
        genre: "peliculas",
        load: async () => vikiFilled("movie", lim),
      },
      {
        id: "viki-series",
        title: t("Viki: Series", "Viki: Series"),
        genre: "doramas",
        load: async () => vikiFilled("series", lim),
      },
    ],
    turcas: [
      {
        id: "top-turcas",
        title: t("Series Turcas", "Turkish Series"),
        genre: "series",
        load: async () => turcasFilled(lim),
      },
    ],
  };
}

function norm(s) {
  let x = String(s || "").toLowerCase();
  if (typeof x.normalize === "function") x = x.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  return x.replace(/[^a-z0-9]+/g, " ").trim();
}

async function loadWatched() {
  await null;
  if (typeof kino.library !== "object") return null;
  const map = new Map();
  try {
    for (const k of ["movie", "series"]) {
      const list = await kino.library.watched({ limit: 100, kind: k });
      for (const e of list || []) {
        if (!e) continue;
        if (e.ids && e.ids.tmdb) map.set(e.kind + ":" + e.ids.tmdb, e);
        if (e.title) map.set(e.kind + ":t:" + norm(e.title), e);
      }
    }
  } catch (e) {
    return null;
  }
  return map;
}

async function statusOf(it, e) {
  const p = Number(e.progress) || 0;
  if (it.kind === "movie") {
    if (p >= 0.95) return { done: true };
    if (p > 0) return { text: t("Seguir viendo", "Keep watching") };
    return null;
  }
  const s = e.season;
  const n = e.episode;
  if (!s || !n) return p >= 0.95 ? null : { text: t("Seguir viendo", "Keep watching") };
  let last = null;
  try {
    const d = await tmdb("/tv/" + it.ids.tmdb, {});
    last = d && d.last_episode_to_air;
  } catch (err) {
    last = null;
  }
  if (last && last.season_number === s && n >= last.episode_number && p >= 0.95) {
    return { done: true };
  }
  const where = "T" + s + " · Cap. " + n;
  if (p >= 0.95) {
    return { text: t("Seguir viendo · terminaste " + where, "Keep watching · finished S" + s + " · Ep. " + n) };
  }
  return { text: t("Seguir viendo · " + where, "Keep watching · S" + s + " · Ep. " + n) };
}

async function mark(list, watched) {
  if (!watched) return list;
  return Promise.all(
    list.map(async (it) => {
      const e =
        watched.get(it.kind + ":" + it.ids.tmdb) ||
        watched.get(it.kind + ":t:" + norm(it.title));
      if (!e) return it;
      const st = await statusOf(it, e);
      if (!st) return it;
      const label = st.done ? t("Visto", "Watched") : st.text;
      it.title = (st.done ? t("Visto", "Watched") + " · " : "▶ ") + it.title;
      it.overview = (label + (it.overview ? "\n\n" + it.overview : "")).slice(0, 2000);
      return it;
    })
  );
}

async function buildRows(defs) {
  const errs = [];
  const watched = await loadWatched();
  const rows = await Promise.all(
    defs.map(async (d) => {
      try {
        let list = await d.load();
        list = await mark(list, watched);
        if (!list.length) {
          errs.push(d.id + ": vacia");
          return null;
        }
        const row = { id: d.id, title: d.title, items: list };
        if (d.genre) row.genre = d.genre;
        return row;
      } catch (e) {
        errs.push(d.id + ": " + errText(e));
        return null;
      }
    })
  );
  const ok = rows.filter(Boolean);
  if (ok.length) return ok;
  return [
    {
      id: "diagnostico",
      title: ("Sin datos. " + (errs[0] || "")).slice(0, 190),
      items: [{ id: "d1", ref: "movie:0", title: "Reintenta en unos minutos", kind: "movie" }],
    },
  ];
}

export async function home() {
  resetLimiter();
  const all = rowDefs();
  // Los K-Dramas van antes de las plataformas: asi no se quedan sin turno cuando TMDB se satura.
  const order = ["parati", "tendencias", "kdramas", "vistas", "netflix", "prime", "hbo", "disney", "apple", "viki"];
  const defs = [];
  for (const k of order) defs.push(...all[k]);
  const rows = await buildRows(defs);
  // En el home se quita "genre" para que las filas de películas no se
  // redirijan solo a la biblioteca, y se prefija el id para evitar choques.
  return rows.map(({ genre, ...row }) => ({ ...row, id: "home-" + row.id }));
}

export async function section({ tab }) {
  resetLimiter();
  // En el catalogo: 50 titulos por fila (35 en K-Dramas en emision). Series Turcas solo sale aqui, no en el Inicio.
  const tabs = [
    { id: "netflix", label: "Netflix" },
    { id: "prime", label: "Prime Video" },
    { id: "hbo", label: "HBO" },
    { id: "disney", label: "Disney" },
    { id: "apple", label: "Apple TV" },
    { id: "viki", label: "Viki" },
    { id: "kdramas", label: "K-Dramas" },
    { id: "turcas", label: "Series Turcas" },
  ];
  const chosen = tabs.some((x) => x.id === tab) ? tab : "netflix";
  const all = rowDefs(50);
  return { tabs, tab: chosen, rows: await buildRows(all[chosen]) };
}

// ===== Capítulos y temporadas =====
// ref de una serie: "tv:ID" (la temporada 1 o la primera que tenga TMDB) o "tv:ID:T" (la temporada T).
// Devuelve los capítulos de esa temporada y, si la serie tiene más de una, la lista para cambiar de temporada.
export async function episodes(ref) {
  await null;
  const parts = String(ref || "").split(":");
  const tmdbId = /^\d+$/.test(parts[1] || "") ? parts[1] : null;
  if (parts[0] !== "tv" || !tmdbId) return { episodes: [] };
  const wantSeason = /^\d+$/.test(parts[2] || "") ? Number(parts[2]) : null;

  let show = null;
  try {
    show = await tmdb("/tv/" + tmdbId, {});
  } catch (e) {
    try { kino.log("episodes: no se pudo leer la serie " + tmdbId + ": " + errText(e)); } catch (_) {}
    return { episodes: [] };
  }
  if (!show || typeof show !== "object") return { episodes: [] };

  // Sin temporada 0 (los especiales); si la serie solo tiene especiales, se usa la temporada 1.
  const allSeasons = (Array.isArray(show.seasons) ? show.seasons : []).filter((s) => s && s.season_number > 0);
  const target = wantSeason != null ? wantSeason : allSeasons.length ? allSeasons[0].season_number : 1;

  let eps = [];
  try {
    const sd = await tmdb("/tv/" + tmdbId + "/season/" + target, {});
    eps = (sd && Array.isArray(sd.episodes) ? sd.episodes : []).map((ep) => {
      const out = {
        season: ep.season_number,
        number: ep.episode_number,
        ref: "ep:" + tmdbId + ":" + ep.season_number + ":" + ep.episode_number,
        title: ep.name || t("Capítulo ", "Episode ") + ep.episode_number,
      };
      if (ep.overview) out.overview = String(ep.overview).slice(0, 2000);
      if (ep.still_path) out.still = IMG + "w300" + ep.still_path;
      if (ep.air_date) out.airDate = ep.air_date;
      if (ep.runtime) out.runtimeMinutes = ep.runtime;
      return out;
    });
  } catch (e) {
    try { kino.log("episodes: no se pudo leer la temporada " + target + " de " + tmdbId + ": " + errText(e)); } catch (_) {}
  }

  const answer = { episodes: eps };

  // Datos de la serie (los mismos que ya muestra el catálogo)
  const series = {};
  const title = show.name || show.original_name;
  if (title) series.title = String(title).slice(0, 200);
  if (show.poster_path) series.poster = IMG + "w500" + show.poster_path;
  if (show.backdrop_path) series.backdrop = IMG + "w780" + show.backdrop_path;
  if (show.overview) series.overview = String(show.overview).slice(0, 2000);
  if (/^\d{4}/.test(String(show.first_air_date || ""))) series.year = String(show.first_air_date).slice(0, 4);
  if (show.vote_average > 0) series.rating = Math.round(show.vote_average * 10) / 10;
  const genres = (Array.isArray(show.genres) ? show.genres : []).map((g) => g && g.name).filter(Boolean);
  if (genres.length) series.genres = genres.slice(0, 6);
  if (Object.keys(series).length) answer.series = series;

  if (allSeasons.length > 1) {
    answer.seasons = allSeasons.map((s) => ({
      id: "s:" + tmdbId + ":" + s.season_number,
      ref: "tv:" + tmdbId + ":" + s.season_number,
      title: s.name || t("Temporada ", "Season ") + s.season_number,
      number: s.season_number,
      current: s.season_number === target,
    }));
  }
  return answer;
}

export async function resolve(ref) {
  await null;
  throw kino.error("not_found", "solo catalogo", {
    userMessage: "Este catálogo no reproduce: busca el título en tus otras fuentes.",
  });
}
