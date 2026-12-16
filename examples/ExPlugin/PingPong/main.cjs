// XPR 示例插件：收到 "!ping" 自动回 "pong"。
//
// 零依赖，只用 node 内置模块。协议见 docs/plugin-api.md：
//   stdin  = 内核 → 插件（NDJSON）
//   stdout = 插件 → 内核（NDJSON，只能放协议帧）
//   stderr = 人类可读日志（内核会收进插件面板的日志区）

const readline = require('node:readline');

const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\n');

const log = (message) => process.stderr.write(`[PingPong] ${message}\n`);

let helloDone = false;

const sendRequest = (id, method, params) =>
  send({ jsonrpc: '2.0', id, method, params });

const rl = readline.createInterface({ input: process.stdin });

rl.on('line', (line) => {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    log(`忽略非 JSON 行: ${line}`);
    return;
  }

  // 握手回执：内核对 PluginHello 的应答
  if (msg.method === 'HostWelcome') {
    helloDone = true;
    log(`已就绪（apiVersion=${msg.params.apiVersion}）`);
    return;
  }

  // 事件推送
  if (msg.method === 'HostEvent') {
    const { topic, payload } = msg.params;

    if (topic === 'ChatMessageInbound') {
      const m = payload.message;
      if (!m || m.text !== '!ping') return;

      log(`收到 !ping，回复到 ${m.conversationId}`);
      sendRequest('reply-1', 'ChatSendAsUser', {
        conversationId: m.conversationId,
        text: 'pong',
      });
    }
    return;
  }

  // 内核的请求（回包必须带同一个 id）
  if (msg.id !== undefined) {
    if (msg.method === 'HostPing') {
      send({ jsonrpc: '2.0', id: msg.id, result: {} });
      return;
    }
    if (msg.method === 'HostShutdown') {
      log('收到停止请求，退出');
      process.exit(0);
    }
    send({
      jsonrpc: '2.0',
      id: msg.id,
      error: { code: -32601, message: `未实现: ${msg.method}` },
    });
  }
});

// 主动握手（必须在 readyTimeoutMs 内）
sendRequest('hello', 'PluginHello', {
  apiVersion: 1,
  pluginVersion: '1.0.0',
});

log('已启动，等待 HostWelcome');
