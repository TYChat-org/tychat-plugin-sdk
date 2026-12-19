'use strict';

/**
 * xpr.cjs 自测：注入内存流模拟内核，验证 SDK 的协议行为。
 *
 * 不依赖 TYChat 主程序，也不依赖任何外部包：
 *   node selftest.cjs
 *
 * 覆盖：握手、welcome、事件分发、RPC 往返、超时、ping 自动回包、
 *       未知请求错误码、shutdown 回调。
 */

const { PassThrough } = require('node:stream');
const readline = require('node:readline');

const { Host, XPR_API_VERSION } = require('./xpr.cjs');

let pass = 0;
let fail = 0;

function check(cond, label) {
  if (cond) {
    pass++;
    console.log(`  ok   ${label}`);
  } else {
    fail++;
    console.error(`  FAIL ${label}`);
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 搭一个假的「内核侧」：
 *   output 是插件写给内核的帧，input 是内核写给插件的帧
 */
function harness(options = {}) {
  const input = new PassThrough();
  const output = new PassThrough();

  const received = [];
  readline.createInterface({ input: output }).on('line', (line) => {
    try {
      received.push(JSON.parse(line));
    } catch {
      received.push({ __unparsable: line });
    }
  });

  const host = new Host({
    input,
    output,
    logStream: null, // 自测里不关心 stderr
    autoExit: false,
    timeoutMs: 300,
    ...options,
  }).start();

  const feed = (obj) => input.write(JSON.stringify(obj) + '\n');

  const waitFor = async (pred, timeoutMs = 800) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (pred(received)) return true;
      await sleep(5);
    }
    return false;
  };

  return { host, received, feed, waitFor, input, output };
}

