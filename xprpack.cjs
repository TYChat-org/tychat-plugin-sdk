#!/usr/bin/env node
'use strict';

/**
 * xprpack —— 把插件目录打成 .xprplugin 单文件（格式见 docs/xprplugin-format.md）。
 *
 * 用法：
 *   node xprpack.cjs <插件目录> [-o out.xprplugin]
 *   node xprpack.cjs --info <file.xprplugin>
 *
 * 零依赖：只用 node 内置 fs / path / zlib / crypto。
 */

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');

const MAGIC = Buffer.from('XPRPLUG\0', 'ascii');
const ARCHIVE_MAGIC = Buffer.from('XARCH1\0\0', 'ascii');
const HEADER_SIZE = 384;
const FORMAT_VERSION = 1;
const ARCHIVE_VERSION = 1;

// 与 docs/xprplugin-format.md 的输入上限一致（打包器不得产出超限的包）
const MAX_PAYLOAD_BYTES = 256 * 1024 * 1024;
const MAX_ARCHIVE_BYTES = 256 * 1024 * 1024;
const MAX_FILE_COUNT = 20000;
const MAX_SINGLE_FILE_BYTES = 128 * 1024 * 1024;

const OFF = {
  magic: 0,
  formatVersion: 8,
  headerSize: 12,
  flags: 16,
  archiveSize: 20,
  payloadOffset: 24,
  payloadSize: 28,
  payloadSha256: 36,
  archiveVersion: 68,
  pluginId: 72,
  pluginName: 136,
  pluginVersion: 200,
  manifestSha256: 232,
  fileCount: 264,
  headerCrc32: 268,
  reserved: 272,
};

// ---------------------------------------------------------------------------
// 工具
// ---------------------------------------------------------------------------

let crcTable = null;

function crc32(buf, start = 0, end = buf.length) {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[i] = c >>> 0;
    }
  }
  let c = 0xffffffff;
  for (let i = start; i < end; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest();
}

// ---------------------------------------------------------------------------
// payload 加密（AES-256-CBC）
//
// 说明：这是「混淆级」保护——密钥内置于程序里，目的是让 .xprplugin 不能被
// 普通压缩软件/文本工具直接打开看内容，而不是对抗逆向。格式见
// docs/xprplugin-format.md。
// ---------------------------------------------------------------------------

const KEY_PHRASE = 'TYChat/XPRPLUG/v1/7f3a9c2e5b1d4f80';
const AES_KEY = crypto.createHash('sha256').update(KEY_PHRASE, 'utf8').digest();
const IV_LEN = 16;

/** 加密：返回 IV(16) + AES-256-CBC(PKCS7) 密文 */
function encryptPayload(plain) {
  const iv = crypto.randomBytes(IV_LEN);
  const cipher = crypto.createCipheriv('aes-256-cbc', AES_KEY, iv);
  return Buffer.concat([iv, cipher.update(plain), cipher.final()]);
}

function decryptPayload(payload) {
  if (payload.length < IV_LEN + 16) throw new Error('加密 payload 太短');
  const iv = payload.subarray(0, IV_LEN);
  const body = payload.subarray(IV_LEN);
  const decipher = crypto.createDecipheriv('aes-256-cbc', AES_KEY, iv);
  return Buffer.concat([decipher.update(body), decipher.final()]);
}

function fail(msg) {
  const err = new Error(msg);
  err.userError = true;
  throw err;
}

const RESERVED_DEVICE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

