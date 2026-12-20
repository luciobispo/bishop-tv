'use strict';

/* ------------------------------------------------------------------ *
 * Validações e cifragem usadas pelo processo main.
 *
 * O que vem do renderer (chaves, caminhos, URLs) é tratado como não
 * confiável: ele exibe nomes, capas e textos vindos das listas.
 * ------------------------------------------------------------------ */
const { safeStorage } = require('electron');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');

/** Devolve a URL normalizada só se for http(s); senão, null. */
function webUrl(value) {
  try {
    const url = new URL(String(value));
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : null;
  } catch {
    return null;
  }
}

/**
 * Chaves do cache de listas: sempre "src-<id>…" (ver Lib.cacheKey). Sem
 * pontos nem barras, a chave não consegue sair de lists-cache/.
 */
function isCacheKey(key) {
  return typeof key === 'string' && /^src-[a-z0-9_-]{1,150}$/i.test(key);
}

/* ------------------------------------------------------------------ *
 * Cifragem em repouso
 *
 * A configuração e o cache trazem usuário e senha — inclusive dentro das
 * URLs dos streams Xtream (/live/usuario/senha/…) em favoritos e histórico.
 * Por isso o arquivo inteiro é cifrado, com a chave guardada pelo sistema
 * (DPAPI no Windows, Keychain no macOS, libsecret/kwallet no Linux).
 *
 * O cabeçalho não é JSON de propósito: uma versão antiga do app trata o
 * arquivo como ilegível e o guarda em backups/, em vez de lê-lo como uma
 * configuração vazia e gravar por cima.
 * ------------------------------------------------------------------ */
const MAGIC = Buffer.from('BISHOPTV-ENC1\n', 'latin1');

// Textos grandes (o cache passa de 190 MB numa lista) são cifrados em pedaços:
// de uma vez só, as cópias intermediárias passariam de 2 GB de memória. Depois
// do cabeçalho vem, para cada pedaço, o tamanho (uint32) e o conteúdo cifrado.
const MAGIC_PARTS = Buffer.from('BISHOPTV-ENC2\n', 'latin1');
const PART = 4 * 1024 * 1024;

let available = null;
function canSeal() {
  if (!available) {
    available = (async () => {
      // "basic_text" usa uma senha fixa, conhecida: não protege nada. É o caso
      // do container, que não tem chaveiro; lá vale a permissão do arquivo.
      const ok = await safeStorage.isAsyncEncryptionAvailable().catch(() => false) &&
        !(process.platform === 'linux' && safeStorage.getSelectedStorageBackend() === 'basic_text');
      if (!ok) console.warn('[seguranca] sem chaveiro do sistema: os dados serão gravados sem cifragem');
      return ok;
    })();
  }
  return available;
}

const hasMagic = (buf, magic) => buf.length > magic.length && buf.subarray(0, magic.length).equals(magic);
const isSealed = (buf) => hasMagic(buf, MAGIC) || hasMagic(buf, MAGIC_PARTS);

function* splitText(text) {
  for (let i = 0; i < text.length;) {
    let end = Math.min(i + PART, text.length);
    // Um emoji ocupa duas posições e não pode ser cortado ao meio.
    if (end < text.length && (text.charCodeAt(end - 1) & 0xfc00) === 0xd800) end--;
    yield text.slice(i, end);
    i = end;
  }
}

async function* sealParts(parts) {
  yield MAGIC_PARTS;
  for await (const part of parts) {
    const data = await safeStorage.encryptStringAsync(part);
    const size = Buffer.alloc(4);
    size.writeUInt32LE(data.length);
    yield size;
    yield data;
  }
}

async function unsealParts(buf) {
  const out = [];
  for (let i = MAGIC_PARTS.length; i < buf.length;) {
    const end = i + 4 + buf.readUInt32LE(i);
    if (end > buf.length) throw new Error('arquivo incompleto');
    out.push((await safeStorage.decryptStringAsync(buf.subarray(i + 4, end))).result);
    i = end;
  }
  return out.join('');
}

