// xprpack 签名/验签纯逻辑自测（不 spawn 子进程）
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { pack, signPackageFile, verifyPackageSignature, parseArgs } = require('./xprpack.cjs');

const TMP = path.join(process.cwd(), 'build', 'tmp', 'xprpack-sign-test');
function freshDir() {
  fs.rmSync(TMP, { recursive: true, force: true });
  fs.mkdirSync(TMP, { recursive: true });
  const dir = path.join(TMP, 'plug');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'plugin.json'),
    JSON.stringify({ id: 'sigtest', name: '签署测试', version: '1.0.0', entry: 'main.js' }),
  );
  fs.writeFileSync(path.join(dir, 'main.js'), 'console.log("hi");\n');
  return dir;
}

test('Ed25519 签名→验证通过；未签名/篡改 payload/篡改公钥被拒', () => {
  const dir = freshDir();
  const out = path.join(TMP, 'sigtest.xprplugin');
  pack(dir, { out });
  assert.equal(verifyPackageSignature(out).signed, false);

  const { privateKey } = crypto.generateKeyPairSync('ed25519');
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const sig = signPackageFile(out, pem);
  assert.equal(sig.alg, 'Ed25519');
  assert.equal(sig.keyId.length, 16);

  const ok = verifyPackageSignature(out);
  assert.equal(ok.signed, true);
  assert.equal(ok.valid, true);
  assert.equal(ok.alg, 'Ed25519');
  assert.equal(ok.keyId, sig.keyId);

  // 篡改 payload 最后一个字节
  const badPath = path.join(TMP, 'tampered.xprplugin');
  const buf = fs.readFileSync(out);
  buf[buf.length - 1] ^= 0xff;
  fs.writeFileSync(badPath, buf);
  const bad = verifyPackageSignature(badPath);
  assert.equal(bad.signed, true);
  assert.equal(bad.valid, false);

  // 篡改公钥区
  const bad2 = path.join(TMP, 'tampered2.xprplugin');
  const buf2 = fs.readFileSync(out);
  buf2[272 + 8] ^= 0xff;
  fs.writeFileSync(bad2, buf2);
  assert.equal(verifyPackageSignature(bad2).valid, false);

  // 换一把密钥签的包有效，但 keyId 不同
  const { privateKey: otherKey } = crypto.generateKeyPairSync('ed25519');
  const otherOut = path.join(TMP, 'other.xprplugin');
  pack(dir, { out: otherOut });
  signPackageFile(otherOut, otherKey.export({ type: 'pkcs8', format: 'pem' }).toString());
  const other = verifyPackageSignature(otherOut);
  assert.equal(other.valid, true);
  assert.notEqual(other.keyId, ok.keyId);
});

test('parseArgs 解析 --sign / --verify 及等号形式', () => {
  const a = parseArgs(['dir', '--sign', 'key.pem', '--out', 'x.xprplugin']);
  assert.equal(a.sign, 'key.pem');
  assert.equal(a.verify, '');
  const b = parseArgs(['--verify', 'pkg.xprplugin']);
  assert.equal(b.verify, 'pkg.xprplugin');
  const c = parseArgs(['--verify=pkg.xprplugin', '--sign=key.pem']);
  assert.equal(c.verify, 'pkg.xprplugin');
  assert.equal(c.sign, 'key.pem');
});