/** 单段路径校验：空段/点段、Windows 尾随点或空格、非法字符、保留设备名 */
function isValidPathSegment(seg) {
  if (!seg || seg === '.' || seg === '..') return false;
  if (seg.endsWith('.') || seg.endsWith(' ')) return false;
  if (/[<>:"|?*\u0000-\u001f]/.test(seg)) return false;
  const base = seg.split('.')[0].replace(/[ .]+$/g, '');
  if (RESERVED_DEVICE.test(base)) return false;
  return true;
}

/** 相对路径校验（与 C++ / C# 读取方共用规则；大小写折叠去重由调用方按 key 完成） */
function validateRelPath(p) {
  if (!p || Buffer.byteLength(p, 'utf8') > 1024) fail(`路径为空或过长：${p}`);
  if (typeof p.isWellFormed === 'function' && !p.isWellFormed()) fail(`路径不是合法 UTF-8：${p}`);
  if (p.startsWith('/') || p.includes('\\') || p.includes(':')) fail(`路径非法：${p}`);
  for (const seg of p.split('/')) {
    if (!isValidPathSegment(seg)) fail(`路径含非法段：${p}`);
  }
}

function isValidId(id) {
  return typeof id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(id);
}

// ---------------------------------------------------------------------------
// 打包
// ---------------------------------------------------------------------------

function collectFiles(root) {
  /** @type {{rel:string, abs:string, data:Buffer}[]} */
  const out = [];

  const walk = (dir, relBase) => {
    const names = fs.readdirSync(dir).sort();
    for (const name of names) {
      // 跳过隐藏文件/目录（.git、.backups …）和运行期数据 settings\
      if (name.startsWith('.')) continue;
      if (relBase === '' && name === 'settings') continue;

      const abs = path.join(dir, name);
      const rel = relBase ? `${relBase}/${name}` : name;
      const st = fs.lstatSync(abs);

      if (st.isSymbolicLink()) {
        fail(`不支持符号链接：${rel}`);
      } else if (st.isDirectory()) {
        walk(abs, rel);
      } else if (st.isFile()) {
        validateRelPath(rel);
        if (st.size > MAX_SINGLE_FILE_BYTES) fail(`单个文件超过上限（128 MiB）：${rel}`);
        if (out.length >= MAX_FILE_COUNT) fail(`文件数超过上限（${MAX_FILE_COUNT}）`);
        out.push({ rel, abs, data: fs.readFileSync(abs) });
      }
    }
  };

  walk(root, '');
  return out;
}

function buildArchive(files) {
  const parts = [];
  parts.push(ARCHIVE_MAGIC);
  const count = Buffer.alloc(4);
  count.writeUInt32LE(files.length, 0);
  parts.push(count);

  for (const f of files) {
    const pathBuf = Buffer.from(f.rel, 'utf8');
    if (pathBuf.length > 1024) fail(`路径过长：${f.rel}`);

    const len = Buffer.alloc(2);
    len.writeUInt16LE(pathBuf.length, 0);
    parts.push(len, pathBuf);

    const size = Buffer.alloc(4);
    size.writeUInt32LE(f.data.length, 0);
    parts.push(size, f.data);
  }

  return Buffer.concat(parts);
}

/**
 * 把插件目录打成 .xprplugin。
 * @param {string} dir
 * @param {{out?: string}} [opts]
 * @returns {{out:string, id:string, name:string, version:string, fileCount:number, bytes:number}}
 */
function pack(dir, opts = {}) {
  const root = path.resolve(dir);
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) fail(`不是目录：${root}`);

  // 清单：客户端插件用 plugin.json；服务端插件用 server-plugin.json（二选一）
  const clientManifest = path.join(root, 'plugin.json');
  const serverManifest = path.join(root, 'server-plugin.json');
  let manifestPath = '';
  let manifestFile = '';
  let isServer = false;
  if (fs.existsSync(clientManifest)) {
    manifestPath = clientManifest;
    manifestFile = 'plugin.json';
  } else if (fs.existsSync(serverManifest)) {
    manifestPath = serverManifest;
    manifestFile = 'server-plugin.json';
    isServer = true;
  } else {
    fail(`缺少 plugin.json 或 server-plugin.json：${root}`);
  }

  const manifestBuf = fs.readFileSync(manifestPath);
  let manifest;
  try {
    manifest = JSON.parse(manifestBuf.toString('utf8'));
  } catch (e) {
    fail(`${manifestFile} 不是合法 JSON：${e.message}`);
  }

  const id = String(manifest.id || '').trim();
  const name = String(manifest.name || '').trim();
  const version = String(manifest.version || '').trim();
  if (!isValidId(id)) fail(`${manifestFile} 的 id 非法：${JSON.stringify(id)}`);
  if (!name) fail(`${manifestFile} 缺少 name`);
  for (const [k, v, max] of [
    ['pluginId', Buffer.byteLength(id, 'utf8'), 64],
    ['pluginName', Buffer.byteLength(name, 'utf8'), 64],
    ['pluginVersion', Buffer.byteLength(version, 'utf8'), 32],
  ]) {
    if (v > max) fail(`${k} 超过 ${max} 字节：${v}`);
  }

  const files = collectFiles(root);
  if (!files.some((f) => f.rel === manifestFile)) fail(`归档缺少 ${manifestFile}`);

  // 校验重名与目录冲突：按大小写折叠（不区分大小写）比较，
  // 避免 Windows 上 plugin.json / PLUGIN.JSON 被当成两个条目
  const relKeys = new Map();
  for (const f of files) {
    const key = f.rel.toLowerCase();
    if (relKeys.has(key)) fail(`路径重复（大小写不敏感）：${f.rel}`);
    relKeys.set(key, f.rel);
  }
  for (const f of files) {
    const segs = f.rel.split('/');
    for (let i = 1; i < segs.length; i++) {
      if (relKeys.has(segs.slice(0, i).join('/').toLowerCase())) fail(`路径冲突：${f.rel}`);
    }
  }

  const archive = buildArchive(files);
  if (archive.length > MAX_ARCHIVE_BYTES) {
    fail(`归档超过上限（${MAX_ARCHIVE_BYTES / 1024 / 1024} MiB）：${archive.length}`);
  }

  const compressed = zlib.deflateSync(archive, { level: 9 });
  const encrypted = opts.encrypt !== false; // 默认加密；--no-encrypt 可打旧式明文包
  const payload = encrypted ? encryptPayload(compressed) : compressed;
  if (payload.length > MAX_PAYLOAD_BYTES) {
    fail(`payload 超过上限（${MAX_PAYLOAD_BYTES / 1024 / 1024} MiB）：${payload.length}`);
  }
  const header = Buffer.alloc(HEADER_SIZE);

  MAGIC.copy(header, OFF.magic);
  header.writeUInt32LE(FORMAT_VERSION, OFF.formatVersion);
  header.writeUInt32LE(HEADER_SIZE, OFF.headerSize);
  // flags：bit0 服务端插件；bit1 payload 加密（AES-256-CBC）
  header.writeUInt32LE((isServer ? 1 : 0) | (encrypted ? 2 : 0), OFF.flags);
  header.writeUInt32LE(archive.length, OFF.archiveSize);
  header.writeUInt32LE(HEADER_SIZE, OFF.payloadOffset);
  header.writeBigUInt64LE(BigInt(payload.length), OFF.payloadSize);
  sha256(payload).copy(header, OFF.payloadSha256);
  header.writeUInt32LE(ARCHIVE_VERSION, OFF.archiveVersion);

  header.write(id, OFF.pluginId, 64, 'utf8');
  header.write(name, OFF.pluginName, 64, 'utf8');
  header.write(version, OFF.pluginVersion, 32, 'utf8');
  sha256(manifestBuf).copy(header, OFF.manifestSha256);
  header.writeUInt32LE(files.length, OFF.fileCount);

  // CRC 覆盖 0..267（到 headerCrc32 之前）
  header.writeUInt32LE(crc32(header, 0, OFF.headerCrc32), OFF.headerCrc32);

  const outPath = path.resolve(opts.out || `${root}.xprplugin`);
  const tmpPath = `${outPath}.tmp`;
  fs.writeFileSync(tmpPath, Buffer.concat([header, payload]));
  fs.renameSync(tmpPath, outPath);

  return {
    out: outPath,
    id,
    name,
    version,
    kind: isServer ? 'server' : 'client',
    encrypted,
    fileCount: files.length,
    bytes: HEADER_SIZE + payload.length,
  };
}

// ---------------------------------------------------------------------------
// 读取（--info）
// ---------------------------------------------------------------------------

function readCString(buf, offset, size) {
  const slice = buf.subarray(offset, offset + size);
  const nul = slice.indexOf(0);
  return slice.subarray(0, nul < 0 ? slice.length : nul).toString('utf8');
}

/**
 * 读并校验一个 .xprplugin 的头部（不做完整解包）。
 * @param {string} file
 */
function readHeader(file) {
  const full = fs.readFileSync(file);
  if (full.length < HEADER_SIZE) fail(`文件太小（${full.length} < ${HEADER_SIZE}）`);

  const h = full.subarray(0, HEADER_SIZE);
  if (!h.subarray(0, 8).equals(MAGIC)) fail('不是 .xprplugin 文件（magic 不符）');
  if (h.readUInt32LE(OFF.formatVersion) !== FORMAT_VERSION) {
    fail(`不支持的格式版本：${h.readUInt32LE(OFF.formatVersion)}`);
  }
  if (h.readUInt32LE(OFF.headerSize) !== HEADER_SIZE) fail('headerSize 不是 384');
  if (h.readUInt32LE(OFF.payloadOffset) !== HEADER_SIZE) fail('payloadOffset 不是 384');

  const wanted = h.readUInt32LE(OFF.headerCrc32);
  const actual = crc32(h, 0, OFF.headerCrc32);
  if (wanted !== actual) fail(`头部 CRC-32 不匹配（期望 ${wanted.toString(16)}，实际 ${actual.toString(16)}）`);

  const payloadOffset = h.readUInt32LE(OFF.payloadOffset);
  const payloadSize = Number(h.readBigUInt64LE(OFF.payloadSize));
  if (payloadSize > MAX_PAYLOAD_BYTES) {
    fail(`payloadSize 超过上限（${MAX_PAYLOAD_BYTES / 1024 / 1024} MiB）：${payloadSize}`);
  }
  if (payloadOffset + payloadSize > full.length) fail('payload 越界');
  const archiveSize = h.readUInt32LE(OFF.archiveSize);
  if (archiveSize > MAX_ARCHIVE_BYTES) {
    fail(`archiveSize 超过上限（${MAX_ARCHIVE_BYTES / 1024 / 1024} MiB）：${archiveSize}`);
  }
  const fileCount = h.readUInt32LE(OFF.fileCount);
  if (fileCount > MAX_FILE_COUNT) fail(`fileCount 超过上限（${MAX_FILE_COUNT}）：${fileCount}`);

  const payload = full.subarray(payloadOffset, payloadOffset + payloadSize);
  if (!sha256(payload).equals(h.subarray(OFF.payloadSha256, OFF.payloadSha256 + 32))) {
    fail('payload SHA-256 不匹配');
  }

  return {
    file,
    formatVersion: FORMAT_VERSION,
    kind: (h.readUInt32LE(OFF.flags) & 1) ? 'server' : 'client',
    encrypted: (h.readUInt32LE(OFF.flags) & 2) !== 0,
    archiveSize,
    payloadSize,
    fileCount,
    id: readCString(h, OFF.pluginId, 64),
    name: readCString(h, OFF.pluginName, 64),
    version: readCString(h, OFF.pluginVersion, 32),
    manifestSha256: h.subarray(OFF.manifestSha256, OFF.manifestSha256 + 32).toString('hex'),
    payloadSha256: h.subarray(OFF.payloadSha256, OFF.payloadSha256 + 32).toString('hex'),
  };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

let VERSION = '1.0.0';
try {
  VERSION = require('./package.json').version || VERSION;
} catch {
  /* 单独拷贝本文件运行时忽略 */
}

const HELP = `
xprpack ${VERSION} —— TYChat .xprplugin 插件包打包工具（零依赖）

用法：
  node xprpack.cjs <插件目录> [-o <输出文件>] [--no-encrypt]
      把插件目录打成 .xprplugin 单文件包
  node xprpack.cjs <插件目录> --watch [-o <输出文件>] [--no-encrypt]
      监视插件目录，改动后自动重新打包（Ctrl+C 退出）
  node xprpack.cjs --info <文件.xprplugin>
      查看一个包的头信息（并校验头部 CRC 与 payload 哈希）
  node xprpack.cjs --help | -h
      显示本帮助
  node xprpack.cjs --version | -v
      显示版本

选项：
  -o, --out <文件>    输出文件路径；默认 <插件目录>.xprplugin（与目录同级）
      --no-encrypt    不加密 payload（输出旧式明文包，兼容老读取方）
                      默认加密：AES-256-CBC，属于混淆级保护
  -w, --watch         监视插件目录，改动后自动重新打包（开发者模式，Ctrl+C 退出）
  -h, --help          显示本帮助（退出码 0）
  -v, --version       显示版本（退出码 0）

插件类型（按清单自动识别）：
  plugin.json          客户端插件  → 安装到  <TYChat>\\ExPlugin\\<id>\\
  server-plugin.json   服务端插件  → 安装到  <TYChat>\\ExPlugin\\hub\\ServerExPlugin\\<id>\\
  （两样都有时以 plugin.json 为准；都没有则报错）

打包规则：
  - 跳过以 '.' 开头的文件/目录（如 .git）与根目录的 settings\\（运行期数据）
  - 头部记录 id / 名称 / 版本 / 文件数，以及 payload 与清单的 SHA-256、头部 CRC-32
  - 打包后的 .xprplugin 用 TYChat-OfficialPlugins-Setup.exe 导入插件库，再安装到客户端或服务端
  - 多个 .xprplugin 可打成 .zipx 插件集合（由安装管理器的「导出 .zipx 集合…」完成）

示例：
  node xprpack.cjs ..\\plugins\\PingPong
  node xprpack.cjs D:\\dev\\MyPlugin -o D:\\release\\MyPlugin.xprplugin
  node xprpack.cjs D:\\dev\\OldPlugin --no-encrypt
  node xprpack.cjs D:\\dev\\MyPlugin --watch
  node xprpack.cjs --info D:\\release\\MyPlugin.xprplugin

退出码：
  0  成功
  1  参数错误、打包失败或校验失败（错误信息输出到 stderr）
`;

function printHelp(stream) {
  stream.write(HELP + '\n');
}

function parseArgs(argv) {
  const o = { out: '', encrypt: true, info: '', help: false, version: false, watch: false };
  const positional = [];

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];

    if (a === '-h' || a === '--help') { o.help = true; continue; }
    if (a === '-v' || a === '--version') { o.version = true; continue; }
    if (a === '--no-encrypt') { o.encrypt = false; continue; }
    if (a === '-w' || a === '--watch') { o.watch = true; continue; }

    if (a === '--info') {
      if (i + 1 >= argv.length) fail('--info 需要一个 .xprplugin 文件参数：--info <文件.xprplugin>');
      o.info = argv[++i];
      continue;
    }
    if (a.startsWith('--info=')) {
      o.info = a.slice(7);
      if (!o.info) fail('--info= 需要一个 .xprplugin 文件参数：--info=<文件.xprplugin>');
      continue;
    }

    if (a === '-o' || a === '--out') {
      if (i + 1 >= argv.length) fail(`${a} 需要一个输出文件路径：${a} <文件.xprplugin>`);
      o.out = argv[++i];
      continue;
    }
    if (a.startsWith('--out=')) {
      o.out = a.slice(6);
      if (!o.out) fail('--out= 需要一个输出文件路径：--out=<文件.xprplugin>');
      continue;
    }

    if (a.startsWith('-')) fail(`未知选项：${a}（用 --help 查看用法）`);
    positional.push(a);
  }

  return { ...o, positional };
}

