'use strict';

/**
 * XPR 插件 SDK —— TYChat 侧
 *
 * 作用：把 docs/plugin-api.md 里的 NDJSON / JSON-RPC 协议，封装成普通 JS 调用。
 * 插件作者不需要碰 stdin/stdout、不需要自己拼帧、不需要维护请求 id。
 *
 * 为什么是「独立进程 + 协议」而不是「进程内 C++ 插件」：
 *   进程内插件必须与主程序使用完全相同的编译器 ABI 和 Qt 版本，
 *   一旦主程序升级 Qt 就得全体重编译；JS 插件只依赖本文件与 node，不受 ABI 影响。
 *
 * 设计约束：
 *   - 零依赖，只用 node 内置模块
 *   - 输入/输出流可注入（便于在测试里跑完整的协议闭环）
 *   - stdout 只写协议帧；所有人类可读日志强制走 stderr
 *
 * 用法：
 *   const { connect } = require('./xpr.cjs');
 *   const host = connect();
 *   host.on('chat.message.inbound', (payload) => { ... });
 *   await host.chat.send('#general', 'hello');
 */

const readline = require('node:readline');

/** 契约版本，必须与 shared/plugin-api.h 的 kApiVersion 一致 */
const XPR_API_VERSION = 1;

const DEFAULT_TIMEOUT_MS = 10000;

/** 让 Promise 以结构化方式失败 */
class XprError extends Error {
  constructor(code, message, data) {
    super(message || 'xpr error');
    this.name = 'XprError';
    this.code = code;
    this.data = data;
  }
}

const Methods = {
  // plugin → host
  pluginHello: 'PluginHello',
  hostLog: 'HostLog',
  hostNotify: 'HostNotify',
  convList: 'ConvList',
  chatHistory: 'ChatHistory',
  chatSendAsUser: 'ChatSendAsUser',
  uiStatusbar: 'UiStatusbarSet',
  uiPanel: 'UiPanelUpdate',
  configGet: 'HostConfigGet',
  configSet: 'HostConfigSet',
  storageGet: 'HostStorageGet',
  storageSet: 'HostStorageSet',
  hostStop: 'HostStop',
  fileService: 'HostFileService',
  filePickOpen: 'HostFilePickOpen',
  filePickSave: 'HostFilePickSave',
  fileSendAsMessage: 'HostFileSendAsMessage',
  fileUpload: 'HostFileUpload', // 已废弃：2026-12-30 起宿主不再实现（-32601）
  fileDownload: 'HostFileDownload', // 已废弃：同上

  // host → plugin
  hostWelcome: 'HostWelcome',
  hostEvent: 'HostEvent',
  hostPipelineInvoke: 'HostPipelineInvoke',
  hostUiAction: 'HostUiAction',
  hostPing: 'HostPing',
  hostShutdown: 'HostShutdown',
  hostPanelPull: 'HostPanelPull',
  hostCommandInvoke: 'HostCommandInvoke',
  hostCapabilityList: 'HostCapabilityList',
  hostCapabilityCall: 'HostCapabilityCall',
  hostCapabilityInvoke: 'HostCapabilityInvoke',
};

const Errors = {
  methodNotFound: -32601,
  invalidParams: -32602,
  invalidState: -32004,
};

class Host {
  constructor(options = {}) {
    this._input = options.input || process.stdin;
    this._output = options.output || process.stdout;
    // 显式传 null 表示「不要日志」（测试用）；未传才用 stderr
    this._logStream = options.logStream === undefined ? process.stderr : options.logStream;

    this._timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this._apiVersion = options.apiVersion ?? XPR_API_VERSION;
    this._pluginVersion = options.pluginVersion || '0.0.0';
    this._autoHello = options.autoHello !== false;
    this._autoExit = options.autoExit !== false;

    this._nextId = 1;
    this._pending = new Map();
    this._topicHandlers = new Map(); // topic -> Set<fn>
    this._requestHandlers = new Map(); // method -> fn
    this._capabilityHandlers = new Map(); // 能力名 -> handler(params, meta)

    // 宿主转发来的能力调用（HostCapabilityInvoke）：按 capability 找 provide 注册的 handler
    this._requestHandlers.set(Methods.hostCapabilityInvoke, (params) => {
      const name = String((params && params.capability) || '');
      const handler = this._capabilityHandlers.get(name);
      if (typeof handler !== 'function') {
        throw new XprError(Errors.methodNotFound, `未提供能力：${name}`);
      }
      return handler((params && params.params) || {}, { caller: (params && params.caller) || '' });
    });
    this._readyHandlers = [];
    this._shutdownHandlers = [];
    this._errorHandlers = [];

    this._welcome = null;
    this._rl = null;
    this._started = false;
    this._closed = false;

    this._installApi();
  }

