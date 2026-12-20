/* ==================================================================
   android.js — window.bishop no Android (Capacitor)

   No Electron, o preload.js já expôs window.bishop e este arquivo não faz
   nada. No Android, o mesmo contrato é implementado com:
     - NativeHttp     → requisições nativas (sem CORS, com User-Agent e DNS
                        do Google/Cloudflare se o do sistema não resolver)
     - IndexedDB      → configuração e cache das listas, cifrados
     - SecureKey      → chave da cifragem, protegida pelo Android Keystore
     - NativePlayer   → ExoPlayer (android/.../PlayerActivity.java)
   ================================================================== */
'use strict';

(() => {
  if (window.bishop || !window.Capacitor || !window.Capacitor.isNativePlatform()) return;

  const Cap = window.Capacitor;
  const plugin = (name) => (Cap.Plugins && Cap.Plugins[name]) || Cap.registerPlugin(name);
  const NativeHttp = plugin('NativeHttp');
  const AppPlugin = plugin('App');
  const NativePlayer = plugin('NativePlayer');
  const SecureKey = plugin('SecureKey');

  document.documentElement.classList.add('is-android');

  /* ---------------- IndexedDB ---------------- */
  const DB_NAME = 'bishoptv';
  let dbPromise = null;
  function db() {
    if (!dbPromise) {
      dbPromise = new Promise((resolve, reject) => {
        const req = indexedDB.open(DB_NAME, 3);
        req.onupgradeneeded = (e) => {
          const d = req.result;
          // Até a versão 2 o cache ficava em texto puro, com usuário e senha nas
          // URLs. Ele é baixado de novo, já cifrado; recifrá-lo aqui exigiria
          // abrir catálogos inteiros na memória de um Firestick.
          if (e.oldVersion > 0 && e.oldVersion < 3 && d.objectStoreNames.contains('cache')) {
            req.transaction.objectStore('cache').clear();
          }
          for (const name of ['kv', 'cache', 'files']) {
            if (!d.objectStoreNames.contains(name)) d.createObjectStore(name);
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
    }
    return dbPromise;
  }
  async function idb(storeName, mode, fn) {
    const d = await db();
    return new Promise((resolve, reject) => {
      const tx = d.transaction(storeName, mode);
      const req = fn(tx.objectStore(storeName));
      tx.oncomplete = () => resolve(req && req.result);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  }

  /* ---------------- cifragem (AES-GCM) ---------------- */
  // Configuração, cache e listas trazem usuário e senha, inclusive nas URLs.
  let keyPromise = null;
  function dataKey() {
    if (!keyPromise) {
      keyPromise = (async () => {
        const { key } = await SecureKey.get();
        const raw = Uint8Array.from(atob(key), (c) => c.charCodeAt(0));
        return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
      })();
      keyPromise.catch(() => { keyPromise = null; });  // permite nova tentativa
    }
    return keyPromise;
  }

  /** A chave, ou null se este aparelho não a fornece (Keystore com defeito). */
  async function dataKeyOrNull() {
    for (let attempt = 0; attempt < 3; attempt++) {
      try { return await dataKey(); } catch (err) {
        console.warn('[seguranca] chave indisponível', err && err.message);
        await new Promise((r) => setTimeout(r, 200));
      }
    }
    return null;
  }

  async function encrypt(key, value) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const data = new TextEncoder().encode(JSON.stringify(value));
    return { iv, data: await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, data) };
  }

  async function decrypt(key, box) {
    const data = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: box.iv }, key, box.data);
    return JSON.parse(new TextDecoder().decode(data));
  }

  const isSealed = (rec) => !!rec && typeof rec === 'object' && rec.sealed === 1;

  /**
   * Cifra `head` e, em blocos, `list`: nunca há uma cópia do catálogo inteiro
   * em texto na memória. Sem chave, devolve null e quem chamou grava sem cifrar.
   */
  async function seal(head, list = [], step = 1) {
    const key = await dataKeyOrNull();
    if (!key) return null;
    const rec = { sealed: 1, head: await encrypt(key, head), parts: [] };
    for (let i = 0; i < list.length; i += step) rec.parts.push(await encrypt(key, list.slice(i, i + step)));
    return rec;
  }

  async function unseal(rec, key) {
    const head = await decrypt(key, rec.head);
    const list = [];
    for (let i = 0; i < rec.parts.length; i++) {
      for (const item of await decrypt(key, rec.parts[i])) list.push(item);
      rec.parts[i] = null;  // libera cada bloco depois de lido
    }
    return { head, list };
  }

  async function openSealed(rec) {
    const key = await dataKeyOrNull();
    if (!key) throw new Error('A chave de proteção dos dados não está disponível.');
    return unseal(rec, key);
  }

  /* ---------------- configuração ---------------- */
  let storeStatus = { state: 'ok' };
  // A configuração existe, mas a chave não respondeu: gravar agora a apagaria.
  let storeLocked = false;
  let storeQueue = Promise.resolve();

  function writeStore(data) {
    // Em fila: cifrar leva tempo, e uma gravação antiga não pode terminar por último.
    const next = storeQueue.then(async () => {
      if (storeLocked) return { ok: false };
      const rec = (await seal(data)) || data;
      await idb('kv', 'readwrite', (s) => s.put(rec, 'store'));
      return { ok: true };
    });
    storeQueue = next.catch(() => {});
    return next;
  }

  async function readStore() {
    await storeQueue;
    const rec = await idb('kv', 'readonly', (s) => s.get('store'));
    if (!rec) return {};
    if (!isSealed(rec)) {
      await writeStore(rec);  // versões anteriores gravavam em texto puro
      return rec;
    }
    const key = await dataKeyOrNull();
    if (!key) {
      storeLocked = true;
      storeStatus = {
        state: 'failed',
        message: 'Não foi possível abrir suas listas agora. Nada foi apagado: feche o app e abra de novo. ' +
          'Até lá, as alterações não serão salvas.'
      };
      return {};
    }
    try {
      return (await unseal(rec, key)).head;
    } catch (err) {
      console.error('[seguranca] configuração não pôde ser decifrada', err && err.message);
      // Guarda o original antes que uma gravação nova o substitua.
      await idb('kv', 'readwrite', (s) => s.put(rec, 'store-ilegivel-' + Date.now()));
      await idb('kv', 'readwrite', (s) => s.delete('store'));
      storeStatus = {
        state: 'failed',
        message: 'A chave que protege suas listas foi perdida (isso pode ocorrer ao restaurar o aparelho). ' +
          'Adicione as listas de novo.'
      };
      return {};
    }
  }

  /* ---------------- HTTP ---------------- */
  let userAgent = 'VLC/3.0.20 LibVLC/3.0.20';

  function hostOf(url) {
    try { return new URL(url).host; } catch { return String(url || '').slice(0, 60); }
  }

  function describeError(err, url) {
    const raw = String((err && (err.message || err.errorMessage)) || err || '');
    const host = hostOf(url);
    if (/UnknownHost|Unable to resolve host/i.test(raw)) {
      return `Não foi possível conectar: o endereço "${host}" não existe — nem o DNS da rede nem o do ` +
        'Google/Cloudflare encontraram esse domínio. Provedores de IPTV trocam de domínio com frequência — ' +
        'confira a URL com quem fornece a lista.';
    }
    if (/Failed to parse URL/i.test(raw)) {
      return 'O endereço informado não é uma URL válida. Verifique se ele foi colado por inteiro.';
    }
    if (/ConnectException|refused/i.test(raw)) return `Não foi possível conectar: o servidor "${host}" recusou a conexão.`;
    if (/timeout|timed out/i.test(raw)) return `O servidor "${host}" não respondeu a tempo.`;
    if (/Cleartext/i.test(raw)) return 'O Android bloqueou a conexão sem criptografia (http).';
    return raw || 'Falha desconhecida na conexão.';
  }

  /**
   * Entrega o corpo aos pedaços, sem nunca montar o texto inteiro. Se
   * `onChunk` devolver uma promessa (o EPG gravando no IndexedDB), a leitura
   * espera por ela — senão o download correria na frente e os pedaços
   * acumulariam na memória.
   */
  async function pump(resp, onChunk) {
    const reader = resp.body.getReader();
    const dec = new TextDecoder();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      await onChunk(dec.decode(value, { stream: true }));
    }
    const tail = dec.decode();
    if (tail) await onChunk(tail);
  }

  /**
   * Erros passageiros (5xx/429, conexão derrubada, tempo esgotado em chamada
   * curta) ganham mais duas tentativas, como no desktop — ver main.js.
   * Streams (`onChunk`) não são repetidos: parte do texto já foi entregue.
   */
  const RETRY_DELAYS_MS = [1000, 3000];
  const TRANSIENT_STATUS = [429, 500, 502, 503, 504, 520, 521, 522, 523, 524];

  async function httpGet(url, opts = {}) {
    let res;
    for (let attempt = 0; ; attempt++) {
      res = await httpGetOnce(url, opts);
      if (res.ok || !res.transient || opts.onChunk || attempt >= RETRY_DELAYS_MS.length) break;
      if (res.timedOut && (opts.timeout || 30000) > 30000) break;
      await new Promise((r) => setTimeout(r, RETRY_DELAYS_MS[attempt]));
    }
    delete res.transient;
    delete res.timedOut;
    return res;
  }

  /**
   * O nativo grava a resposta num arquivo e o WebView o lê pelo servidor local
   * do Capacitor — ver NativeHttpPlugin. Com `onChunk`, o texto vai sendo
   * entregue enquanto é lido, para listas que não cabem na memória de uma vez.
   */
  async function httpGetOnce(url, { timeout = 30000, json = false, onChunk, epg = false } = {}) {
    let path = '';
    try {
      const res = await NativeHttp.download({ url, userAgent, timeoutMs: timeout, epg });
      path = res.path || '';
      if (res.status >= 300) {
        if (epg && res.status < 400) {
          return { ok: false, error: 'O servidor redirecionou o endereço do guia; redirecionamentos não são permitidos.' };
        }
        const extra = res.status === 401 || res.status === 403
          ? ' — usuário, senha ou assinatura recusados pelo servidor'
          : res.status === 404 ? ' — este endereço não existe nesse servidor' : '';
        return { ok: false, transient: TRANSIENT_STATUS.includes(res.status), error: `O servidor respondeu ${res.status}${extra}.` };
      }
      const resp = path ? await fetch(Cap.convertFileSrc(path)) : new Response('');
      if (onChunk) {
        await pump(resp, onChunk);
        return { ok: true };
      }
      if (!json) return { ok: true, data: await resp.text() };
      // Direto dos bytes: o catálogo Xtream tem dezenas de MB e, via text(),
      // o texto inteiro e o objeto ficariam na memória ao mesmo tempo.
      try {
        return { ok: true, data: await resp.json() };
      } catch {
        return {
          ok: false,
          error: 'O servidor respondeu algo que não é JSON. Verifique o endereço, o usuário e a ' +
                 'senha — muitos painéis devolvem uma página de erro em HTML quando o login falha.'
        };
      }
    } catch (err) {
      const raw = String((err && (err.message || err.errorMessage)) || err || '');
      const timedOut = /timeout|timed out/i.test(raw);
      return {
        ok: false,
        transient: timedOut || /reset|closed|unexpected end|EOF|SocketException|ProtocolException/i.test(raw),
        timedOut,
        error: describeError(err, url)
      };
    } finally {
      if (path) NativeHttp.discard({ path }).catch(() => {});
    }
  }

  /* ---------------- arquivo .m3u ---------------- */
  // O conteúdo fica num store próprio do IndexedDB e a fonte guarda só a chave
  // ("idb:…"). Dentro da configuração, a lista inteira seria copiada a cada
  // Store.save() — inclusive durante a reprodução, a cada atualização de progresso.
  const FILE_PREFIX = 'idb:';
  const TEXT_SLICE = 256 * 1024;

  async function saveFile(key, text) {
    const slices = [];
    for (let i = 0; i < text.length; i += TEXT_SLICE) slices.push(text.slice(i, i + TEXT_SLICE));
    const rec = (await seal({}, slices)) || text;
    await idb('files', 'readwrite', (s) => s.put(rec, key));
  }

  async function readFile(path) {
    if (!String(path || '').startsWith(FILE_PREFIX)) {
      return { ok: false, error: 'No Android a lista fica guardada no app; adicione o arquivo de novo.' };
    }
    try {
      const key = path.slice(FILE_PREFIX.length);
      const rec = await idb('files', 'readonly', (s) => s.get(key));
      if (isSealed(rec)) return { ok: true, data: (await openSealed(rec)).list.join('') };
      // Versões anteriores gravavam em texto puro; se não der para cifrar, segue como está.
      if (typeof rec === 'string') {
        await saveFile(key, rec).catch((err) => console.warn('[seguranca] lista local', err && err.message));
      }
      return typeof rec === 'string'
        ? { ok: true, data: rec }
        : { ok: false, error: 'A lista guardada no app não foi encontrada; adicione o arquivo de novo.' };
    } catch (err) {
      return { ok: false, error: String(err.message || err) };
    }
  }

  function pickM3U() {
    return new Promise((resolve) => {
      const input = document.createElement('input');
      input.type = 'file';
      // Muitos gerenciadores de arquivo não reconhecem o MIME de .m3u.
      input.accept = '.m3u,.m3u8,.txt,audio/x-mpegurl,application/x-mpegurl,text/plain,*/*';
      input.addEventListener('change', async () => {
        const f = input.files && input.files[0];
        if (!f) return resolve({ ok: false, canceled: true });
        try {
          const key = 'f' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
          await saveFile(key, await f.text());
          resolve({ ok: true, name: f.name, path: FILE_PREFIX + key });
        } catch (err) {
          resolve({ ok: false, error: String(err.message || err) });
        }
      });
      input.addEventListener('cancel', () => resolve({ ok: false, canceled: true }));
      input.click();
    });
  }

  /* ---------------- botão Voltar ---------------- */
  // Na tela inicial, sair pede um segundo toque — como nos apps nativos.
  const EXIT_WINDOW_MS = 2500;
  let exitArmedAt = 0;
  function confirmExit() {
    if (Date.now() - exitArmedAt < EXIT_WINDOW_MS) return AppPlugin.exitApp();
    exitArmedAt = Date.now();
    U.toast('Pressione o botão Voltar novamente para sair.', '', EXIT_WINDOW_MS);
  }

  AppPlugin.addListener('backButton', () => {
    const menu = document.querySelector('#ctxMenu');
    if (menu && !menu.classList.contains('hidden')) return App.closeItemMenu();
    const guide = document.querySelector('#guide');
    if (guide && !guide.classList.contains('hidden')) return UI.closeGuide();
    const detail = document.querySelector('#detail');
    if (detail && !detail.classList.contains('hidden')) return UI.closeDetail();
    const search = document.querySelector('#searchInput');
    if (search && document.activeElement === search) return search.blur();
    if (typeof UI !== 'undefined' && UI.view !== 'home' && !Lib.isEmpty) return UI.nav('home');
    confirmExit();
  });

  const noop = () => Promise.resolve({ ok: true });

  window.bishop = {
    platform: 'android',
    libs: {},

    pickM3U,
    readFile,
    pathForFile: () => '',

    get: (url, opts) => httpGet(url, opts || {}),
    getEpg: (url, opts) => httpGet(url, { ...(opts || {}), epg: true }),
    // Só no Android: listas M3U grandes são interpretadas enquanto são lidas.
    stream: (url, { timeout, onChunk } = {}) => httpGet(url, { timeout, onChunk }),
    streamEpg: (url, { timeout, onChunk } = {}) => httpGet(url, { timeout, onChunk, epg: true }),
    getJson: (url) => httpGet(url, { json: true }),
    // Só o player web usa; no Android quem toca é o ExoPlayer.
    probe: () => Promise.resolve({ ok: false, error: 'indisponível no Android' }),

    store: {
      read: readStore,
      write: writeStore,
      status: async () => storeStatus
    },

    cache: {
      read: async (key) => {
        try {
          const rec = await idb('cache', 'readonly', (s) => s.get(key));
          if (!isSealed(rec)) return rec ? { ok: true, data: rec } : { ok: false };
          const { head, list } = await openSealed(rec);
          return { ok: true, data: head.hasItems ? { ...head.meta, items: list } : head.meta };
        } catch { return { ok: false }; }  // ilegível: a lista é baixada de novo
      },
      write: async (key, payload) => {
        try {
          const { items, ...meta } = payload;
          const hasItems = Array.isArray(items);
          const rec = (await seal({ meta, hasItems }, hasItems ? items : [], 1000)) || payload;
          await idb('cache', 'readwrite', (s) => s.put(rec, key));
          return { ok: true };
        } catch (err) {
          return { ok: false, error: String(err.message || err) };
        }
      },
      clear: async () => { await idb('cache', 'readwrite', (s) => s.clear()); return { ok: true }; }
    },

    setUserAgent: (ua) => {
      userAgent = (ua && String(ua).trim()) || userAgent;
      return Promise.resolve({ ok: true, ua: userAgent });
    },
    keepAwake: noop,
    appInfo: async () => {
      const info = await AppPlugin.getInfo().catch(() => ({}));
      const chrome = (navigator.userAgent.match(/Chrome\/([\d.]+)/) || [])[1] || '';
      return { version: info.version || '', platform: 'Android', chrome, userData: 'armazenamento interno do app' };
    },
    openExternal: noop,

    nativePlayer: {
      play: (opts) => NativePlayer.play(opts)
    },

    window: {
      minimize: noop,
      maximize: noop,
      close: () => AppPlugin.exitApp(),
      toggleFullscreen: noop,
      exitFullscreen: noop,
      onState: () => {}
    }
  };
})();