// ---------------------------------------------------------------------------
// --watch：监视插件目录，变化后自动重新打包（开发者模式）
// ---------------------------------------------------------------------------

function watchMode(dir, opts) {
  const root = path.resolve(dir);
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) fail(`不是目录：${root}`);

  const outPath = opts.out ? path.resolve(opts.out) : `${root}.xprplugin`;
  let timer = null;
  let lastError = '';

  const build = () => {
    try {
      const r = pack(root, { out: opts.out, encrypt: opts.encrypt });
      console.log(
        `[${new Date().toLocaleTimeString()}] ✓ 已重新打包：${r.out}（${r.fileCount} 个文件，${r.bytes} 字节）`,
      );
      lastError = '';
    } catch (e) {
      const msg = e.userError ? e.message : e.stack || e.message;
      if (msg !== lastError) console.error(`[${new Date().toLocaleTimeString()}] 打包失败：${msg}`);
      lastError = msg;
    }
  };

  build();
  console.log(`正在监视：${root}（改动后自动重新打包；Ctrl+C 退出）`);

  let watcher;
  try {
    watcher = fs.watch(root, { recursive: true }, (eventType, filename) => {
      if (filename) {
        const rel = String(filename).replace(/\\/g, '/');
        const segs = rel.split('/');
        // 与打包规则一致：忽略隐藏文件/目录、根目录 settings\；另外忽略输出文件自身
        if (segs.some((s) => s.startsWith('.'))) return;
        if (rel === 'settings' || rel.startsWith('settings/')) return;
        const full = path.resolve(root, rel);
        if (full === outPath || full === `${outPath}.tmp`) return;
      }
      if (timer) clearTimeout(timer);
      timer = setTimeout(build, 300);
    });
  } catch (e) {
    fail(`无法监视目录：${e.message}`);
  }

  watcher.on('error', (err) => console.error(`监视出错：${err.message}`));

  const stop = () => {
    try { watcher.close(); } catch { /* ignore */ }
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

function main() {
  const argv = process.argv.slice(2);
  if (argv.length === 0) {
    printHelp(process.stderr);
    process.exit(1);
  }

  const o = parseArgs(argv);
  if (o.help) { printHelp(process.stdout); return; }
  if (o.version) { console.log(VERSION); return; }

  if (o.watch) {
    if (o.info) fail('--watch 不能与 --info 同时使用');
    if (o.positional.length !== 1) fail('--watch 需要一个 <插件目录> 参数（只能一个）');
    watchMode(o.positional[0], { out: o.out, encrypt: o.encrypt });
    return;
  }

  if (o.info) {
    if (o.positional.length > 0) fail('--info 只接受一个文件参数：--info <文件.xprplugin>');
    const info = readHeader(o.info);
    console.log(JSON.stringify(info, null, 2));
    return;
  }

  if (o.positional.length === 0) fail('缺少 <插件目录> 参数（用 --help 查看用法）');
  if (o.positional.length > 1) fail(`只能指定一个插件目录（收到 ${o.positional.length} 个参数）`);

  const r = pack(o.positional[0], { out: o.out, encrypt: o.encrypt });
  const kindText = r.kind === 'server' ? '服务端插件' : '客户端插件';
  const targetText = r.kind === 'server'
    ? 'ExPlugin\\hub\\ServerExPlugin\\<id>\\'
    : 'ExPlugin\\<id>\\';

  console.log(`✓ 已生成：${r.out}`);
  console.log(`  插件    : ${r.name}（id=${r.id}，版本 ${r.version || '—'}）`);
  console.log(`  类型    : ${kindText}（安装到 ${targetText}）`);
  console.log(`  加密    : ${r.encrypted ? '是（AES-256-CBC）' : '否（--no-encrypt）'}`);
  console.log(`  文件数  : ${r.fileCount}`);
  console.log(`  大小    : ${r.bytes} 字节`);
  console.log('  下一步  : 用 TYChat-OfficialPlugins-Setup.exe 导入插件库，再安装到客户端 / 服务端');
}

if (require.main === module) {
  try {
    main();
  } catch (e) {
    console.error(e.userError ? `xprpack: 错误：${e.message}` : e.stack || e.message);
    if (e.userError) console.error('提示：用 --help 查看用法');
    process.exit(1);
  }
}

module.exports = {
  pack,
  readHeader,
  validateRelPath,
  crc32,
  encryptPayload,
  decryptPayload,
  isValidPathSegment,
  HEADER_SIZE,
  FORMAT_VERSION,
  MAX_PAYLOAD_BYTES,
  MAX_ARCHIVE_BYTES,
  MAX_FILE_COUNT,
  MAX_SINGLE_FILE_BYTES,
};
