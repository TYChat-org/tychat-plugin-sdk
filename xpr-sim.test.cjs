// xpr-sim 纯逻辑自测（不 spawn 子进程）
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { parseArgs, buildWelcome, HELP } = require('./xpr-sim.cjs');

test('parseArgs 解析插件目录与各类动作', () => {
  const o = parseArgs([
    'plugins/demo',
    '--event', 'ChatMessageInbound', '{"text":"hi"}',
    '--pipeline', 'Inbound', '{"message":{"text":"x"}}',
    '--command', 'ping', 'abc',
    '--capability', 'greet', '{"name":"A"}',
    '--timeout', '1234',
  ]);
  assert.equal(o.help, false);
  assert.ok(o.pluginDir.replace(/\\/g, '/').endsWith('plugins/demo'));
  assert.deepEqual(o.events, [{ topic: 'ChatMessageInbound', payload: { text: 'hi' } }]);
  assert.deepEqual(o.pipelines, [{ stage: 'Inbound', message: { message: { text: 'x' } } }]);
  assert.deepEqual(o.commands, [{ name: 'ping', args: 'abc' }]);
  assert.deepEqual(o.capabilities, [{ name: 'greet', params: { name: 'A' } }]);
  assert.equal(o.timeoutMs, 1234);
});

test('parseArgs 的 --help 与缺省值', () => {
  const o = parseArgs(['--help']);
  assert.equal(o.help, true);
  assert.match(HELP, /xpr-sim/);
  const o2 = parseArgs(['plugins/a', '--command', 'ping']);
  assert.deepEqual(o2.commands, [{ name: 'ping', args: '' }]);
  assert.equal(o2.timeoutMs, 5000);
});

test('buildWelcome 合并 capabilities 并去重、带 permissions', () => {
  const w = buildWelcome({
    id: 'demo',
    permissions: ['ChatRead'],
    capabilities: ['a'],
    contributes: { capabilities: ['a', 'b'] },
  });
  assert.equal(w.apiVersion, 1);
  assert.equal(w.pluginId, 'demo');
  assert.deepEqual(w.permissions, ['ChatRead']);
  assert.deepEqual(w.capabilities, ['a', 'b']);
  assert.ok(Array.isArray(w.slots) && w.slots.includes('TabsRight'));
});