  // -------------------------------------------------------------------------
  // 生命周期
  // -------------------------------------------------------------------------

  start() {
    if (this._started) return this;
    this._started = true;

    this._rl = readline.createInterface({ input: this._input });
    this._rl.on('line', (line) => this._onLine(line));
    this._rl.on('close', () => {
      this._closed = true;
      this._failAll(new XprError(Errors.invalidState, '通道已关闭'));
    });

    if (this._autoHello) {
      this.request(Methods.pluginHello, {
        apiVersion: this._apiVersion,
        pluginVersion: this._pluginVersion,
      }).catch((err) => this._emitError(err));
    }

    return this;
  }

  /** 是否已完成握手 */
  get ready() {
    return this._welcome !== null;
  }

  /** host.welcome 的参数（apiVersion / permissions / capabilities / slots） */
  get info() {
    return this._welcome;
  }

  onReady(fn) {
    if (typeof fn !== 'function') return this;
    if (this.ready) fn(this._welcome);
    else this._readyHandlers.push(fn);
    return this;
  }

  onShutdown(fn) {
    if (typeof fn === 'function') this._shutdownHandlers.push(fn);
    return this;
  }

  onError(fn) {
    if (typeof fn === 'function') this._errorHandlers.push(fn);
    return this;
  }

  // -------------------------------------------------------------------------
  // 事件订阅
  // -------------------------------------------------------------------------

  /**
   * 订阅一个事件主题。只有清单里 subscriptions 声明过的主题才会真的被推送。
   * @param {string} topic 如 'chat.message.inbound'
   * @param {(payload: object) => void} fn
   */
  on(topic, fn) {
    if (typeof fn !== 'function') return this;
    if (!this._topicHandlers.has(topic)) this._topicHandlers.set(topic, new Set());
    this._topicHandlers.get(topic).add(fn);
    return this;
  }

  once(topic, fn) {
    const wrap = (payload) => {
      this.off(topic, wrap);
      fn(payload);
    };
    return this.on(topic, wrap);
  }

  off(topic, fn) {
    const set = this._topicHandlers.get(topic);
    if (!set) return this;
    if (fn) set.delete(fn);
    else set.clear();
    return this;
  }

  /**
   * 注册管道中间件（M4 内核接入后启用）。
   * @param {'Inbound'|'Outbound'} stage
   * @param {(message: object) => ({action: string, message?: object} | void)} fn
   */
  onPipeline(stage, fn) {
    if (typeof fn !== 'function') return this;
    this._requestHandlers.set(Methods.hostPipelineInvoke, (params) => {
      if (params.stage !== stage) return { action: 'pass' };
      const result = fn(params.message);
      if (!result) return { action: 'pass' };
      return result;
    });
    return this;
  }

  /** 注册 UI 动作回调（宿主发 HostUiAction 请求时按 actionId 匹配） */
  onUiAction(actionId, fn) {
    if (typeof fn !== 'function') return this;
    const prev = this._requestHandlers.get(Methods.hostUiAction);
    this._requestHandlers.set(Methods.hostUiAction, (params) => {
      if (params.actionId !== actionId) return prev ? prev(params) : {};
      return fn(params) || {};
    });
    return this;
  }

  /**
   * 注册面板首次可见时的拉取回调（宿主发 HostPanelPull 请求，params {panelId}）。
   * 回调里随后用 UiPanelUpdate（host.ui.panel(panelId, payload)）推送数据；返回值忽略。
   */
  onPanelPull(fn) {
    if (typeof fn !== 'function') return this;
    this._requestHandlers.set(Methods.hostPanelPull, (params) => {
      fn(params);
      return {};
    });
    return this;
  }

  /**
   * 注册一个能力实现（清单 capabilities 声明过该能力后，宿主会把 HostCapabilityInvoke 路由到这里）。
   * handler(params, meta) 可返回对象或 Promise<对象>；meta.caller 是调用方插件 id。
   */
  provide(name, handler) {
    if (typeof handler !== 'function') return this;
    this._capabilityHandlers.set(String(name || ''), handler);
    return this;
  }