/** Cifra o texto. Sem chaveiro no sistema, devolve o texto puro. */
async function seal(text) {
  if (!(await canSeal())) return Buffer.from(text, 'utf8');
  return Buffer.concat([MAGIC, await safeStorage.encryptStringAsync(text)]);
}

/** Lê o que seal() gerou e também os arquivos em texto puro de versões antigas. */
async function unseal(buf) {
  if (!isSealed(buf)) return buf.toString('utf8');
  try {
    if (hasMagic(buf, MAGIC_PARTS)) return await unsealParts(buf);
    return (await safeStorage.decryptStringAsync(buf.subarray(MAGIC.length))).result;
  } catch {
    const err = new Error('o arquivo foi cifrado por outro usuário ou computador');
    err.code = 'EDECRYPT';
    throw err;
  }
}

const readText = async (file) => unseal(await fsp.readFile(file));

// Nome único: duas gravações do mesmo arquivo não disputam o temporário.
let tmpSeq = 0;
const tmpFor = (file) => `${file}.${++tmpSeq}.tmp`;

/**
 * No Windows a troca falha enquanto outro processo (antivírus, indexador) ou
 * uma leitura do próprio app estiver com o arquivo aberto: tenta de novo.
 */
async function replaceFile(tmp, file) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fsp.rename(tmp, file);
    } catch (err) {
      if (attempt >= 8 || !['EPERM', 'EACCES', 'EBUSY'].includes(err.code)) {
        await fsp.unlink(tmp).catch(() => {});
        throw err;
      }
      await new Promise((r) => setTimeout(r, 25 * (attempt + 1)));
    }
  }
}

const writing = new Map();

/**
 * Grava por arquivo temporário: uma queda no meio não corta o original.
 * Gravações do mesmo arquivo entram em fila; vale a última pedida.
 */
function writeText(file, text) {
  return enqueue(file, async () => {
    const tmp = tmpFor(file);
    await fsp.mkdir(path.dirname(file), { recursive: true });
    const data = text.length > PART && await canSeal() ? sealParts(splitText(text)) : await seal(text);
    await fsp.writeFile(tmp, data, { mode: 0o600 });
    await replaceFile(tmp, file);
  });
}

function enqueue(file, job) {
  const prev = writing.get(file) || Promise.resolve();
  const next = prev.catch(() => {}).then(job);
  writing.set(file, next);
  const done = () => { if (writing.get(file) === next) writing.delete(file); };
  next.then(done, done);
  return next;
}

async function isFileSealed(file) {
  const fh = await fsp.open(file, 'r');
  try {
    const head = Buffer.alloc(MAGIC.length + 1);
    const { bytesRead } = await fh.read(head, 0, head.length, 0);
    return isSealed(head.subarray(0, bytesRead));
  } finally {
    await fh.close();
  }
}

/**
 * Cifra um arquivo que ainda está em texto puro. Só troca o original depois de
 * conferir que a versão cifrada volta idêntica, e mantém a data dele (é ela
 * que ordena os backups). `verify: false` dispensa a conferência e nunca põe o
 * arquivo inteiro na memória: serve para o cache, que pode ser baixado de novo. Entra na mesma fila de writeText: cifrar em segundo
 * plano não pode repor o conteúdo antigo por cima de uma gravação nova.
 */
function sealFile(file, { verify = true } = {}) {
  return enqueue(file, () => sealFileNow(file, verify));
}

async function sealFileNow(file, verify) {
  if (!(await canSeal()) || await isFileSealed(file)) return false;
  let sealed;
  if (verify) {
    const text = await fsp.readFile(file, 'utf8');
    sealed = await seal(text);
    if (await unseal(sealed) !== text) throw new Error('a conferência da cifragem falhou');
  } else {
    sealed = sealParts(fs.createReadStream(file, { encoding: 'utf8', highWaterMark: PART }));
  }
  const { atime, mtime } = await fsp.stat(file);
  const tmp = tmpFor(file);
  await fsp.writeFile(tmp, sealed, { mode: 0o600 });
  await fsp.utimes(tmp, atime, mtime);
  await replaceFile(tmp, file);
  return true;
}

module.exports = { webUrl, isCacheKey, canSeal, readText, writeText, isFileSealed, sealFile };
