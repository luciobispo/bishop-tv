'use strict';

const { app, BrowserWindow, ipcMain, dialog, session, shell, powerSaveBlocker, net, clipboard } = require('electron');
const path = require('path');
const fs = require('fs');
const fsp = fs.promises;
const dns = require('dns').promises;
const nodeNet = require('net');
const nodeHttp = require('http');
const nodeHttps = require('https');
const zlib = require('zlib');
const { webUrl, isCacheKey, canSeal, readText, writeText, isFileSealed, sealFile } = require('./security');

const isDev = process.argv.includes('--dev');

// Alguns provedores IPTV recusam requisicoes que nao parecam vir de um player.
const DEFAULT_UA = 'VLC/3.0.20 LibVLC/3.0.20';

let mainWindow = null;
let psbId = null;

/* ------------------------------------------------------------------ *
 * Armazenamento simples em JSON (userData/bishoptv-store.json)
 * ------------------------------------------------------------------ */
const storePath = () => path.join(app.getPath('userData'), 'bishoptv-store.json');

/**
 * O app já se chamou NeoTV, e o Electron deriva a pasta de dados do nome do
 * produto. Sem isto, quem já usava a versão anterior perderia as listas,
 * favoritos e o histórico ao atualizar. Roda uma única vez.
 */
async function migrateLegacyStore() {
  try {
    await fsp.access(storePath());
    return; // já existe configuração nova: nada a fazer
  } catch {}

  const legacy = path.join(path.dirname(app.getPath('userData')), 'NeoTV', 'neotv-store.json');
  try {
    const raw = await fsp.readFile(legacy, 'utf8');
    JSON.parse(raw); // só migra se for JSON válido
    await fsp.mkdir(path.dirname(storePath()), { recursive: true });
    await fsp.writeFile(storePath(), raw, 'utf8');
    console.log('[store] configuração do NeoTV migrada para BishopTV');
  } catch {
    // Nada para migrar — instalação nova.
  }
}

/* ------------------------------------------------------------------ *
 * Proteção da configuração
 *
 * Antes, um bishoptv-store.json ilegível (cortado, travado pelo antivírus)
 * virava uma configuração vazia em silêncio — e o próximo salvamento gravava
 * o vazio por cima, apagando as listas de vez. Agora:
 *   - cada gravação guarda a versão anterior em bishoptv-store.json.bak;
 *   - a cada dia de uso fica uma cópia em backups/ (as 10 mais recentes);
 *   - arquivo ilegível é recuperado do .bak ou do backup mais novo, e o
 *     original vai para backups/ em vez de ser sobrescrito.
 *
 * Tudo é gravado cifrado (ver security.js). Os backups só abrem neste
 * computador, com este usuário; para levar a outro, use "Exportar".
 * ------------------------------------------------------------------ */
const backupDir = () => path.join(app.getPath('userData'), 'backups');
const BACKUPS_KEPT = 10;

/** Como a configuração foi lida nesta abertura — ver o handler store:status. */
let storeStatus = { state: 'ok' };

async function readJson(file) {
  const data = JSON.parse(await readText(file));
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('conteúdo inesperado');
  return data;
}

/** Backups de backups/, do mais novo para o mais antigo. */
async function listBackups() {
  try {
    const names = (await fsp.readdir(backupDir())).filter((n) => /\.json$/i.test(n));
    const withTime = await Promise.all(names.map(async (n) => {
      const st = await fsp.stat(path.join(backupDir(), n)).catch(() => null);
      return st ? { name: n, file: path.join(backupDir(), n), at: st.mtimeMs } : null;
    }));
    return withTime.filter(Boolean).sort((a, b) => b.at - a.at);
  } catch {
    return [];
  }
}

function stamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}-${p(d.getMinutes())}-${p(d.getSeconds())}`;
}

async function readStore() {
  let raw = null;
  try {
    return await readJson(storePath());
  } catch (err) {
    if (err.code === 'ENOENT') {
      // Primeira abertura — ou o arquivo sumiu. Se houver cópia, ela volta.
      raw = null;
    } else {
      raw = err;
      console.error('[store] configuração ilegível:', err.message);
    }
  }

  const candidates = [{ file: storePath() + '.bak', label: 'a cópia anterior' }]
    .concat((await listBackups()).map((b) => ({ file: b.file, label: `o backup ${b.name}` })));
  for (const c of candidates) {
    try {
      const data = await readJson(c.file);
      // Guarda o arquivo estragado antes de qualquer gravação substituí-lo.
      if (raw) await quarantineStore();
      await writeText(storePath(), JSON.stringify(data, null, 2));
      storeStatus = { state: 'recovered', from: c.label, sources: (data.sources || []).length, missing: !raw };
      console.log(`[store] configuração recuperada de ${c.label}`);
      return data;
    } catch {}
  }

  if (raw) {
    await quarantineStore();
    storeStatus = { state: 'failed', undecryptable: raw.code === 'EDECRYPT' };
  } else if (storeStatus.state !== 'failed') {
    // Depois de uma falha o arquivo não existe mais (foi para backups/) e esta
    // leitura se repete: o aviso da falha não pode virar "primeira abertura".
    storeStatus = { state: 'fresh' };
  }
  return {};
}

/** Move o arquivo ilegível para backups/, para não ser sobrescrito. */
async function quarantineStore() {
  try {
    await fsp.mkdir(backupDir(), { recursive: true });
    await fsp.rename(storePath(), path.join(backupDir(), `store-ilegivel-${stamp()}.json.txt`));
  } catch (e) {
    console.error('[store] não foi possível guardar o arquivo ilegível:', e.message);
  }
}

/** Uma cópia por dia de uso, mantendo as BACKUPS_KEPT mais recentes. */
async function dailyBackup() {
  try {
    await fsp.access(storePath());
    await fsp.mkdir(backupDir(), { recursive: true });
    const today = stamp().slice(0, 10);
    const file = path.join(backupDir(), `store-${today}.json`);
    try { await fsp.access(file); } catch { await fsp.copyFile(storePath(), file); }
    const daily = (await listBackups()).filter((b) => /^store-\d{4}-\d\d-\d\d\.json$/.test(b.name));
    for (const old of daily.slice(BACKUPS_KEPT)) await fsp.unlink(old.file).catch(() => {});
  } catch {}
}

let writeQueue = Promise.resolve();
function writeStore(data) {
  writeQueue = writeQueue.then(async () => {
    // A versão anterior vira .bak antes de ser substituída.
    await fsp.copyFile(storePath(), storePath() + '.bak').catch(() => {});
    await writeText(storePath(), JSON.stringify(data, null, 2));
  }).catch((err) => console.error('[store]', err));
  return writeQueue;
}

/* ------------------------------------------------------------------ *
 * Cache de listas grandes em disco (evita guardar 50k canais no JSON)
 * ------------------------------------------------------------------ */
// Não use "cache": no Windows colide com o diretório de cache HTTP do
// Chromium dentro de userData (nomes são case-insensitive).
const cacheDir = () => path.join(app.getPath('userData'), 'lists-cache');

async function ensureCacheDir() {
  await fsp.mkdir(cacheDir(), { recursive: true });
}

function cacheFile(key) {
  if (!isCacheKey(key)) throw new Error('Chave de cache inválida.');
  return path.join(cacheDir(), key + '.json');
}

/**
 * Cifra o que versões anteriores deixaram em texto puro.
 *
 * Na primeira abertura só a configuração é cifrada; .bak, backups e cache
 * ficam para a seguinte. O Chromium pode demorar a gravar a chave em disco: se
 * o app cair antes disso, o que já estiver cifrado não abre mais. Conseguir ler
 * a configuração cifrada em outra abertura prova que a chave foi salva; até lá,
 * os backups em texto puro são o que permite recuperar as listas.
 *
 * `wasSealed`: a configuração já estava cifrada quando o app abriu.
 */
async function sealLegacyFiles(saved, wasSealed) {
  if (!(await canSeal())) return;
  if (!wasSealed) {
    if (Object.keys(saved).length) await writeStore(saved);
    return;
  }
  if (storeStatus.state !== 'ok') return;
  const files = [storePath() + '.bak'];
  for (const b of await listBackups()) if (b.name.startsWith('store-')) files.push(b.file);
  for (const file of files) await trySeal(file);
}

/**
 * O cache pode passar de 2 GB, e cifrá-lo leva dezenas de segundos: roda com a
 * janela já aberta, um arquivo por vez. Se o app fechar no meio, o resto segue
 * na próxima abertura. O das listas já removidas não é mais usado: é apagado.
 */
async function sealLegacyCache(wasSealed) {
  if (!wasSealed || storeStatus.state !== 'ok' || !(await canSeal())) return;
  for (const n of await fsp.readdir(cacheDir()).catch(() => [])) {
    if (!n.endsWith('.json')) continue;
    const file = path.join(cacheDir(), n);
    if (await isFileSealed(file).catch(() => true)) continue;
    // Relida a cada arquivo: uma lista pode ser adicionada enquanto isto roda.
    const { sources } = await readStore();
    const used = !Array.isArray(sources) || !sources.length ||
      sources.some((s) => s && s.id && (n === `src-${s.id}.json` || n.startsWith(`src-${s.id}-`)));
    if (used) await trySeal(file, { verify: false });
    else await fsp.unlink(file).catch(() => {});
  }
}

function trySeal(file, opts) {
  return sealFile(file, opts).catch((err) => {
    if (err.code !== 'ENOENT') console.error('[seguranca] não foi possível cifrar', path.basename(file), err.message);
  });
}

/* ------------------------------------------------------------------ *
 * Listas locais que o renderer pode ler
 *
 * fs:readFile só abre arquivos que o usuário escolheu: no seletor, arrastando
 * para a janela ou importando um backup. A relação fica num arquivo próprio, e
 * não na configuração, porque a configuração é gravada pelo renderer.
 * ------------------------------------------------------------------ */
const approvedPath = () => path.join(app.getPath('userData'), 'approved-files.json');
const LIST_EXT = /\.(m3u8?|txt)$/i;
let approvedFiles = new Set();

function fileId(file) {
  const full = path.resolve(file);
  return process.platform === 'win32' ? full.toLowerCase() : full;
}

async function loadApprovedFiles(saved) {
  try {
    const list = JSON.parse(await readText(approvedPath()));
    if (!Array.isArray(list)) throw new Error('conteúdo inesperado');
    approvedFiles = new Set(list);
  } catch (err) {
    // Se o arquivo existir mas não abrir, nada fica autorizado: recriá-lo a
    // partir da configuração deixaria o renderer escolher o que ler.
    if (err.code !== 'ENOENT') {
      console.error('[seguranca] arquivos autorizados ilegíveis; as listas locais precisam ser adicionadas de novo:', err.message);
      return;
    }
    // Primeira abertura com esta proteção: vale o que já estava cadastrado.
    const sources = Array.isArray(saved.sources) ? saved.sources : [];
    await approveFiles(sources.filter((s) => s && s.type === 'file').map((s) => s.path), true);
  }
}

let approvedQueue = Promise.resolve();
function approveFiles(files, forceSave = false) {
  const before = approvedFiles.size;
  for (const f of files) if (typeof f === 'string' && f) approvedFiles.add(fileId(f));
  if (forceSave || approvedFiles.size !== before) {
    approvedQueue = approvedQueue
      .then(() => writeText(approvedPath(), JSON.stringify([...approvedFiles])))
      .catch((err) => console.error('[seguranca] arquivos aprovados:', err.message));
  }
  return approvedQueue;
}

/* ------------------------------------------------------------------ *
 * Janela
 * ------------------------------------------------------------------ */
function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 980,
    minHeight: 620,
    backgroundColor: '#0b0b0f',
    icon: path.join(__dirname, 'src', 'img', 'logo.png'),
    show: false,
    frame: false,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      // Necessario para tocar streams de servidores IPTV que nao enviam
      // cabecalhos CORS. O app so carrega paginas locais: a navegacao para
      // fora e bloqueada abaixo, e a CSP do index.html so aceita scripts do
      // proprio app e nao deixa fetch() ler file://.
      webSecurity: false,
      backgroundThrottling: false
    }
  });

  mainWindow.loadFile(path.join(__dirname, 'src', 'index.html'));

  mainWindow.once('ready-to-show', () => {
    mainWindow.show();
    if (isDev) mainWindow.webContents.openDevTools({ mode: 'detach' });
  });

  if (isDev) {
    // Espelha o console do renderer no terminal durante o desenvolvimento.
    mainWindow.webContents.on('console-message', ({ level, message, lineNumber, sourceId }) => {
      console.log(`[renderer:${level}] ${message}  (${String(sourceId).split('/').pop()}:${lineNumber})`);
    });
  }

  mainWindow.on('closed', () => { mainWindow = null; });

  const sendState = () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('window:state', {
        maximized: mainWindow.isMaximized(),
        fullscreen: mainWindow.isFullScreen()
      });
    }
  };
  mainWindow.on('maximize', sendState);
  mainWindow.on('unmaximize', sendState);
  mainWindow.on('enter-full-screen', sendState);
  mainWindow.on('leave-full-screen', sendState);

  // Links externos abrem no navegador do sistema
  const wc = mainWindow.webContents;
  wc.setWindowOpenHandler(({ url }) => {
    openInBrowser(url);
    return { action: 'deny' };
  });

  // Outra página nesta janela herdaria o preload e, com ele, as APIs do app.
  const blockNavigation = (e) => {
    if (e.url.split('#')[0] !== wc.getURL().split('#')[0]) e.preventDefault();
  };
  wc.on('will-navigate', blockNavigation);
  wc.on('will-redirect', blockNavigation);
}

/**
 * Só http(s): o sistema abre outros esquemas (file:, ms-msdt:, search-ms:…)
 * com programas instalados, e um link de uma lista não pode escolher qual.
 */
function openInBrowser(value) {
  const url = webUrl(value);
  if (!url) return false;
  shell.openExternal(url).catch((err) => console.error('[link]', err.message));
  return true;
}

/* ------------------------------------------------------------------ *
 * User-Agent / cabecalhos nos requests de midia
 * ------------------------------------------------------------------ */
let currentUA = DEFAULT_UA;

/** O app não usa câmera, microfone, localização etc.; por padrão o Electron libera tudo. */
function denyPermissions() {
  session.defaultSession.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
  session.defaultSession.setPermissionCheckHandler(() => false);
}

function installRequestHooks() {
  session.defaultSession.webRequest.onBeforeSendHeaders((details, callback) => {
    const headers = { ...details.requestHeaders };
    const url = details.url || '';
    if (/^https?:/i.test(url)) {
      headers['User-Agent'] = currentUA;
      delete headers['Origin'];
      delete headers['Sec-Fetch-Site'];
      delete headers['Sec-Fetch-Mode'];
      delete headers['Sec-Fetch-Dest'];
    }
    callback({ requestHeaders: headers });
  });

  // Alguns servidores respondem sem os cabecalhos CORS; injetamos para o
  // caso de o Chromium ainda aplicar checagem em algum sub-recurso.
  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    const headers = { ...details.responseHeaders };
    headers['access-control-allow-origin'] = ['*'];
    headers['access-control-allow-headers'] = ['*'];
    headers['access-control-allow-methods'] = ['GET,POST,OPTIONS,HEAD'];
    callback({ responseHeaders: headers });
  });
}

/* ------------------------------------------------------------------ *
 * Tradução dos erros de rede do Chromium
 *
 * Sem isso o usuário recebe códigos crus como "net::ERR_NAME_NOT_RESOLVED",
 * que não dizem o que fazer a respeito.
 * ------------------------------------------------------------------ */
const NET_ERRORS = {
  ERR_NAME_NOT_RESOLVED: 'o endereço "{host}" não existe — o DNS não encontrou esse domínio',
  ERR_NAME_RESOLUTION_FAILED: 'não foi possível resolver o endereço "{host}"',
  ERR_CONNECTION_REFUSED: 'o servidor "{host}" recusou a conexão',
  ERR_CONNECTION_TIMED_OUT: 'o servidor "{host}" não respondeu a tempo',
  ERR_TIMED_OUT: 'o servidor "{host}" não respondeu a tempo',
  ERR_CONNECTION_RESET: 'a conexão com "{host}" foi interrompida',
  ERR_CONNECTION_CLOSED: 'a conexão com "{host}" foi fechada pelo servidor',
  ERR_CONNECTION_ABORTED: 'a conexão com "{host}" foi abortada',
  ERR_INTERNET_DISCONNECTED: 'este computador está sem conexão com a internet',
  ERR_ADDRESS_UNREACHABLE: 'não há rota de rede até "{host}"',
  ERR_UNKNOWN_URL_SCHEME: 'o endereço precisa começar com http:// ou https://',
  ERR_EMPTY_RESPONSE: 'o servidor "{host}" respondeu vazio',
  ERR_TOO_MANY_REDIRECTS: 'o servidor "{host}" entrou em um ciclo de redirecionamentos',
  ERR_SSL_PROTOCOL_ERROR: 'falha na conexão segura com "{host}" — tente trocar https:// por http://',
  ERR_CERT_AUTHORITY_INVALID: 'o certificado de "{host}" não é confiável (autoassinado ou de emissor desconhecido)',
  ERR_CERT_DATE_INVALID: 'o certificado de "{host}" está vencido ou a data deste computador está errada',
  ERR_CERT_COMMON_NAME_INVALID: 'o certificado apresentado não pertence a "{host}"',
  ERR_BLOCKED_BY_CLIENT: 'a conexão foi bloqueada (antivírus, firewall ou extensão)',
  ERR_UNSAFE_PORT: 'a porta usada por "{host}" é bloqueada pelo Chromium por segurança (ex.: 6000, 6665–6669) — peça outra porta ao provedor',
  ERR_NETWORK_CHANGED: 'a rede mudou durante a conexão'
};

const CERT_HELP = ' A conexão foi bloqueada para proteger seu usuário e senha — peça ao provedor um ' +
  'endereço com certificado válido.';

/**
 * Identifica o formato pelos primeiros bytes. O content-type e a extensão
 * mentem com frequência: há painéis que servem um ".ts" redirecionando para
 * um arquivo MP4.
 */
function sniffFormat(buf) {
  if (!buf || !buf.length) return '';
  if (buf.length >= 8 && buf.toString('latin1', 4, 8) === 'ftyp') return 'mp4';
  if (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) return 'mkv';
  if (buf.toString('latin1', 0, 3) === 'FLV') return 'flv';
  // Mesma varredura do mpegts.js: sync byte 0x47 em três pacotes seguidos.
  for (const size of [188, 192, 204]) {
    const end = Math.min(1000, buf.length - 2 * size);
    for (let i = 0; i < end; i++) {
      if (buf[i] === 0x47 && buf[i + size] === 0x47 && buf[i + 2 * size] === 0x47) return 'ts';
    }
  }
  const head = buf.toString('utf8', 0, Math.min(buf.length, 512)).replace(/^﻿/, '').trimStart();
  if (head.startsWith('#EXTM3U')) return 'hls';
  if (head.startsWith('<')) return 'html';
  return '';
}

/** Lê no máximo `limit` bytes do corpo e fecha a conexão. */
async function readHead(res, limit) {
  if (!res.body) return Buffer.alloc(0);
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (total < limit) {
      const { value, done } = await reader.read();
      if (done) break;
      chunks.push(Buffer.from(value));
      total += value.byteLength;
    }
  } finally {
    // Um stream ao vivo pode ignorar o Range e transmitir indefinidamente.
    try { await reader.cancel(); } catch {}
  }
  return Buffer.concat(chunks).subarray(0, limit);
}

function hostOf(url) {
  try { return new URL(url).host; } catch { return String(url || '').slice(0, 60); }
}

function describeNetError(err, url) {
  const raw = String((err && err.message) || err || '');

  if (/Failed to parse URL/i.test(raw)) {
    return 'O endereço informado não é uma URL válida. Verifique se ele foi colado por inteiro, ' +
           'sem espaços ou quebras de linha.';
  }
  if (err && err.name === 'AbortError') {
    return `Tempo esgotado esperando "${hostOf(url)}". O servidor pode estar sobrecarregado.`;
  }

  const code = (raw.match(/ERR_[A-Z_]+/) || [])[0];
  if (code && NET_ERRORS[code]) {
    let msg = 'Não foi possível conectar: ' + NET_ERRORS[code].replace('{host}', hostOf(url)) + '.';
    if (code === 'ERR_NAME_NOT_RESOLVED' || code === 'ERR_NAME_RESOLUTION_FAILED') {
      if (dohEnabled) msg += ' Nem o DNS do Google/Cloudflare encontrou esse domínio.';
      msg += ' Provedores de IPTV trocam de domínio com frequência — confira a URL com quem ' +
             'fornece a lista e veja se ela não mudou de endereço.';
    }
    if (code.startsWith('ERR_CERT_')) msg += CERT_HELP;
    return msg;
  }
  if (code && code.startsWith('ERR_CERT_')) {
    return `Não foi possível conectar: o certificado de "${hostOf(url)}" foi recusado (${code}).` + CERT_HELP;
  }
  return raw || 'Falha desconhecida na conexão.';
}

/* ------------------------------------------------------------------ *
 * DNS alternativo (Google / Cloudflare)
 *
 * Provedores de internet costumam bloquear domínios de IPTV respondendo
 * "domínio não existe" no DNS do roteador. Quando isso acontece, o app passa
 * a resolver nomes por DNS-over-HTTPS. A troca vale para o Chromium inteiro —
 * listas, API Xtream e os próprios streams do player — e fica gravada nas
 * configurações para as próximas aberturas.
 * ------------------------------------------------------------------ */
const DOH_SERVERS = ['https://dns.google/dns-query', 'https://cloudflare-dns.com/dns-query'];
let dohEnabled = false;

/** Liga o DoH. Devolve true só na primeira vez, para quem chamou tentar de novo. */
async function enableDoh() {
  if (dohEnabled) return false;
  dohEnabled = true;
  // "secure" e não "automatic": no automático o Chromium só usa o DoH depois
  // de sondar os servidores em segundo plano, e a nova tentativa ainda cairia
  // no DNS do roteador. Endereços IP continuam funcionando (não passam por DNS).
  app.configureHostResolver({ secureDnsMode: 'secure', secureDnsServers: DOH_SERVERS });
  // A falha anterior fica no cache de DNS por um tempo; sem isto a nova
  // tentativa receberia o mesmo erro.
  await session.defaultSession.clearHostResolverCache().catch(() => {});
  console.log('[dns] domínio não resolvido pelo DNS do sistema; usando Google/Cloudflare (DoH)');
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('net:dnsFallback');
  return true;
}

function isDnsFailure(err) {
  return /ERR_NAME_NOT_RESOLVED|ERR_NAME_RESOLUTION_FAILED/.test(String((err && err.message) || err || ''));
}

/* ------------------------------------------------------------------ *
 * HTTP helper (processo main -> sem CORS)
 *
 * Usa net.fetch (pilha do Chromium) em vez do fetch do Node: assim os
 * hooks de webRequest e a validação de certificados do Chromium valem
 * também para as chamadas da API Xtream.
 * ------------------------------------------------------------------ */
/**
 * Painéis IPTV sobrecarregados costumam falhar na primeira tentativa e
 * responder na seguinte. Tenta de novo, com espera crescente, em erros
 * passageiros: 5xx/429, conexão derrubada e — só em chamadas curtas, como a
 * API Xtream — tempo esgotado. Um download de lista de 2 minutos que estourou
 * o tempo não é repetido: seriam mais 4 minutos de espera.
 */
const RETRY_DELAYS_MS = [1000, 3000];
const TRANSIENT_STATUS = new Set([429, 500, 502, 503, 504, 520, 521, 522, 523, 524]);
const TRANSIENT_NET = /ERR_CONNECTION_RESET|ERR_CONNECTION_CLOSED|ERR_CONNECTION_ABORTED|ERR_EMPTY_RESPONSE|ERR_NETWORK_CHANGED|ERR_HTTP2_PROTOCOL_ERROR|ERR_TIMED_OUT|ERR_CONNECTION_TIMED_OUT/;

// Acima disto a resposta é registrada no terminal, para achar painéis lentos.
// Só o servidor e o tempo: a URL tem usuário e senha.
const SLOW_MS = 5000;

async function httpGet(url, opts = {}) {
  const started = Date.now();
  const res = await httpGetRetrying(url, opts);
  const ms = Date.now() - started;
  if (ms >= SLOW_MS) console.log(`[net] resposta lenta: ${hostOf(url)} levou ${(ms / 1000).toFixed(1)} s`);
  return res;
}

async function httpGetRetrying(url, opts) {
  let res;
  for (let attempt = 0; ; attempt++) {
    res = await httpGetOnce(url, opts);
    if (res.ok || !res.transient || attempt >= RETRY_DELAYS_MS.length) break;
    if (res.timedOut && (opts.timeout || 30000) > 30000) break;
    console.log(`[net] falha passageira em ${hostOf(url)}; nova tentativa em ${RETRY_DELAYS_MS[attempt]} ms`);
    await new Promise((r) => setTimeout(r, RETRY_DELAYS_MS[attempt]));
  }
  delete res.transient;
  delete res.timedOut;
  return res;
}

async function httpGetOnce(url, { timeout = 30000, json = false } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  try {
    const res = await net.fetch(url, {
      signal: ctrl.signal,
      redirect: 'follow',
      headers: { 'User-Agent': currentUA, 'Accept': '*/*' }
    });
    if (!res.ok) {
      const extra = res.status === 401 || res.status === 403
        ? ' — usuário, senha ou assinatura recusados pelo servidor'
        : res.status === 404 ? ' — este endereço não existe nesse servidor' : '';
      return {
        ok: false,
        transient: TRANSIENT_STATUS.has(res.status),
        error: `O servidor respondeu ${res.status} ${res.statusText}${extra}.`
      };
    }

    const text = await res.text();
    if (!json) return { ok: true, data: text };
    try {
      return { ok: true, data: JSON.parse(text) };
    } catch {
      return {
        ok: false,
        error: 'O servidor respondeu algo que não é JSON. Verifique o endereço, o usuário e a ' +
               'senha — muitos painéis devolvem uma página de erro em HTML quando o login falha.'
      };
    }
  } catch (err) {
    if (isDnsFailure(err) && await enableDoh()) {
      clearTimeout(timer);
      return httpGetOnce(url, { timeout, json });
    }
    const timedOut = !!(err && err.name === 'AbortError');
    return {
      ok: false,
      transient: timedOut || TRANSIENT_NET.test(String((err && err.message) || err || '')),
      timedOut,
      error: describeNetError(err, url)
    };
  } finally {
    clearTimeout(timer);
  }
}

function isPublicIPv4(address) {
  const octets = address.split('.').map(Number);
  if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b, c] = octets;
  return !(a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0) ||
    (a === 192 && b === 88 && c === 99) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113));
}

function ipv6Groups(address) {
  const halves = address.toLowerCase().split('::');
  if (halves.length > 2) return null;
  const parseHalf = (half) => half ? half.split(':') : [];
  const left = parseHalf(halves[0]);
  const right = parseHalf(halves[1]);
  const expandIPv4 = (groups) => {
    if (!groups.length || !groups[groups.length - 1].includes('.')) return groups;
    const octets = groups.pop().split('.').map(Number);
    if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
    groups.push(((octets[0] << 8) | octets[1]).toString(16), ((octets[2] << 8) | octets[3]).toString(16));
    return groups;
  };
  if (!expandIPv4(left) || !expandIPv4(right)) return null;
  const zeros = 8 - left.length - right.length;
  if ((halves.length === 1 && zeros !== 0) || (halves.length === 2 && zeros < 1)) return null;
  return left.concat(Array(zeros).fill('0'), right).map((part) => {
    if (!/^[\da-f]{1,4}$/.test(part)) return NaN;
    return parseInt(part, 16);
  });
}

function isPublicAddress(address) {
  const version = nodeNet.isIP(address);
  if (version === 4) return isPublicIPv4(address);
  if (version !== 6) return false;
  const groups = ipv6Groups(address);
  if (!groups || groups.some(Number.isNaN)) return false;
  if (groups.slice(0, 5).every((n) => n === 0) && groups[5] === 0xffff) {
    const ipv4 = [groups[6] >> 8, groups[6] & 255, groups[7] >> 8, groups[7] & 255].join('.');
    return isPublicIPv4(ipv4);
  }
  const first = groups[0];
  if ((first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80 ||
      (first & 0xff00) === 0xff00 || (first & 0xe000) !== 0x2000) return false;
  if (groups[0] === 0x2001 && (groups[1] === 0x0db8 || groups[1] === 0x0002)) return false;
  if (groups[0] === 0x2002) return false;
  return true;
}

async function validateEpgUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error('O endereço do guia não é uma URL válida.');
  }
  if (!['http:', 'https:'].includes(url.protocol)) {
    throw new Error('O endereço do guia deve usar HTTP ou HTTPS.');
  }
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (/\.(?:localhost|local|internal|test|invalid|example|home\.arpa)$/.test(host) ||
      host === 'localhost') {
    throw new Error('O endereço do guia não pode apontar para uma rede local.');
  }
  if (nodeNet.isIP(host)) {
    if (!isPublicAddress(host)) throw new Error('O endereço do guia não pode apontar para uma rede local.');
    return { url, address: { address: host, family: nodeNet.isIP(host) } };
  }
  let addresses;
  try {
    addresses = await dns.lookup(host, { all: true, verbatim: true });
  } catch {
    throw new Error('Não foi possível validar o endereço de rede do guia.');
  }
  if (!addresses.length || addresses.some((entry) => !isPublicAddress(entry.address))) {
    throw new Error('O endereço do guia não pode apontar para uma rede local.');
  }
  return { url, address: addresses[0] };
}

// Já descompactado. Um arquivo pequeno pode se expandir até esgotar a memória.
const EPG_MAX_BYTES = 400 * 1024 * 1024;

async function httpGetEpg(value, { timeout = 180000 } = {}) {
  try {
    const { url, address } = await validateEpgUrl(value);
    return await new Promise((resolve) => {
      const request = (url.protocol === 'https:' ? nodeHttps : nodeHttp).request(url, {
        // Ao contrário do Chromium, o Node não pede nem abre respostas compactadas.
        headers: { 'User-Agent': currentUA, 'Accept': '*/*', 'Accept-Encoding': 'gzip, br' },
        // Conecta só no endereço já validado. O Node pede uma lista (all: true)
        // quando pode escolher entre IPv4 e IPv6.
        lookup: (_hostname, options, callback) => (options.all
          ? callback(null, [address])
          : callback(null, address.address, address.family))
      }, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400) {
          res.resume();
          resolve({ ok: false, error: 'O servidor redirecionou o endereço do guia; redirecionamentos não são permitidos.' });
          return;
        }
        if (res.statusCode < 200 || res.statusCode >= 300) {
          res.resume();
          resolve({ ok: false, error: `O servidor respondeu ${res.statusCode} ${res.statusMessage || ''}.` });
          return;
        }
        const encoding = String(res.headers['content-encoding'] || '').trim().toLowerCase();
        const decoder = encoding === 'gzip' || encoding === 'x-gzip' ? zlib.createGunzip()
          : encoding === 'br' ? zlib.createBrotliDecompress() : null;
        const body = decoder ? res.pipe(decoder) : res;
        const fail = (error) => {
          resolve({ ok: false, error });
          request.destroy();
          if (decoder) decoder.destroy();
        };
        const chunks = [];
        let size = 0;
        body.on('data', (chunk) => {
          size += chunk.length;
          if (size > EPG_MAX_BYTES) return fail('O guia de programação é grande demais.');
          chunks.push(chunk);
        });
        body.on('end', () => resolve({ ok: true, data: Buffer.concat(chunks).toString('utf8') }));
        if (decoder) decoder.on('error', () => fail('O servidor enviou um guia compactado inválido ou incompleto.'));
        // Conexão cortada no meio: pipe() não repassa isso ao descompactador.
        res.on('aborted', () => fail('A conexão caiu durante o download do guia.'));
        res.on('error', (err) => fail(String(err.message || err)));
      });
      request.setTimeout(timeout, () => request.destroy(new Error('A conexão com o guia excedeu o tempo limite.')));
      request.on('error', (err) => resolve({ ok: false, error: String(err.message || err) }));
      request.end();
    });
  } catch (err) {
    return { ok: false, error: String(err.message || err) };
  }
}

/* ------------------------------------------------------------------ *
 * Player externo (VLC / mpv)
 *
 * O Chromium não toca .mkv nem áudio AC3/E-AC3 (Dolby) — o vídeo abre mudo ou
 * nem abre. VLC e mpv tocam tudo isso; o app só os chama com a URL e o mesmo
 * User-Agent.
 *
 * O renderer não escolhe o programa: o caminho só muda na janela de seleção do
 * sistema (player:choose) e fica num arquivo próprio, gravado apenas aqui. Ele
 * não pode voltar para a configuração, que o renderer grava e que um backup
 * importado substitui.
 * ------------------------------------------------------------------ */
const externalPlayerFile = () => path.join(app.getPath('userData'), 'external-player.json');

// `path`: o player escolhido ('' = detectar). `ignored`: o da configuração
// antiga que não foi aproveitado, só para avisar o usuário.
let externalPlayer = { path: '', ignored: '' };

async function saveExternalPlayer(value) {
  await writeText(externalPlayerFile(), JSON.stringify(value));
  externalPlayer = value;
}

/** O que uma configuração antiga pode indicar: só VLC ou mpv, num disco local. */
function isLegacyPlayer(file) {
  const names = process.platform === 'win32'
    ? /^(vlc|vlcportable|mpv|mpvnet)\.exe$/i
    : /^(vlc|mpv|org\.videolan\.VLC)$/i;
  return path.isAbsolute(file) && !/^[\\/]{2}/.test(file) && names.test(path.basename(file));
}

async function loadExternalPlayer(saved) {
  try {
    const data = JSON.parse(await readText(externalPlayerFile()));
    externalPlayer = {
      path: typeof data.path === 'string' ? data.path : '',
      ignored: typeof data.ignored === 'string' ? data.ignored : ''
    };
  } catch (err) {
    // Só na primeira abertura com esta proteção. Se o arquivo existir mas não
    // abrir, o player volta a ser detectado: ler a configuração de novo
    // deixaria o renderer escolher o programa.
    if (err.code !== 'ENOENT') {
      console.error('[player] escolha do player ilegível; usando a detecção automática:', err.message);
      return;
    }
    const legacy = String((saved.settings && saved.settings.externalPlayer) || '').trim();
    await saveExternalPlayer(isLegacyPlayer(legacy) ? { path: legacy, ignored: '' } : { path: '', ignored: legacy })
      .catch((e) => console.error('[player] não foi possível gravar a escolha do player:', e.message));
  }
}

/** Abre a janela do sistema para o usuário escolher o programa. */
async function chooseExternalPlayer() {
  const win = process.platform === 'win32';
  const res = await dialog.showOpenDialog(mainWindow, {
    title: 'Selecionar player externo (VLC ou mpv)',
    properties: ['openFile'],
    ...(win ? { filters: [{ name: 'Programas', extensions: ['exe'] }] } : {})
  });
  if (res.canceled || !res.filePaths.length) return { ok: false, canceled: true };
  const file = res.filePaths[0];
  // Um .bat ou .cmd interpretaria o título e o endereço do stream como comandos.
  if (win && !/\.exe$/i.test(file)) return { ok: false, error: 'Selecione um programa (.exe).' };
  const st = await fsp.stat(file).catch(() => null);
  if (!st || !st.isFile()) return { ok: false, error: 'O arquivo selecionado não é um programa.' };
  try {
    await saveExternalPlayer({ path: file, ignored: '' });
    return { ok: true };
  } catch (err) {
    return { ok: false, error: `Não foi possível salvar a escolha: ${err.message || err}` };
  }
}

function externalPlayerCandidates() {
  const list = [];
  if (process.platform === 'win32') {
    const bases = [process.env.ProgramFiles, process.env['ProgramFiles(x86)'],
      process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs')].filter(Boolean);
    for (const base of bases) {
      list.push(path.join(base, 'VideoLAN', 'VLC', 'vlc.exe'));
      list.push(path.join(base, 'mpv', 'mpv.exe'));
    }
    if (process.env.USERPROFILE) list.push(path.join(process.env.USERPROFILE, 'scoop', 'apps', 'mpv', 'current', 'mpv.exe'));
  } else if (process.platform === 'darwin') {
    list.push('/Applications/VLC.app/Contents/MacOS/VLC', '/Applications/mpv.app/Contents/MacOS/mpv',
      '/opt/homebrew/bin/mpv', '/usr/local/bin/mpv');
  } else {
    list.push('/usr/bin/vlc', '/usr/bin/mpv', '/snap/bin/vlc', '/usr/local/bin/mpv', '/var/lib/flatpak/exports/bin/org.videolan.VLC');
  }
  return list;
}

async function findExternalPlayer() {
  const custom = externalPlayer.path;
  if (custom) {
    try { await fsp.access(custom); return { path: custom, custom: true }; } catch {
      return { path: null, custom: true, error: `O player configurado não foi encontrado: ${custom}` };
    }
  }
  for (const p of externalPlayerCandidates()) {
    try { await fsp.access(p); return { path: p, custom: false }; } catch {}
  }
  return { path: null };
}

function externalPlayerName(exe) {
  return /mpv/i.test(path.basename(exe)) ? 'mpv' : /vlc/i.test(path.basename(exe)) ? 'VLC' : path.basename(exe);
}

async function openExternal({ url, title, userAgent, referer } = {}) {
  url = String(url || '').trim();
  if (!/^(https?|rtmp|rtsp|udp|rtp):\/\//i.test(url)) return { ok: false, error: 'Endereço de stream inválido.' };
  const found = await findExternalPlayer();
  if (!found.path) {
    return {
      ok: false,
      error: found.error || 'Nenhum player externo encontrado. Instale o VLC (videolan.org) ou escolha o ' +
        'player em Configurações.'
    };
  }
  const ua = String(userAgent || currentUA);
  const name = externalPlayerName(found.path);
  const args = name === 'mpv'
    ? [`--user-agent=${ua}`, ...(referer ? [`--referrer=${referer}`] : []),
       ...(title ? [`--force-media-title=${title}`] : []), '--', url]
    : [`--http-user-agent=${ua}`, ...(referer ? [`--http-referrer=${referer}`] : []),
       ...(title ? [`--meta-title=${title}`] : []), url];
  return new Promise((resolve) => {
    let child;
    try {
      child = require('child_process').spawn(found.path, args, { detached: true, stdio: 'ignore' });
    } catch (err) {
      resolve({ ok: false, error: `Não foi possível abrir o ${name}: ${err.message || err}` });
      return;
    }
    child.once('error', (err) => resolve({ ok: false, error: `Não foi possível abrir o ${name}: ${err.message || err}` }));
    child.once('spawn', () => { child.unref(); resolve({ ok: true, name }); });
  });
}

/**
 * Descobre o que existe de fato numa URL de stream (ver o handler net:probe).
 * `dnsFallback: true` avisa o player de que o DNS foi trocado agora e que
 * vale tentar tocar de novo.
 */
async function probe(url, retried = false) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 15000);
  try {
    const res = await net.fetch(url, {
      signal: ctrl.signal,
      redirect: 'follow',
      headers: { 'User-Agent': currentUA, 'Accept': '*/*', 'Range': 'bytes=0-8191' }
    });
    const contentType = (res.headers.get('content-type') || '').toLowerCase();
    const head = await readHead(res, 8192);
    const sniff = sniffFormat(head);
    const textual = /text\/|json|mpegurl|mpeg-url|x-scpls/.test(contentType) ||
                    sniff === 'hls' || sniff === 'html';
    const snippet = textual ? head.toString('utf8').slice(0, 6000) : '';
    return { ok: true, status: res.status, contentType, finalUrl: res.url || url, snippet, sniff, dnsFallback: retried };
  } catch (err) {
    if (isDnsFailure(err) && await enableDoh()) {
      clearTimeout(timer);
      return probe(url, true);
    }
    return { ok: false, error: describeNetError(err, url) };
  } finally {
    clearTimeout(timer);
  }
}

/* ------------------------------------------------------------------ *
 * IPC
 * ------------------------------------------------------------------ */
function registerIpc() {
  ipcMain.handle('dialog:pickM3U', async () => {
    const res = await dialog.showOpenDialog(mainWindow, {
      title: 'Selecionar lista IPTV',
      properties: ['openFile'],
      filters: [
        { name: 'Listas IPTV', extensions: ['m3u', 'm3u8', 'txt'] },
        { name: 'Todos os arquivos', extensions: ['*'] }
      ]
    });
    if (res.canceled || !res.filePaths.length) return { ok: false, canceled: true };
    const file = res.filePaths[0];
    try {
      const data = await fsp.readFile(file, 'utf8');
      await approveFiles([file]);
      return { ok: true, data, path: file, name: path.basename(file) };
    } catch (err) {
      return { ok: false, error: String(err.message || err) };
    }
  });

  // Enviado pelo preload, não pela página: o caminho vem de um File real,
  // arrastado pelo usuário (webUtils.getPathForFile).
  ipcMain.on('fs:approveDropped', (_e, filePath) => {
    if (typeof filePath === 'string' && LIST_EXT.test(filePath)) approveFiles([filePath]);
  });

  ipcMain.handle('fs:readFile', async (_e, filePath) => {
    if (typeof filePath !== 'string' || !approvedFiles.has(fileId(filePath))) {
      return { ok: false, error: 'Este arquivo ainda não foi autorizado. Adicione a lista de novo em Fontes.' };
    }
    try {
      const data = await fsp.readFile(filePath, 'utf8');
      return { ok: true, data, name: path.basename(filePath) };
    } catch (err) {
      return { ok: false, error: String(err.message || err) };
    }
  });

  ipcMain.handle('net:get', async (_e, url, opts) => httpGet(url, opts || {}));
  ipcMain.handle('net:getEpg', async (_e, url, opts) => httpGetEpg(url, opts || {}));
  ipcMain.handle('net:getJson', async (_e, url) => httpGet(url, { json: true }));

  /**
   * Descobre o que existe de fato numa URL de stream: status, content-type e
   * a URL final após redirecionamentos. Muitas listas trazem links sem
   * extensão, e vários painéis respondem com uma página HTML de erro em vez
   * de um código HTTP — sem isso o player só conseguiria dizer
   * "formato não suportado".
   */
  ipcMain.handle('net:probe', async (_e, url) => probe(url));

  ipcMain.handle('player:external', async (_e, opts) => openExternal(opts || {}));
  ipcMain.handle('player:detectExternal', async () => {
    const found = await findExternalPlayer();
    const notice = externalPlayer.ignored
      ? `Por segurança, escolha de novo o player que você usava: ${externalPlayer.ignored}` : '';
    return found.path ? { ok: true, path: found.path, name: externalPlayerName(found.path), custom: found.custom, notice }
      : { ok: false, custom: !!found.custom, error: found.error || '', notice };
  });
  // Nenhum dos dois recebe dados do renderer.
  ipcMain.handle('player:choose', () => chooseExternalPlayer());
  ipcMain.handle('player:reset', async () => {
    try {
      await saveExternalPlayer({ path: '', ignored: '' });
      return { ok: true };
    } catch (err) {
      return { ok: false, error: `Não foi possível salvar a escolha: ${err.message || err}` };
    }
  });

  ipcMain.handle('store:read', async () => readStore());
  ipcMain.handle('store:write', async (_e, data) => { await writeStore(data); return { ok: true }; });
  ipcMain.handle('store:status', () => storeStatus);

  /** Salva uma cópia da configuração onde o usuário escolher. */
  ipcMain.handle('store:export', async () => {
    await writeQueue;
    const res = await dialog.showSaveDialog(mainWindow, {
      title: 'Exportar listas e configurações',
      defaultPath: path.join(app.getPath('documents'), `bishoptv-backup-${stamp().slice(0, 10)}.json`),
      filters: [{ name: 'Backup do BishopTV', extensions: ['json'] }]
    });
    if (res.canceled || !res.filePath) return { ok: false, canceled: true };
    try {
      // Sem cifragem, para poder ser importado em outro computador.
      await fsp.writeFile(res.filePath, JSON.stringify(await readJson(storePath()), null, 2), { mode: 0o600 });
      return { ok: true, path: res.filePath };
    } catch (err) {
      return { ok: false, error: String(err.message || err) };
    }
  });

  /**
   * Troca a configuração atual pela de um backup. A atual vai antes para
   * backups/, então importar o arquivo errado também tem volta.
   */
  ipcMain.handle('store:import', async () => {
    await fsp.mkdir(backupDir(), { recursive: true }).catch(() => {});
    const res = await dialog.showOpenDialog(mainWindow, {
      title: 'Importar listas e configurações',
      defaultPath: backupDir(),
      properties: ['openFile'],
      filters: [{ name: 'Backup do BishopTV', extensions: ['json', 'bak', 'txt'] }, { name: 'Todos os arquivos', extensions: ['*'] }]
    });
    if (res.canceled || !res.filePaths.length) return { ok: false, canceled: true };
    let data;
    try {
      data = await readJson(res.filePaths[0]);
    } catch (err) {
      return { ok: false, error: `Este arquivo não é um backup válido (${err.message}).` };
    }
    if (!Array.isArray(data.sources)) {
      return { ok: false, error: 'Este arquivo não é um backup do BishopTV: não há listas nele.' };
    }
    const sourceIds = new Set();
    const validSources = data.sources.every((source) => {
      if (!source || typeof source !== 'object' || Array.isArray(source) ||
          !['file', 'url', 'xtream'].includes(source.type) ||
          typeof source.id !== 'string' || !/^[a-z0-9_-]{1,64}$/i.test(source.id) ||
          sourceIds.has(source.id)) return false;
      sourceIds.add(source.id);
      return true;
    });
    if (!validSources) {
      return { ok: false, error: 'Este backup contém fontes inválidas ou identificadores duplicados.' };
    }
    await writeQueue;
    await fsp.copyFile(storePath(), path.join(backupDir(), `store-antes-de-importar-${stamp()}.json`)).catch(() => {});
    await writeStore(data);
    // Só listas em discos locais: abrir um caminho de rede vindo de um backup
    // de terceiros enviaria as credenciais do Windows àquele servidor.
    await approveFiles(data.sources
      .filter((s) => s.type === 'file' && typeof s.path === 'string' && LIST_EXT.test(s.path) && !/^[\\/]{2}/.test(s.path))
      .map((s) => s.path));
    return { ok: true, sources: data.sources.length };
  });

  ipcMain.handle('store:openBackups', async () => {
    await fsp.mkdir(backupDir(), { recursive: true }).catch(() => {});
    const err = await shell.openPath(backupDir());
    return err ? { ok: false, error: err } : { ok: true };
  });

  ipcMain.handle('cache:write', async (_e, key, payload) => {
    try {
      await writeText(cacheFile(key), JSON.stringify(payload));
      return { ok: true };
    } catch (err) {
      return { ok: false, error: String(err.message || err) };
    }
  });

  ipcMain.handle('cache:read', async (_e, key) => {
    try {
      return { ok: true, data: JSON.parse(await readText(cacheFile(key))) };
    } catch {
      return { ok: false };
    }
  });

  ipcMain.handle('cache:clear', async () => {
    try {
      await fsp.rm(cacheDir(), { recursive: true, force: true });
      await ensureCacheDir();
      return { ok: true };
    } catch (err) {
      return { ok: false, error: String(err.message || err) };
    }
  });

  ipcMain.handle('config:setUserAgent', (_e, ua) => {
    currentUA = (ua && String(ua).trim()) || DEFAULT_UA;
    return { ok: true, ua: currentUA };
  });

  ipcMain.handle('window:action', (_e, action) => {
    if (!mainWindow) return { ok: false };
    switch (action) {
      case 'minimize': mainWindow.minimize(); break;
      case 'maximize':
        if (mainWindow.isMaximized()) mainWindow.unmaximize();
        else mainWindow.maximize();
        break;
      case 'close': mainWindow.close(); break;
      case 'fullscreen': mainWindow.setFullScreen(!mainWindow.isFullScreen()); break;
      case 'exit-fullscreen': mainWindow.setFullScreen(false); break;
    }
    if (!mainWindow || mainWindow.isDestroyed()) return { ok: true };
    return { ok: true, maximized: mainWindow.isMaximized(), fullscreen: mainWindow.isFullScreen() };
  });

  ipcMain.handle('power:keepAwake', (_e, on) => {
    if (on && psbId === null) {
      psbId = powerSaveBlocker.start('prevent-display-sleep');
    } else if (!on && psbId !== null) {
      powerSaveBlocker.stop(psbId);
      psbId = null;
    }
    return { ok: true };
  });

  ipcMain.handle('app:info', () => ({
    version: app.getVersion(),
    userData: app.getPath('userData'),
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    node: process.versions.node
  }));

  ipcMain.handle('shell:openExternal', (_e, url) => ({ ok: openInBrowser(url) }));
  ipcMain.handle('clipboard:writeText', async (_e, text) => {
    await clipboard.writeText(String(text || ''));
    return true;
  });
}

/* ------------------------------------------------------------------ *
 * Bootstrap
 * ------------------------------------------------------------------ */
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
app.commandLine.appendSwitch('disable-features', 'OutOfBlinkCors,BlockInsecurePrivateNetworkRequests');

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.whenReady().then(async () => {
    await ensureCacheDir().catch(() => {});
    await migrateLegacyStore();
    const wasSealed = await isFileSealed(storePath()).catch(() => false);
    const saved = await readStore();
    await dailyBackup();
    await sealLegacyFiles(saved, wasSealed);
    await loadApprovedFiles(saved);
    await loadExternalPlayer(saved);
    if (saved && saved.settings && saved.settings.userAgent) currentUA = saved.settings.userAgent;
    // A rede já precisou do DNS alternativo antes: liga desde o início, para
    // que listas em cache e streams abram sem esperar uma falha primeiro.
    if (saved && saved.settings && saved.settings.dnsFallback) await enableDoh();
    installRequestHooks();
    denyPermissions();
    registerIpc();
    createWindow();
    // Depois de a lista ativa abrir, para não disputar disco e memória com ela.
    setTimeout(() => sealLegacyCache(wasSealed), 15000);

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
}