  /**
   * 注册斜杠命令回调（宿主发 HostCommandInvoke 请求时按 command 匹配）。
   * params: { command, args, conversationId? }；返回 { text }（宿主发送该文本）、
   * { handled: true }（已处理，不发送）或 {}（宿主按普通消息发送原文本）。
   */
  onCommand(name, fn) {
    if (typeof fn !== 'function') return this;
    const wanted = String(name || '').toLowerCase();
    const prev = this._requestHandlers.get(Methods.hostCommandInvoke);
    this._requestHandlers.set(Methods.hostCommandInvoke, (params) => {
      const cmd = String(params && params.command || '').toLowerCase();
      if (cmd !== wanted) return prev ? prev(params) : {};
      return fn(params) || {};
    });
    return this;
  }

  // -------------------------------------------------------------------------
  // 底层请求
  // -------------------------------------------------------------------------

  /**
   * 发一条 JSON-RPC 请求。
   * @returns {Promise<any>} 失败时 reject 一个带 code 的 XprError
   */
  request(method, params) {
    return new Promise((resolve, reject) => {
      if (this._closed) {
        reject(new XprError(Errors.invalidState, '通道已关闭'));
        return;
      }

      const id = this._nextId++;
      const timer = setTimeout(() => {
        this._pending.delete(String(id));
        reject(new XprError(-32001, `请求超时: ${method}`));
      }, this._timeoutMs);

      this._pending.set(String(id), { resolve, reject, timer, method });
      this._write({ jsonrpc: '2.0', id, method, params: params || {} });
    });
  }

  /** 回包：成功 */
  respond(id, result) {
    this._write({ jsonrpc: '2.0', id, result: result === undefined ? {} : result });
  }

  /** 回包：失败 */
  respondError(id, code, message, data) {
    const error = { code, message };
    if (data !== undefined) error.data = data;
    this._write({ jsonrpc: '2.0', id, error });
  }

  // -------------------------------------------------------------------------
  // 语义化 API（对齐 docs/plugin-api.md 第 1.1 节）
  // -------------------------------------------------------------------------

  _installApi() {
    // host.log(level, message)，同时提供 .debug/.info/.warn/.error
    this.log = (level, message) =>
      this.request(Methods.hostLog, { level: level || 'info', message: String(message ?? '') });
    this.log.debug = (m) => this.log('debug', m);
    this.log.info = (m) => this.log('info', m);
    this.log.warn = (m) => this.log('warn', m);
    this.log.error = (m) => this.log('error', m);

    /** 纯 stderr 输出：不占用 RPC，适合调试 */
    this.trace = (message) => this._stderr(String(message));

    this.notify = (title, body) =>
      this.request(Methods.hostNotify, { title: String(title ?? ''), body: String(body ?? '') });

    this.conv = {
      list: () => this.request(Methods.convList, {}).then((r) => r.conversations || []),
    };

    this.chat = {
      send: (conversationId, text) =>
        this.request(Methods.chatSendAsUser, { conversationId, text }),
      history: (conversationId, options = {}) =>
        this.request(Methods.chatHistory, {
          conversationId,
          limit: options.limit ?? 50,
        }).then((r) => r.messages || []),
    };

    this.ui = {
      statusbar: (slot, text, options = {}) =>
        this.request(Methods.uiStatusbar, {
          slot,
          text,
          ttlMs: options.ttlMs ?? 0,
        }),
      panel: (panelId, payload) =>
        this.request(Methods.uiPanel, { panelId, ...(payload || {}) }),
    };

    this.config = {
      get: (key) => this.request(Methods.configGet, { key }).then((r) => r.value),
      set: (key, value) => this.request(Methods.configSet, { key, value }),
    };

    this.store = {
      get: (key) => this.request(Methods.storageGet, { key }).then((r) => r.value),
      set: (key, value) => this.request(Methods.storageSet, { key, value }),
    };

    /** 调用其他插件提供的能力（需要 CapabilityCall 权限）；返回 Promise<结果对象> */
    this.callCapability = (name, params) =>
      this.request(Methods.hostCapabilityCall, { capability: String(name || ''), params: params || {} });

    this.stop = () => this.request(Methods.hostStop, {});

    // 文件传输宿主能力（权限 FileTransfer，契约见 docs/file-transfer-contract.md）
    // 2026-12-30 起宿主不再提供代理上传/下载（HostFileUpload/HostFileDownload 调用返回 -32601）：
    // 用 service() 取 {host,port,token,maxSize} 后在插件里自己实现 HTTP/Range（参考 TYChatFileTransfer 插件）。
    this.file = {
      service: () => this.request(Methods.fileService, {}),
      pickOpen: () => this.request(Methods.filePickOpen, {}),
      pickSave: (suggestedName) =>
        this.request(Methods.filePickSave, { suggestedName: String(suggestedName ?? '') }),
      sendAsMessage: (conversationId, file) =>
        this.request(Methods.fileSendAsMessage, { conversationId, file }),
    };
  }

