/* ==================================================================
   xtream.js — cliente da API Xtream Codes
   ================================================================== */
'use strict';

const Xtream = {
  /** Monta a URL do player_api. */
  api(src, params) {
    const host = U.normalizeHost(src.host);
    const qs = new URLSearchParams({
      username: src.user || '',
      password: src.pass || '',
      ...(params || {})
    });
    return `${host}/player_api.php?${qs.toString()}`;
  },

  async call(src, params) {
    const res = await window.bishop.getJson(this.api(src, params));
    if (!res.ok) throw new Error(res.error || 'Falha na comunicação com o servidor');
    return res.data;
  },

  /**
   * Pedidos iguais feitos ao mesmo tempo (clicar duas vezes, abrir e já
   * assistir) usam a mesma resposta. Só para detalhes: as listas do catálogo
   * são esvaziadas por quem as recebe (ver drain) e não podem ser divididas.
   */
  _pending: new Map(),
  _shared(src, params, run) {
    const key = this.api(src, params);
    let p = this._pending.get(key);
    if (!p) {
      p = run().finally(() => this._pending.delete(key));
      this._pending.set(key, p);
    }
    return p;
  },

  /** Valida credenciais e devolve info da conta. */
  async login(src) {
    const data = await this.call(src, {});
    if (!data || !data.user_info) throw new Error('Servidor respondeu de forma inesperada');
    if (String(data.user_info.auth) === '0') throw new Error('Usuário ou senha inválidos');
    const st = String(data.user_info.status || '').toLowerCase();
    if (st && st !== 'active') throw new Error(`Conta ${data.user_info.status}`);
    return data;
  },

  /* ---------------- URLs de stream ---------------- */
  liveUrl(src, streamId, ext) {
    const host = U.normalizeHost(src.host);
    return `${host}/live/${encodeURIComponent(src.user)}/${encodeURIComponent(src.pass)}/${streamId}.${ext || 'm3u8'}`;
  },

  vodUrl(src, streamId, ext) {
    const host = U.normalizeHost(src.host);
    return `${host}/movie/${encodeURIComponent(src.user)}/${encodeURIComponent(src.pass)}/${streamId}.${ext || 'mp4'}`;
  },

  seriesUrl(src, episodeId, ext) {
    const host = U.normalizeHost(src.host);
    return `${host}/series/${encodeURIComponent(src.user)}/${encodeURIComponent(src.pass)}/${episodeId}.${ext || 'mp4'}`;
  },

  /**
   * Replay (catch-up) de um programa que já passou:
   * /timeshift/usuário/senha/duração-em-minutos/AAAA-MM-DD:HH-MM/id.ts
   * O início vai na hora local do servidor — por isso o fuso do painel.
   */
  timeshiftUrl(src, streamId, startMs, stopMs, ext) {
    const host = U.normalizeHost(src.host);
    const mins = Math.max(1, Math.ceil((stopMs - startMs) / 60000));
    return `${host}/timeshift/${encodeURIComponent(src.user)}/${encodeURIComponent(src.pass)}/` +
      `${mins}/${this.serverTime(src, startMs)}/${streamId}.${ext || 'ts'}`;
  },

  serverTime(src, ms) {
    const opts = { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' };
    let parts;
    try {
      parts = new Intl.DateTimeFormat('en-US', { ...opts, timeZone: src.tz || undefined }).formatToParts(new Date(ms));
    } catch {
      // Fuso desconhecido para o Intl: usa o deste aparelho.
      parts = new Intl.DateTimeFormat('en-US', opts).formatToParts(new Date(ms));
    }
    const p = {};
    for (const x of parts) p[x.type] = x.value;
    return `${p.year}-${p.month}-${p.day}:${p.hour}-${p.minute}`;
  },

  /** Listas abertas do cache não passaram pelo login: busca o fuso uma vez. */
  async ensureTimezone(src) {
    if (src.tz !== undefined) return;
    try {
      const info = await this.login(src);
      src.tz = (info.server_info && info.server_info.timezone) || '';
      Store.save();
    } catch { src.tz = ''; }
  },

  /* ---------------- catálogo ---------------- */
  // Poucas por vez: painéis limitam conexões simultâneas por usuário.
  PARALLEL: 3,

  /**
   * Faz os pedidos em paralelo e devolve { action: resposta }. Na primeira
   * falha, o resto segue um por vez, e o que falhou é repetido: um painel que
   * recuse pedidos simultâneos não pode deixar o catálogo incompleto, porque
   * ele fica guardado no cache por horas. Se a repetição funcionar, a fonte
   * fica marcada (`serial`), para as recusas não virarem um bloqueio da conta.
   */
  async _fetchActions(src, actions) {
    const out = {};
    const failed = [];
    const queue = actions.slice();
    const worker = async () => {
      while (queue.length && !failed.length) {
        const action = queue.shift();
        try { out[action] = await this.call(src, { action }); } catch { failed.push(action); }
      }
    };
    if (!src.serial) await Promise.all(Array.from({ length: this.PARALLEL }, worker));
    for (const action of [...failed, ...queue]) {
      try {
        out[action] = await this.call(src, { action });
        if (failed.includes(action)) src.serial = true;
      } catch (e) { console.warn('[xtream]', action, e); }
    }
    return out;
  },

  /** Catálogo inteiro, só no PC: o Android carrega por categoria (ver Lib). */
  async loadAll(src, onProgress) {
    const report = (msg) => { if (onProgress) onProgress(msg); };
    const items = [];

    const catMap = (list) => {
      const m = {};
      (list || []).forEach((c) => { m[String(c.category_id)] = c.category_name; });
      return m;
    };

    // Solta cada objeto bruto da API logo depois de convertido, para a
    // resposta e o catálogo pronto não ficarem em dobro na memória.
    const drain = function* (list) {
      if (!Array.isArray(list)) return;
      for (let i = 0; i < list.length; i++) {
        const s = list[i];
        list[i] = null;
        if (s) yield s;
      }
      list.length = 0;
    };

    report('Carregando canais, filmes e séries…');
    // As listas, bem maiores, primeiro.
    const raw = await this._fetchActions(src, [
      'get_vod_streams', 'get_series', 'get_live_streams',
      'get_vod_categories', 'get_series_categories', 'get_live_categories'
    ]);
    // Sem as categorias a seção fica de fora: iria toda para um grupo só.
    const section = (listAction, catAction) => {
      const ok = raw[catAction] !== undefined;
      const list = ok ? raw[listAction] : null;
      delete raw[listAction];
      return { cats: ok ? catMap(raw[catAction]) : {}, list };
    };

    // ----- TV ao vivo -----
    const { cats: liveCats, list: live } = section('get_live_streams', 'get_live_categories');

    for (const s of drain(live)) {
      const name = String(s.name || '').trim();
      items.push({
        key: 'x' + src.id + 'l' + s.stream_id,
        name,
        title: U.cleanName(name),
        logo: s.stream_icon || '',
        group: liveCats[String(s.category_id)] || 'Sem categoria',
        type: 'live',
        streamId: s.stream_id,
        url: this.liveUrl(src, s.stream_id, 'm3u8'),
        altUrl: this.liveUrl(src, s.stream_id, 'ts'),
        chno: s.num || '',
        // Id do canal no XMLTV do painel, para o guia de programação.
        ...(s.epg_channel_id ? { epgId: String(s.epg_channel_id) } : {}),
        // Dias de replay (catch-up) que o painel guarda deste canal; 0 = sem replay.
        ...(String(s.tv_archive) === '1' ? { archive: parseInt(s.tv_archive_duration, 10) || 1 } : {}),
        xtream: true
      });
    }

    // ----- Filmes -----
    const { cats: vodCats, list: vod } = section('get_vod_streams', 'get_vod_categories');

    for (const s of drain(vod)) {
      const name = String(s.name || '').trim();
      items.push({
        key: 'x' + src.id + 'm' + s.stream_id,
        name,
        title: U.titleOf(name),
        logo: s.stream_icon || s.cover || '',
        group: vodCats[String(s.category_id)] || 'Diversos',
        type: 'movie',
        streamId: s.stream_id,
        ext: s.container_extension || 'mp4',
        url: this.vodUrl(src, s.stream_id, s.container_extension || 'mp4'),
        rating: s.rating || s.rating_5based || '',
        year: s.year || U.year(name),
        added: s.added ? Number(s.added) * 1000 : 0,
        xtream: true
      });
    }

    // ----- Séries -----
    const { cats: serCats, list: series } = section('get_series', 'get_series_categories');

    for (const s of drain(series)) {
      const name = String(s.name || '').trim();
      items.push({
        key: 'x' + src.id + 's' + s.series_id,
        name,
        title: U.titleOf(name),
        logo: s.cover || '',
        backdrop: (Array.isArray(s.backdrop_path) && s.backdrop_path[0]) || '',
        group: serCats[String(s.category_id)] || 'Diversos',
        type: 'series',
        seriesId: s.series_id,
        seriesKey: 'x' + src.id + 's' + s.series_id,
        seriesName: U.titleOf(name),
        plot: s.plot || '',
        cast: s.cast || '',
        director: s.director || '',
        genre: s.genre || '',
        rating: s.rating || '',
        added: s.last_modified ? Number(s.last_modified) * 1000 : 0,
        year: s.releaseDate ? String(s.releaseDate).slice(0, 4) : U.year(name),
        episodeRunTime: s.episode_run_time || '',
        lazyEpisodes: true,
        xtream: true
      });
    }

    report(`${items.length.toLocaleString('pt-BR')} itens carregados`);
    return items;
  },

  async loadCategories(src, type) {
    const action = {
      live: 'get_live_categories',
      movie: 'get_vod_categories',
      series: 'get_series_categories'
    }[type];
    if (!action) throw new Error('Tipo de catálogo Xtream inválido.');
    const list = await this.call(src, { action });
    if (!Array.isArray(list)) throw new Error('O servidor não retornou categorias válidas.');
    const categories = new Map();
    for (const category of list) {
      if (!category || category.category_id == null) continue;
      const name = String(category.category_name || 'Diversos');
      let entry = categories.get(name);
      if (!entry) {
        entry = { id: String(category.category_id), ids: [], name };
        categories.set(name, entry);
      }
      entry.ids.push(String(category.category_id));
    }
    return Array.from(categories.values());
  },

  async loadSection(src, type, categoryId, categoryName, categories, onProgress) {
    const config = {
      live: { action: 'get_live_streams', label: 'canais ao vivo' },
      movie: { action: 'get_vod_streams', label: 'filmes' },
      series: { action: 'get_series', label: 'séries' }
    }[type];
    if (!config) throw new Error('Tipo de catálogo Xtream inválido.');
    if (onProgress) onProgress(`Carregando ${config.label}…`);
    const categoryNames = new Map((categories || []).map((category) => [String(category.id), category.name]));
    const params = { action: config.action };
    if (categoryId != null) params.category_id = String(categoryId);
    const raw = await this.call(src, params);
    if (!Array.isArray(raw)) throw new Error('O servidor não retornou itens válidos.');
    const items = [];
    for (let i = 0; i < raw.length; i++) {
      const s = raw[i];
      raw[i] = null;
      if (!s) continue;
      const name = String(s.name || '').trim();
      if (type === 'live') {
        items.push({
          key: 'x' + src.id + 'l' + s.stream_id,
          name,
          title: U.cleanName(name),
          logo: s.stream_icon || '',
          group: categoryNames.get(String(s.category_id)) || categoryName || 'Sem categoria',
          type: 'live',
          streamId: s.stream_id,
          url: this.liveUrl(src, s.stream_id, 'm3u8'),
          altUrl: this.liveUrl(src, s.stream_id, 'ts'),
          chno: s.num || '',
          ...(s.epg_channel_id ? { epgId: String(s.epg_channel_id) } : {}),
          ...(String(s.tv_archive) === '1' ? { archive: parseInt(s.tv_archive_duration, 10) || 1 } : {}),
          xtream: true
        });
      } else if (type === 'movie') {
        items.push({
          key: 'x' + src.id + 'm' + s.stream_id,
          name,
          title: U.titleOf(name),
          logo: s.stream_icon || s.cover || '',
          group: categoryNames.get(String(s.category_id)) || categoryName || 'Diversos',
          type: 'movie',
          streamId: s.stream_id,
          ext: s.container_extension || 'mp4',
          url: this.vodUrl(src, s.stream_id, s.container_extension || 'mp4'),
          rating: s.rating || s.rating_5based || '',
          year: s.year || U.year(name),
          added: s.added ? Number(s.added) * 1000 : 0,
          xtream: true
        });
      } else {
        items.push({
          key: 'x' + src.id + 's' + s.series_id,
          name,
          title: U.titleOf(name),
          logo: s.cover || '',
          backdrop: (Array.isArray(s.backdrop_path) && s.backdrop_path[0]) || '',
          group: categoryNames.get(String(s.category_id)) || categoryName || 'Diversos',
          type: 'series',
          seriesId: s.series_id,
          seriesKey: 'x' + src.id + 's' + s.series_id,
          seriesName: U.titleOf(name),
          plot: s.plot || '',
          cast: s.cast || '',
          director: s.director || '',
          genre: s.genre || '',
          rating: s.rating || '',
          added: s.last_modified ? Number(s.last_modified) * 1000 : 0,
          year: s.releaseDate ? String(s.releaseDate).slice(0, 4) : U.year(name),
          episodeRunTime: s.episode_run_time || '',
          lazyEpisodes: true,
          xtream: true
        });
      }
    }
    raw.length = 0;
    return items;
  },

  /* ---------------- detalhes ---------------- */
  vodInfo(src, streamId) {
    const params = { action: 'get_vod_info', vod_id: streamId };
    return this._shared(src, params, () => this._vodInfo(src, params));
  },

  async _vodInfo(src, params) {
    try {
      const d = await this.call(src, params);
      const i = (d && d.info) || {};
      const m = (d && d.movie_data) || {};
      return {
        plot: i.plot || i.description || '',
        cast: i.cast || i.actors || '',
        director: i.director || '',
        genre: i.genre || '',
        rating: i.rating || '',
        year: i.releasedate ? String(i.releasedate).slice(0, 4) : (i.year || ''),
        duration: i.duration || i.episode_run_time || '',
        backdrop: (Array.isArray(i.backdrop_path) && i.backdrop_path[0]) || '',
        cover: i.movie_image || i.cover_big || '',
        ext: m.container_extension || 'mp4',
        country: i.country || '',
        trailer: i.youtube_trailer || ''
      };
    } catch (e) {
      console.warn('[xtream] vodInfo', e);
      return null;
    }
  },

  /** Episódios agrupados por temporada. */
  seriesInfo(src, seriesId) {
    const params = { action: 'get_series_info', series_id: seriesId };
    return this._shared(src, params, () => this._seriesInfo(src, params));
  },

  async _seriesInfo(src, params) {
    const d = await this.call(src, params);
    const info = (d && d.info) || {};
    const rawEps = (d && d.episodes) || {};
    const seasons = {};

    Object.keys(rawEps).forEach((sn) => {
      const list = Array.isArray(rawEps[sn]) ? rawEps[sn] : Object.values(rawEps[sn] || {});
      seasons[sn] = list.map((ep) => {
        const ei = ep.info || {};
        return {
          key: 'x' + src.id + 'e' + ep.id,
          id: ep.id,
          episode: parseInt(ep.episode_num, 10) || 0,
          season: parseInt(sn, 10) || 0,
          name: ep.title || `Episódio ${ep.episode_num}`,
          title: ep.title || `Episódio ${ep.episode_num}`,
          ext: ep.container_extension || 'mp4',
          url: this.seriesUrl(src, ep.id, ep.container_extension || 'mp4'),
          plot: ei.plot || ei.overview || '',
          duration: ei.duration || (ei.duration_secs ? Math.round(ei.duration_secs / 60) : ''),
          thumb: ei.movie_image || ei.cover_big || (Array.isArray(ei.backdrop_path) && ei.backdrop_path[0]) || '',
          rating: ei.rating || '',
          type: 'episode'
        };
      }).sort((a, b) => a.episode - b.episode);
    });

    return {
      info: {
        plot: info.plot || '',
        cast: info.cast || '',
        director: info.director || '',
        genre: info.genre || '',
        rating: info.rating || '',
        year: info.releaseDate ? String(info.releaseDate).slice(0, 4) : '',
        cover: info.cover || '',
        backdrop: (Array.isArray(info.backdrop_path) && info.backdrop_path[0]) || '',
        runtime: info.episode_run_time || ''
      },
      seasons
    };
  },

  _b64(s) {
    if (!s) return '';
    try { return decodeURIComponent(escape(atob(s))); }
    catch { return String(s); }
  }
};
