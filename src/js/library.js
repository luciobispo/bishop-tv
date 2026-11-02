/* ==================================================================
   library.js — catálogo em memória: índice, categorias, busca, fileiras
   ================================================================== */
'use strict';

const Lib = {
  source: null,
  all: [],          // itens brutos
  live: [],
  movies: [],
  series: [],       // agregados (1 objeto por série)
  cats: { live: [], movie: [], series: [] },
  byKey: new Map(),
  seriesByKey: new Map(),
  loadedAt: 0,
  xtreamDeferred: false,
  xtreamLoaded: { live: false, movie: false, series: false },
  xtreamCategories: { movie: [], series: [] },
  xtreamCategoriesLoaded: { movie: false, series: false },
  xtreamCurrentCategory: { movie: null, series: null },

  get isEmpty() { return this.all.length === 0; },

  /* ------------------------------------------------------------------
   * Carregamento de uma fonte (com cache em disco)
   * ------------------------------------------------------------------ */
  cacheKey(src) {
    return 'src-' + src.id;
  },

  xtreamCacheKey(src, suffix) {
    return `${this.cacheKey(src)}-xt-${src.xtreamCacheVersion || 1}-${suffix}`;
  },

  // Android (Firestick): não cabem dois catálogos na memória ao mesmo tempo.
  get lowMemory() { return window.bishop.platform === 'android'; },

  async load(src, { force = false, onProgress } = {}) {
    const report = (m) => { if (onProgress) onProgress(m); };
    if (this.lowMemory && src.type === 'xtream') {
      return this._loadAndroidXtream(src, { force, report, onProgress });
    }
    const prev = this.source;
    this.source = src;
    const STALE_MS = this.staleMs();
    let hasCache = false;

    if (!force) {
      let cached = await window.bishop.cache.read(this.cacheKey(src));
      if (cached && cached.ok && cached.data && Array.isArray(cached.data.items) && cached.data.items.length) {
        hasCache = true;
        const stale = Date.now() - (cached.data.at || 0) > STALE_MS;
        // Com pouca memória, cache velho é baixado de novo agora, em vez de em
        // segundo plano com o catálogo antigo carregado (ver _refreshLater).
        if (!stale || !this.lowMemory) {
          report('Lendo cache…');
          await this.index(cached.data.items, onProgress);
          this.loadedAt = cached.data.at || Date.now();
          if (stale) this._refreshLater(src);
          return { fromCache: true };
        }
      }
      cached = null;
    }

    // Solta o catálogo atual antes de baixar outro (troca ou atualização de lista).
    this.reset();
    let items;
    try {
      items = await this.fetchSource(src, report);
      if (!items.length) throw new Error('A lista foi carregada, mas não contém nenhum canal válido.');
    } catch (err) {
      // Volta ao que havia antes: a cópia salva desta lista ou a lista anterior.
      if (await this._loadCache(src, onProgress)) {
        // Cache vencido sem rede: segue com a cópia salva, como no desktop.
        if (hasCache) {
          U.toast('Não foi possível atualizar a lista; usando a cópia salva.', 'warn');
          return { fromCache: true };
        }
      } else if (prev && prev !== src && await this._loadCache(prev)) {
        this.source = prev;
      }
      throw err;
    }

    // Grava antes de indexar: o index() acrescenta campos derivados (_n) que
    // só inchariam o cache — e a cópia que o IndexedDB faz dele.
    this.loadedAt = Date.now();
    await window.bishop.cache.write(this.cacheKey(src), { at: this.loadedAt, items });
    await this.index(items, onProgress);

    src.lastSync = this.loadedAt;
    src.count = items.length;
    Store.save();
    return { fromCache: false };
  },

  /** Idade a partir da qual a lista em cache é baixada de novo (Configurações). */
  staleMs() {
    const h = Number(Store.get('refreshHours'));
    if (h === 0) return Infinity;           // só quando o usuário pedir
    return (Number.isFinite(h) && h > 0 ? h : 12) * 3600 * 1000;
  },

  async _loadCache(src, onProgress) {
    const cached = await window.bishop.cache.read(this.cacheKey(src));
    if (!(cached && cached.ok && cached.data && Array.isArray(cached.data.items) && cached.data.items.length)) {
      return false;
    }
    await this.index(cached.data.items, onProgress);
    this.loadedAt = cached.data.at || Date.now();
    return true;
  },

  /** Esvazia o catálogo em memória. */
  reset() {
    this.all = [];
    this.live = [];
    this.movies = [];
    this.series = [];
    this.cats = { live: [], movie: [], series: [] };
    this._full = null;
    this.byKey = new Map();
    this.seriesByKey = new Map();
    this.xtreamDeferred = false;
    this.xtreamLoaded = { live: false, movie: false, series: false };
    this.xtreamCategories = { movie: [], series: [] };
    this.xtreamCategoriesLoaded = { movie: false, series: false };
    this.xtreamCurrentCategory = { movie: null, series: null };
  },

  async _loadAndroidXtream(src, { force, report, onProgress }) {
    this.reset();
    this.source = src;
    this.xtreamDeferred = true;
    if (force) src.xtreamCacheVersion = Date.now();
    const key = this.xtreamCacheKey(src, 'live');
    const cached = force ? null : await window.bishop.cache.read(key);
    const validCache = cached && cached.ok && cached.data &&
      Array.isArray(cached.data.items) && cached.data.items.length;
    const stale = validCache && Date.now() - (cached.data.at || 0) > this.staleMs();
    let items;
    let at;

    if (validCache && !stale) {
      report('Lendo canais salvos…');
      items = cached.data.items;
      at = cached.data.at || Date.now();
    } else {
      try {
        const categories = await Xtream.loadCategories(src, 'live');
        items = await Xtream.loadSection(src, 'live', null, null, categories, report);
        if (!items.length) throw new Error('O servidor não retornou canais ao vivo.');
        at = Date.now();
        const saved = await window.bishop.cache.write(key, { at, items });
        if (!saved.ok) console.warn('[lib] cache live Xtream', saved.error);
      } catch (err) {
        if (!validCache) throw err;
        U.toast('Não foi possível atualizar os canais; usando a cópia salva.', 'warn');
        items = cached.data.items;
        at = cached.data.at || Date.now();
      }
    }

    if (this.source !== src) throw new Error('A fonte ativa mudou durante o carregamento.');
    await this._indexXtreamItems('live', items, onProgress);
    this.xtreamLoaded.live = true;
    this.loadedAt = at;
    src.lastSync = at;
    Store.save();
    report(`${this.live.length.toLocaleString('pt-BR')} canais carregados`);
    return { fromCache: !!validCache && (!stale || items === cached.data.items), deferred: true };
  },

  async _indexXtreamItems(type, items, onProgress) {
    const target = type === 'live' ? this.live : type === 'movie' ? this.movies : this.series;
    target.length = 0;
    if (type !== 'live') this.releaseXtreamType(type === 'movie' ? 'series' : 'movie');
    this.byKey = new Map();
    this.seriesByKey = new Map();
    if (onProgress) onProgress('Organizando o catálogo…');
    await U.chunked(items, 2500, (item) => {
      item._n = U.norm(item.title || item.name);
      target.push(item);
      this.byKey.set(item.key, item);
      if (type === 'series') {
        item.episodes = null;
        this.seriesByKey.set(item.seriesKey, item);
      }
    });
    this.all = this.live.concat(this.movies, this.series);
    this.byKey = new Map(this.all.map((item) => [item.key, item]));
    this.seriesByKey = new Map(this.series.map((item) => [item.seriesKey, item]));
    this._full = { live: this.live, movie: this.movies, series: this.series };
    this.applyHidden();
  },

  releaseXtreamType(type) {
    if (!this.xtreamDeferred || type === 'live') return;
    if (type === 'movie') {
      this.movies = [];
      this.xtreamLoaded.movie = false;
      this.xtreamCurrentCategory.movie = null;
    } else {
      this.series = [];
      this.xtreamLoaded.series = false;
      this.xtreamCurrentCategory.series = null;
    }
    this.all = this.live.concat(this.movies, this.series);
    this.byKey = new Map(this.all.map((item) => [item.key, item]));
    this.seriesByKey = new Map(this.series.map((item) => [item.seriesKey, item]));
    this._full = { live: this.live, movie: this.movies, series: this.series };
    this.applyHidden();
  },

  async loadXtreamCategories(type, onProgress) {
    if (!this.xtreamDeferred || !['movie', 'series'].includes(type)) return [];
    const src = this.source;
    if (src !== Store.activeSourceObj()) throw new Error('A fonte ativa mudou durante o carregamento.');
    if (this.xtreamCategoriesLoaded[type]) return this.cats[type];
    if (onProgress) onProgress('Carregando categorias…');
    const key = this.xtreamCacheKey(src, `categories-${type}`);
    const cached = await window.bishop.cache.read(key);
    const validCache = cached && cached.ok && cached.data && Array.isArray(cached.data.categories);
    const stale = validCache && Date.now() - (cached.data.at || 0) > this.staleMs();
    let categories;
    if (validCache && !stale) {
      categories = cached.data.categories;
    } else {
      try {
        categories = await Xtream.loadCategories(src, type);
        const saved = await window.bishop.cache.write(key, { at: Date.now(), categories });
        if (!saved.ok) console.warn(`[lib] cache categories Xtream (${type})`, saved.error);
      } catch (err) {
        if (!validCache) throw err;
        U.toast('Não foi possível atualizar as categorias; usando a cópia salva.', 'warn');
        categories = cached.data.categories;
      }
    }
    if (this.source !== src) throw new Error('A fonte ativa mudou durante o carregamento.');
    this.xtreamCategories[type] = categories;
    this.xtreamCategoriesLoaded[type] = true;
    this.cats[type] = categories
      .filter((category) => !Store.data.hidden.groups[`${type}|${category.name}`])
      .map((category) => ({ name: category.name, id: category.id, count: 0 }));
    return this.cats[type];
  },

  async loadXtreamCategory(type, categoryName, onProgress) {
    if (!this.xtreamDeferred || !['movie', 'series'].includes(type)) return;
    const src = this.source;
    await this.loadXtreamCategories(type, onProgress);
    if (this.source !== src) throw new Error('A fonte ativa mudou durante o carregamento.');
    const category = this.xtreamCategories[type].find((item) => item.name === categoryName);
    if (!category) throw new Error('A categoria selecionada não está disponível.');
    const categoryIds = category.ids || [category.id];
    const categoryKey = categoryIds.join(',');
    if (this.xtreamCurrentCategory[type] === categoryKey) return;
    this.releaseXtreamType(type === 'movie' ? 'series' : 'movie');
    this.releaseXtreamType(type);

    const key = this.xtreamCacheKey(src, `${type}-${U.hash(categoryKey)}`);
    const cached = await window.bishop.cache.read(key);
    const validCache = cached && cached.ok && cached.data &&
      cached.data.categoryId === categoryKey && Array.isArray(cached.data.items);
    const stale = validCache && Date.now() - (cached.data.at || 0) > this.staleMs();
    let items;

    if (validCache && !stale) {
      if (onProgress) onProgress('Lendo categoria salva…');
      items = cached.data.items;
    } else {
      try {
        items = [];
        for (const categoryId of categoryIds) {
          items.push(...await Xtream.loadSection(src, type, categoryId, category.name, null, onProgress));
        }
        const saved = await window.bishop.cache.write(key, { at: Date.now(), categoryId: categoryKey, items });
        if (!saved.ok) console.warn(`[lib] cache category Xtream (${type})`, saved.error);
      } catch (err) {
        if (!validCache) throw err;
        U.toast('Não foi possível atualizar esta categoria; usando a cópia salva.', 'warn');
        items = cached.data.items;
      }
    }

    if (this.source !== src) throw new Error('A fonte ativa mudou durante o carregamento.');
    await this._indexXtreamItems(type, items, onProgress);
    this.xtreamCurrentCategory[type] = categoryKey;
    this.xtreamLoaded[type] = true;
    const loadedCount = type === 'movie' ? this.movies.length : this.series.length;
    const entry = this.cats[type].find((item) => item.name === category.name);
    if (entry) entry.count = loadedCount;
  },

  /** Só no desktop: baixa a lista nova enquanto a antiga continua em uso. */
  _refreshLater(src) {
    setTimeout(async () => {
      try {
        const items = await this.fetchSource(src, () => {});
        if (items.length) {
          await window.bishop.cache.write(this.cacheKey(src), { at: Date.now(), items });
        }
      } catch (e) { console.warn('[lib] refresh', e); }
    }, 8000);
  },

  /** Busca os itens de uma fonte, seja qual for o tipo. */
  async fetchSource(src, report) {
    if (src.type === 'xtream') {
      report('Conectando ao servidor…');
      const info = await Xtream.login(src);
      // Fuso do painel: as URLs de replay usam a hora local do servidor.
      if (info.server_info && info.server_info.timezone) src.tz = info.server_info.timezone;
      return Xtream.loadAll(src, report);
    }

    let text = '';
    if (src.type === 'url') {
      report('Baixando lista…');
      if (window.bishop.stream) return this._streamM3U(src, report);
      const res = await window.bishop.get(src.url, { timeout: 120000 });
      if (!res.ok) throw new Error(res.error || 'Não foi possível baixar a lista');
      text = res.data;
    } else if (src.type === 'file') {
      if (src.content) {
        text = src.content;
      } else {
        report('Lendo arquivo…');
        const res = await window.bishop.readFile(src.path);
        if (!res.ok) throw new Error(res.error || 'Não foi possível ler o arquivo');
        text = res.data;
      }
    }

    if (!this.looksLikeM3U(text)) {
      throw new Error('O conteúdo não parece ser uma lista M3U válida.');
    }

    report('Interpretando a lista…');
    const { items, playlistAttrs } = M3U.parse(text);
    this._keepTvgUrl(src, playlistAttrs);
    return items;
  },

  /** Endereço do guia (EPG) que a própria lista anuncia no cabeçalho #EXTM3U. */
  _keepTvgUrl(src, attrs) {
    const url = attrs && (attrs['url-tvg'] || attrs['x-tvg-url'] || '');
    // Algumas listas trazem vários endereços separados por vírgula: fica o primeiro.
    src.tvgUrl = String(url).split(',')[0].trim();
  },

  looksLikeM3U(text) {
    return /#EXTM3U|#EXTINF|^https?:/im.test(text || '');
  },

  /** Android: interpreta a lista enquanto ela é lida, sem montar o texto inteiro. */
  async _streamM3U(src, report) {
    const parser = M3U.parser();
    let head = '';
    let reading = false;
    const res = await window.bishop.stream(src.url, {
      timeout: 120000,
      onChunk: (chunk) => {
        if (!reading) { reading = true; report('Interpretando a lista…'); }
        if (head.length < 4096) head += chunk.slice(0, 4096);
        parser.push(chunk);
      }
    });
    if (!res.ok) throw new Error(res.error || 'Não foi possível baixar a lista');
    if (!this.looksLikeM3U(head)) {
      throw new Error('O conteúdo não parece ser uma lista M3U válida.');
    }
    const { items, playlistAttrs } = parser.end();
    this._keepTvgUrl(src, playlistAttrs);
    return items;
  },

  /* ------------------------------------------------------------------
   * Indexação
   * ------------------------------------------------------------------ */
  async index(items, onProgress) {
    this.xtreamDeferred = false;
    this.xtreamLoaded = { live: false, movie: false, series: false };
    this.xtreamCategories = { movie: [], series: [] };
    this.xtreamCategoriesLoaded = { movie: false, series: false };
    this.xtreamCurrentCategory = { movie: null, series: null };
    if (onProgress) onProgress('Organizando o catálogo…');

    this.all = items;
    this.live = [];
    this.movies = [];
    this.byKey = new Map();
    this.seriesByKey = new Map();

    const seriesAgg = new Map();

    await U.chunked(items, 4000, (it) => {
      it._n = U.norm(it.title || it.name);
      this.byKey.set(it.key, it);

      if (it.type === 'live') {
        this.live.push(it);
      } else if (it.type === 'movie') {
        this.movies.push(it);
      } else if (it.type === 'series') {
        if (it.seriesId != null) {
          // Xtream: cada item já é a série inteira.
          it.episodes = null;
          seriesAgg.set(it.seriesKey, it);
        } else {
          // M3U: agregamos os episódios soltos.
          let agg = seriesAgg.get(it.seriesKey);
          if (!agg) {
            agg = {
              key: it.seriesKey,
              seriesKey: it.seriesKey,
              type: 'series',
              name: it.seriesName,
              title: it.seriesName,
              seriesName: it.seriesName,
              logo: '',
              group: it.group,
              year: it.year || '',
              _n: U.norm(it.seriesName),
              episodes: []
            };
            seriesAgg.set(it.seriesKey, agg);
          }
          agg.episodes.push(it);
        }
      }
    });

    // Painéis costumam gravar num bloco de episódios recém-adicionados a
    // imagem de uma única série; como a lista vem com os mais novos primeiro,
    // essa imagem virava a capa de dezenas de séries. Conta em quantas séries
    // cada imagem aparece para descartar as que não pertencem a nenhuma.
    const SHARED_MAX = 3; // versões dublada/legendada/remasterizada da mesma série
    const logoUse = new Map();
    for (const s of seriesAgg.values()) {
      if (!s.episodes) continue;
      for (const logo of new Set(s.episodes.map((ep) => ep.logo))) {
        if (logo) logoUse.set(logo, (logoUse.get(logo) || 0) + 1);
      }
    }
    const usable = (logo) => !!logo && logoUse.get(logo) <= SHARED_MAX;
    this._usableLogo = usable;

    // Ordena episódios; as temporadas só são montadas ao abrir a série (seasonsOf).
    this.series = Array.from(seriesAgg.values());
    for (const s of this.series) {
      this.seriesByKey.set(s.seriesKey, s);
      if (!s.episodes) continue;
      s.episodes.sort((a, b) => (a.season - b.season) || (a.episode - b.episode));
      // Capa: a primeira imagem exclusiva da série, a partir do T1E1 (os
      // episódios mais antigos são os que costumam ter a imagem certa).
      const cover = s.episodes.find((ep) => ep.logo && logoUse.get(ep.logo) === 1)
        || s.episodes.find((ep) => usable(ep.logo));
      s.logo = cover ? cover.logo : '';
      s.epCount = s.episodes.length;
    }

    this._full = { live: this.live, movie: this.movies, series: this.series };
    this.applyHidden();

    if (onProgress) {
      onProgress(`${this.live.length} canais · ${this.movies.length} filmes · ${this.series.length} séries`);
    }
  },

  /**
   * Temporadas de uma série vinda de .m3u. Montadas sob demanda: feitas para
   * todas no carregamento, cada episódio da lista existiria em dobro na memória.
   */
  seasonsOf(s) {
    if (s.seasons || !s.episodes) return s.seasons || null;
    const usable = this._usableLogo || (() => false);
    const seasons = {};
    for (const ep of s.episodes) {
      const sn = String(ep.season || 1);
      (seasons[sn] = seasons[sn] || []).push({
        key: ep.key,
        id: ep.key,
        season: ep.season || 1,
        episode: ep.episode || 0,
        name: ep.epTitle || `Episódio ${ep.episode || ''}`.trim(),
        title: ep.epTitle || `Episódio ${ep.episode || ''}`.trim(),
        url: ep.url,
        thumb: usable(ep.logo) ? ep.logo : '',
        plot: '',
        duration: '',
        type: 'episode'
      });
    }
    return seasons;
  },

  _cats(list) {
    const m = new Map();
    for (const it of list) {
      const g = it.group || 'Diversos';
      m.set(g, (m.get(g) || 0) + 1);
    }
    return Array.from(m.entries())
      .map(([name, count]) => ({ name, count, id: U.hash(name) }))
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, 'pt-BR'));
  },

  /* ------------------------------------------------------------------
   * Conteúdo oculto
   * ------------------------------------------------------------------ */
  isHidden(it) {
    const h = Store.data.hidden;
    return !!(h.items[it.seriesKey || it.key] || h.groups[`${it.type}|${it.group || 'Diversos'}`]);
  },

  /**
   * live/movies/series passam a ser só o que está visível: catálogos, busca,
   * fileiras da home e a troca de canal no player já leem daqui. As listas
   * completas ficam em _full. Sem nada oculto, são os mesmos arrays — nenhuma
   * cópia a mais na memória.
   */
  applyHidden() {
    const full = this._full || (this._full = { live: this.live, movie: this.movies, series: this.series });
    const h = Store.data.hidden;
    const any = Object.keys(h.items).length > 0 || Object.keys(h.groups).length > 0;
    const visible = (list) => (any ? list.filter((i) => !this.isHidden(i)) : list);
    this.live = visible(full.live);
    this.movies = visible(full.movie);
    this.series = visible(full.series);
    const stagedCategories = (type, list) => this.xtreamDeferred
      ? this.xtreamCategories[type]
        .filter((category) => !h.groups[`${type}|${category.name}`])
        .map((category) => ({
          name: category.name,
          id: category.id,
          count: list.filter((item) => (item.group || 'Diversos') === category.name).length
        }))
      : this._cats(list);
    this.cats = {
      live: this._cats(this.live),
      movie: stagedCategories('movie', this.movies),
      series: stagedCategories('series', this.series)
    };
  },

  listOf(type) {
    if (type === 'live') return this.live;
    if (type === 'movie') return this.movies;
    if (type === 'series') return this.series;
    return this.all;
  },

  byCategory(type, catName) {
    const list = this.listOf(type);
    if (!catName || catName === '__all__') return list;
    if (catName === '__fav__') {
      if (this.xtreamDeferred) {
        return Store.favList().filter((item) => item.type === type && !this.isHidden(item));
      }
      const favs = Store.data.favorites;
      return list.filter((i) => favs[i.key]);
    }
    return list.filter((i) => (i.group || 'Diversos') === catName);
  },

  get(key) {
    return this.byKey.get(key) || this.seriesByKey.get(key) || null;
  },

  /* ------------------------------------------------------------------
   * Ordenação dos catálogos
   * ------------------------------------------------------------------ */
  SORTS: {
    live:   [['default', 'Ordem da lista'], ['num', 'Número do canal'], ['az', 'A–Z'], ['za', 'Z–A']],
    movie:  [['default', 'Ordem da lista'], ['added', 'Adicionados recentemente'], ['year', 'Lançamento'],
             ['rating', 'Melhor avaliados'], ['az', 'A–Z'], ['za', 'Z–A']],
    series: [['default', 'Ordem da lista'], ['added', 'Atualizados recentemente'], ['year', 'Lançamento'],
             ['rating', 'Melhor avaliadas'], ['az', 'A–Z'], ['za', 'Z–A']]
  },

  /**
   * Cópia ordenada; a lista original fica intacta (é a mesma usada pela busca,
   * pela home e pelo zapping). Compara o nome já normalizado (_n) em vez de
   * localeCompare: num catálogo de 100 mil itens a diferença é de segundos no
   * Firestick. A última ordenação de "Todos" fica guardada.
   */
  sorted(list, mode) {
    if (!mode || mode === 'default' || list.length < 2) return list;
    const c = this._sortCache;
    if (c && c.list === list && c.mode === mode && c.len === list.length) return c.out;
    const name = (i) => i._n || (i._n = U.norm(i.title || i.name));
    const num = (v) => parseFloat(String(v || '').replace(',', '.')) || 0;
    const cmp = {
      az: (a, b) => (name(a) < name(b) ? -1 : name(a) > name(b) ? 1 : 0),
      za: (a, b) => (name(a) > name(b) ? -1 : name(a) < name(b) ? 1 : 0),
      added: (a, b) => (b.added || 0) - (a.added || 0),
      year: (a, b) => num(b.year) - num(a.year),
      rating: (a, b) => this.rating(b) - this.rating(a),
      num: (a, b) => (num(a.chno) || 1e9) - (num(b.chno) || 1e9)
    }[mode];
    if (!cmp) return list;
    const out = list.slice().sort(cmp);
    this._sortCache = { list, mode, len: list.length, out };
    return out;
  },

  /* ------------------------------------------------------------------
   * Busca
   * ------------------------------------------------------------------ */
  /**
   * Varre os três catálogos sempre, para as abas mostrarem quantos resultados
   * cada tipo tem; só guarda os itens do tipo pedido. Uma palavra só, sem
   * espaço, também casa com as iniciais ("bbb" → "Big Brother Brasil") —
   * digitar no teclado da tela com o controle é lento.
   * Retorna { items, counts: { all, live, movie, series } }.
   */
  search(query, type, limit) {
    const counts = { all: 0, live: 0, movie: 0, series: 0 };
    const q = U.norm(query);
    if (!q) return { items: [], counts };
    const terms = q.split(' ').filter(Boolean);
    const byInitials = terms.length === 1 && q.length >= 2;
    const max = limit || 300;
    const want = type && type !== 'all' ? type : null;

    const hits = [];
    for (const [kind, pool] of [['series', this.series], ['movie', this.movies], ['live', this.live]]) {
      const keep = !want || want === kind;
      for (let i = 0; i < pool.length; i++) {
        const it = pool[i];
        const n = it._n || (it._n = U.norm(it.title || it.name));
        let ok = true;
        for (const t of terms) { if (!n.includes(t)) { ok = false; break; } }
        const initials = !ok && byInitials && this._initialsStart(n, q);
        if (!ok && !initials) continue;
        counts[kind]++;
        // A contagem é exata; a lista para de crescer para não ordenar demais.
        if (!keep || hits.length > max * 4) continue;
        // Pontuação: começo do nome > palavra inteira > iniciais > substring
        let score;
        if (initials) score = 1.5;
        else if (n.startsWith(q)) score = 3;
        else if (n.includes(' ' + q)) score = 2;
        else score = 1;
        if (it.type === 'series') score += 0.4;
        else if (it.type === 'movie') score += 0.2;
        hits.push({ it, score });
      }
    }
    counts.all = counts.live + counts.movie + counts.series;

    hits.sort((a, b) => b.score - a.score || (a.it.title || '').localeCompare(b.it.title || '', 'pt-BR'));
    return { items: hits.slice(0, max).map((h) => h.it), counts };
  },

  /**
   * As iniciais das palavras de `n` começam com `q`? Compara letra a letra
   * em vez de guardar as iniciais no item: num catálogo de 100 mil itens
   * seriam ~2 MB a mais presos na memória do Firestick.
   */
  _initialsStart(n, q) {
    let k = 0;
    for (let i = 0; i < n.length && k < q.length; i++) {
      if (i > 0 && n.charCodeAt(i - 1) !== 32) continue;
      if (n[i] !== q[k]) return false;
      k++;
    }
    return k === q.length;
  },

  /* ------------------------------------------------------------------
   * Fileiras da home
   * ------------------------------------------------------------------ */
  homeRows() {
    const rows = [];

    const top = this.topRanked(10);
    if (top) rows.push({ id: 'top', title: top.title, items: top.items, shape: 'rank' });

    // Continuar assistindo
    const cont = Store.continueList()
      .map((p) => {
        const live = this.get(p.key);
        return { ...p, ...(live || {}), _progress: p };
      })
      .filter((x) => (x.url || x.key) && !this.isHidden(x));
    if (cont.length) {
      rows.push({ id: 'continue', title: 'Continuar assistindo', items: cont, shape: 'wide' });
    }

    // Minha lista
    const favs = Store.favList()
      .map((f) => this.get(f.key) || f)
      .filter((f) => !this.isHidden(f))
      .slice(0, 24);
    if (favs.length) {
      rows.push({ id: 'fav', title: 'Minha Lista', items: favs, shape: 'poster', nav: 'mylist' });
    }

    // Adicionados recentemente (Xtream traz timestamp)
    const recentAdds = this.movies
      .filter((m) => m.added)
      .sort((a, b) => b.added - a.added)
      .slice(0, 22);
    if (recentAdds.length >= 6) {
      rows.push({ id: 'new', title: 'Novidades em Filmes', items: recentAdds, shape: 'poster', nav: 'movies' });
    }

    // Séries em destaque
    if (this.series.length) {
      rows.push({
        id: 'series-top',
        title: 'Séries para maratonar',
        items: this._pick(this.series, 22),
        shape: 'poster',
        nav: 'series'
      });
    }

    // Canais assistidos recentemente
    const recent = (Store.data.recent || [])
      .filter((r) => r.type === 'live')
      .map((r) => this.get(r.key) || r)
      .slice(0, 20);
    if (recent.length >= 3) {
      rows.push({ id: 'recent-live', title: 'Canais recentes', items: recent, shape: 'logo', nav: 'live' });
    }

    // Maiores categorias de filmes
    for (const c of this.cats.movie.slice(0, 5)) {
      const items = this._pick(this.movies.filter((m) => m.group === c.name), 22);
      if (items.length >= 6) {
        rows.push({ id: 'mv-' + c.id, title: c.name, items, shape: 'poster', nav: 'movies', cat: c.name });
      }
    }

    // Maiores categorias de séries
    for (const c of this.cats.series.slice(0, 3)) {
      const items = this._pick(this.series.filter((m) => m.group === c.name), 22);
      if (items.length >= 6) {
        rows.push({ id: 'sr-' + c.id, title: c.name, items, shape: 'poster', nav: 'series', cat: c.name });
      }
    }

    // Maiores categorias de TV
    for (const c of this.cats.live.slice(0, 5)) {
      const items = this.live.filter((m) => m.group === c.name).slice(0, 22);
      if (items.length >= 4) {
        rows.push({ id: 'lv-' + c.id, title: c.name, items, shape: 'logo', nav: 'live', cat: c.name });
      }
    }

    return rows;
  },

  // Amostra estável (sem embaralhar a cada render) priorizando itens com capa.
  _pick(list, n) {
    const withArt = [];
    const without = [];
    for (const it of list) {
      (it.logo ? withArt : without).push(it);
      if (withArt.length >= n) break;
    }
    return withArt.length >= n ? withArt.slice(0, n) : withArt.concat(without).slice(0, n);
  },

  /** Nota numérica (painéis mandam "7.4", "7,4" ou vazio); 0 = sem nota. */
  rating(item) {
    return parseFloat(String((item && item.rating) || '').replace(',', '.')) || 0;
  },

  /**
   * Top 10 da home: os mais bem avaliados entre os filmes e séries que
   * chegaram por último. Só o Xtream informa data e nota; numa .m3u vale a
   * ordem da própria lista, que os painéis gravam com os mais novos primeiro.
   * A janela cresce até juntar itens suficientes.
   */
  topRanked(n) {
    const adult = /xxx|\+ ?18|adult/i;
    const eligible = this.movies.concat(this.series).filter((i) => i.logo && !adult.test(i.group || ''));
    const pool = eligible.filter((i) => i.added);
    if (pool.length < n) {
      const newest = this.movies.filter((i) => i.logo && !adult.test(i.group || '')).slice(0, n);
      return newest.length >= n ? { title: 'Top 10 · Novidades', items: newest } : null;
    }
    const best = (list) => list.slice().sort((a, b) => this.rating(b) - this.rating(a)).slice(0, n);
    const DAY = 864e5, now = Date.now();
    for (const [days, title] of [[7, 'Top Semanal'], [30, 'Top do Mês']]) {
      const recent = pool.filter((i) => now - i.added <= days * DAY);
      if (recent.length >= n) return { title, items: best(recent) };
    }
    const newest = pool.slice().sort((a, b) => b.added - a.added).slice(0, 60);
    return { title: 'Top 10 · Novidades', items: best(newest) };
  },

  /** Item para o banner da home. */
  heroItem() {
    const pool = this.series.filter((s) => s.logo && (s.plot || s.backdrop));
    const pool2 = this.movies.filter((m) => m.logo);
    const candidates = pool.length ? pool : (pool2.length ? pool2 : this.live.filter((l) => l.logo));
    if (!candidates.length) return null;
    // Muda a cada dia, mas fica estável durante a sessão.
    const seed = Math.floor(Date.now() / 36e5);
    return candidates[seed % candidates.length];
  }
};