async function main() {
  console.log('xpr SDK selftest');

  // 1. 启动即握手
  {
    const h = harness();
    const ok = await h.waitFor((r) => r.some((m) => m.method === 'PluginHello'));
    const hello = h.received.find((m) => m.method === 'PluginHello');
    check(ok, '启动后自动发送 PluginHello');
    check(hello && hello.params.apiVersion === XPR_API_VERSION, 'hello 带正确的 apiVersion');
    check(hello && hello.jsonrpc === '2.0', '符合 JSON-RPC 2.0');
  }

  // 2. HostWelcome → ready
  {
    const h = harness();
    let info = null;
    h.host.onReady((p) => {
      info = p;
    });
    h.feed({ jsonrpc: '2.0', method: 'HostWelcome', params: { apiVersion: 1, pluginId: 't' } });

    const ok = await h.waitFor(() => info !== null);
    check(ok, 'welcome 触发 onReady');
    check(h.host.ready === true, 'ready 状态为真');
    check(info && info.pluginId === 't', 'onReady 收到 welcome 参数');
  }

  // 3. 事件分发
  {
    const h = harness();
    let got = null;
    h.host.on('ChatMessageInbound', (payload) => {
      got = payload;
    });

    h.feed({
      jsonrpc: '2.0',
      method: 'HostEvent',
      params: { topic: 'ChatMessageInbound', payload: { message: { text: 'hi' } } },
    });

    const ok = await h.waitFor(() => got !== null);
    check(ok, '订阅的主题收到事件');
    check(got && got.message.text === 'hi', '事件 payload 完整');
  }

  // 4. 未订阅的主题不触发
  {
    const h = harness();
    let called = false;
    h.host.on('PresenceChanged', () => {
      called = true;
    });

    h.feed({
      jsonrpc: '2.0',
      method: 'HostEvent',
      params: { topic: 'ChatMessageInbound', payload: { message: { text: 'x' } } },
    });

    await sleep(50);
    check(called === false, '未注册 handler 的主题不触发');
  }

  // 5. RPC 往返
  {
    const h = harness();
    const promise = h.host.chat.send('#general', 'pong');

    const ok = await h.waitFor((r) => r.some((m) => m.method === 'ChatSendAsUser'));
    const req = h.received.find((m) => m.method === 'ChatSendAsUser');
    check(ok, 'chat.send 发出 ChatSendAsUser');
    check(req && req.params.text === 'pong', '请求参数正确');
    check(req && req.params.conversationId === '#general', '会话 id 正确');

    h.feed({ jsonrpc: '2.0', id: req.id, result: { id: 'm1', seq: 0 } });
    const res = await promise;
    check(res && res.id === 'm1', 'Promise 收到回包结果');
  }

  // 6. 错误回包 → Promise reject
  {
    const h = harness();
    const promise = h.host.conv.list();

    await h.waitFor((r) => r.some((m) => m.method === 'ConvList'));
    const req = h.received.find((m) => m.method === 'ConvList');

    h.feed({
      jsonrpc: '2.0',
      id: req.id,
      error: { code: -32003, message: '权限不足' },
    });

    let err = null;
    try {
      await promise;
    } catch (e) {
      err = e;
    }
    check(err && err.code === -32003, '错误回包转成带 code 的异常');
  }

  // 7. 请求超时
  {
    const h = harness({ timeoutMs: 80 });
    let err = null;
    try {
      await h.host.conv.list();
    } catch (e) {
      err = e;
    }
    check(err && err.code === -32001, '超时返回 -32001');
  }

  // 8. HostPing 自动回包
  {
    const h = harness();
    h.feed({ jsonrpc: '2.0', id: 99, method: 'HostPing', params: {} });

    const ok = await h.waitFor((r) => r.some((m) => m.id === 99 && m.result !== undefined));
    check(ok, 'HostPing 自动回应');
  }

  // 9. 未知请求回 -32601
  {
    const h = harness();
    h.feed({ jsonrpc: '2.0', id: 7, method: 'nope.unknown', params: {} });

    const ok = await h.waitFor((r) => r.some((m) => m.id === 7 && m.error));
    const resp = h.received.find((m) => m.id === 7);
    check(ok && resp.error.code === -32601, '未知请求回 -32601');
  }

  // 10. shutdown 回调
  {
    const h = harness();
    let reason = null;
    h.host.onShutdown((p) => {
      reason = p.reason;
    });

    h.feed({ jsonrpc: '2.0', method: 'HostShutdown', params: { reason: 'test' } });
    const ok = await h.waitFor(() => reason !== null);
    check(ok && reason === 'test', 'shutdown 通知触发回调');
  }

  // 11. 管道中间件（M4 预留接口）
  {
    const h = harness();
    h.host.onPipeline('Inbound', (message) => ({
      action: 'replace',
      message: { ...message, text: message.text.toUpperCase() },
    }));

    h.feed({
      jsonrpc: '2.0',
      id: 11,
      method: 'HostPipelineInvoke',
      params: { stage: 'Inbound', message: { text: 'abc' } },
    });

    const ok = await h.waitFor((r) => r.some((m) => m.id === 11 && m.result !== undefined));
    const resp = h.received.find((m) => m.id === 11);
    check(ok, '管道请求有回包');
    check(resp && resp.result.action === 'replace' && resp.result.message.text === 'ABC',
      '管道 handler 的返回值被回传');
  }

  // 11a. HostUiAction 请求：onUiAction 按 actionId 匹配并回传 { insertText }
  {
    const h = harness();
    h.host.onUiAction('say-hi', (params) => ({ insertText: `@${params.slot || 'x'}` }));
    h.feed({
      jsonrpc: '2.0',
      id: 111,
      method: 'HostUiAction',
      params: { slot: 'TabsRight', actionId: 'say-hi' },
    });
    const ok = await h.waitFor((r) => r.some((m) => m.id === 111 && m.result !== undefined));
    const resp = h.received.find((m) => m.id === 111);
    check(ok && resp && resp.result.insertText === '@TabsRight',
      'HostUiAction handler 返回值被回传');

    h.feed({
      jsonrpc: '2.0',
      id: 112,
      method: 'HostUiAction',
      params: { slot: 'TabsRight', actionId: 'other' },
    });
    const ok2 = await h.waitFor((r) => r.some((m) => m.id === 112 && m.result !== undefined));
    const resp2 = h.received.find((m) => m.id === 112);
    check(ok2 && resp2 && resp2.result && Object.keys(resp2.result).length === 0,
      '未知 actionId 回空对象');
  }

  // 11b. HostPanelPull 请求：onPanelPull 收到 panelId 并回 {}
  {
    const h = harness();
    let got = null;
    h.host.onPanelPull((params) => {
      got = params;
    });
    h.feed({
      jsonrpc: '2.0',
      id: 113,
      method: 'HostPanelPull',
      params: { panelId: 'p1' },
    });
    const ok = await h.waitFor((r) => r.some((m) => m.id === 113 && m.result !== undefined));
    const resp = h.received.find((m) => m.id === 113);
    check(ok && resp && resp.result && Object.keys(resp.result).length === 0,
      'HostPanelPull 请求有回包');
    check(got && got.panelId === 'p1', 'onPanelPull 收到 panelId');
  }

  // 11c. HostCommandInvoke 请求：onCommand 按命令名匹配并回 { text }
  {
    const h = harness();
    h.host.onCommand('ping', (params) => ({ text: `pong ${params.args || ''}`.trim() }));
    h.feed({
      jsonrpc: '2.0',
      id: 114,
      method: 'HostCommandInvoke',
      params: { command: 'ping', args: 'abc', conversationId: '#general' },
    });
    const ok = await h.waitFor((r) => r.some((m) => m.id === 114 && m.result !== undefined));
    const resp = h.received.find((m) => m.id === 114);
    check(ok && resp && resp.result.text === 'pong abc', 'HostCommandInvoke handler 返回值被回传');

    h.feed({
      jsonrpc: '2.0',
      id: 115,
      method: 'HostCommandInvoke',
      params: { command: 'other', args: '' },
    });
    const ok2 = await h.waitFor((r) => r.some((m) => m.id === 115 && m.result !== undefined));
    const resp2 = h.received.find((m) => m.id === 115);
    check(ok2 && resp2 && resp2.result && Object.keys(resp2.result).length === 0,
      '未知命令回空对象');
  }

  // 11d. 插件间能力：host.provide 处理 HostCapabilityInvoke；callCapability 发 HostCapabilityCall
  {
    const h = harness();
    h.host.provide('echo', (params) => ({ echo: params.value }));
    h.feed({
      jsonrpc: '2.0',
      id: 116,
      method: 'HostCapabilityInvoke',
      params: { capability: 'echo', params: { value: 42 }, caller: 'b' },
    });
    const ok = await h.waitFor((r) => r.some((m) => m.id === 116 && m.result !== undefined));
    const resp = h.received.find((m) => m.id === 116);
    check(ok && resp && resp.result.echo === 42, 'HostCapabilityInvoke 调用 provide 的 handler 并回传结果');

    h.feed({
      jsonrpc: '2.0',
      id: 117,
      method: 'HostCapabilityInvoke',
      params: { capability: 'missing', params: {} },
    });
    const ok2 = await h.waitFor((r) => r.some((m) => m.id === 117 && m.error));
    check(ok2, '未提供的能力回错误');

    h.host.callCapability('echo', { value: 1 }).catch(() => {});
    await sleep(20);
    const sent = h.received.find((m) => m.method === 'HostCapabilityCall');
    check(Boolean(sent) && sent.params && sent.params.capability === 'echo',
      'callCapability 发出 HostCapabilityCall');
  }

  // 12. 非 JSON 行容错
  {
    const h = harness();
    h.input.write('this is not json\n');
    h.feed({ jsonrpc: '2.0', id: 12, method: 'HostPing', params: {} });
    const ok = await h.waitFor((r) => r.some((m) => m.id === 12));
    check(ok, '非 JSON 行不会打断后续协议帧');
  }

  console.log(`\nPASS ${pass} / FAIL ${fail}`);
  process.exit(fail === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error('selftest 崩溃:', err);
  process.exit(1);
});