  // -------------------------------------------------------------------------
  // 内部：收包与分发
  // -------------------------------------------------------------------------

  _write(obj) {
    this._output.write(JSON.stringify(obj) + '\n');
  }

  _stderr(message) {
    if (this._logStream) this._logStream.write(`[xpr] ${message}\n`);
  }

  _onLine(line) {
    const text = String(line).trim();
    if (!text) return;

    let msg;
    try {
      msg = JSON.parse(text);
    } catch {
      // 内核侧也允许 stdout 混入非协议行，这里同样容忍
      this._stderr(`忽略非 JSON 行: ${text}`);
      return;
    }
    if (!msg || typeof msg !== 'object') return;

    const hasId = msg.id !== undefined && msg.id !== null;
    const method = msg.method;

    // 1. 响应
    if (hasId && (msg.result !== undefined || msg.error !== undefined)) {
      const pending = this._pending.get(String(msg.id));
      if (!pending) return;
      this._pending.delete(String(msg.id));
      clearTimeout(pending.timer);
      if (msg.error) {
        pending.reject(new XprError(msg.error.code, msg.error.message, msg.error.data));
      } else {
        pending.resolve(msg.result);
      }
      return;
    }

    // 2. 通知（无 id）
    if (method && !hasId) {
      this._onNotification(method, msg.params || {});
      return;
    }

    // 3. 请求（有 id）
    if (method && hasId) {
      this._onRequest(method, msg.id, msg.params || {});
    }
  }

  _onNotification(method, params) {
    if (method === Methods.hostWelcome) {
      this._welcome = params;
      for (const fn of this._readyHandlers) {
        try {
          fn(params);
        } catch (err) {
          this._emitError(err);
        }
      }
      this._readyHandlers.length = 0;
      return;
    }

    if (method === Methods.hostEvent) {
      this._dispatchTopic(params.topic, params.payload || {});
      return;
    }

    if (method === Methods.hostShutdown) {
      for (const fn of this._shutdownHandlers) {
        try {
          fn(params);
        } catch (err) {
          this._emitError(err);
        }
      }
      if (this._autoExit) {
        // 给 stdout 一点时间把最后几帧写完
        setTimeout(() => process.exit(0), 10);
      }
      return;
    }

    if (method === Methods.hostPanelPull) {
      const handler = this._requestHandlers.get(Methods.hostPanelPull);
      if (handler) handler(params);
      return;
    }

    this._stderr(`未知通知: ${method}`);
  }

  _onRequest(method, id, params) {
    if (method === Methods.hostPing) {
      this.respond(id, {});
      return;
    }

    if (method === Methods.hostShutdown) {
      this._onNotification(Methods.hostShutdown, params);
      this.respond(id, {});
      return;
    }

    const handler = this._requestHandlers.get(method);
    if (!handler) {
      this.respondError(id, Errors.methodNotFound, `未实现: ${method}`);
      return;
    }

    try {
      const result = handler(params);
      if (result && typeof result.then === 'function') {
        result.then(
          (value) => this.respond(id, value),
          (err) => this.respondError(id, err?.code ?? -32603, err?.message ?? 'handler error'),
        );
      } else {
        this.respond(id, result);
      }
    } catch (err) {
      this.respondError(id, err?.code ?? -32603, err?.message ?? 'handler error');
    }
  }

  _dispatchTopic(topic, payload) {
    const set = this._topicHandlers.get(topic);
    if (!set || set.size === 0) return;

    // 每个 handler 独立 try/catch：一个插件内的异常不能影响其它回调
    for (const fn of set) {
      try {
        fn(payload);
      } catch (err) {
        this._emitError(err);
      }
    }
  }

  _emitError(err) {
    this._stderr(`回调异常: ${err && err.stack ? err.stack : err}`);
    for (const fn of this._errorHandlers) {
      try {
        fn(err);
      } catch {
        /* 忽略错误处理器自身的异常 */
      }
    }
  }

  _failAll(err) {
    for (const [, pending] of this._pending) {
      clearTimeout(pending.timer);
      pending.reject(err);
    }
    this._pending.clear();
  }
}

/** 创建并启动一个 Host */
function connect(options) {
  return new Host(options).start();
}

module.exports = {
  XPR_API_VERSION,
  Methods,
  Errors,
  XprError,
  Host,
  connect,
};
