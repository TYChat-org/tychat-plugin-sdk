#!/usr/bin/env node
/**
 * xpr-sim — XPR 插件宿主模拟器（开发者工具，P1 §3.4）。
 *
 * 不开 TYChat 客户端，直接拉起一个插件进程并按 XPR 协议与它对话：
 * 回 HostWelcome、应答 HostLog / HostConfig* / HostStorage*、可按需发 HostEvent /
 * HostPipelineInvoke / HostCommandInvoke / HostCapabilityInvoke，打印往返结果。
 *
 * 用法：node xpr-sim.cjs <插件目录> [--event topic json] [--pipeline stage json]
 *                         [--command name args] [--capability name json] [--timeout ms]
 */
'use strict';

const { spawn } = require('node:child_process');
const { existsSync, readFileSync } = require('node:fs');
const { join, resolve } = require('node:path');
const readline = require('node:readline');

const HELP = `xpr-sim — XPR 插件宿主模拟器
用法: node xpr-sim.cjs <插件目录> [选项]
  --event <topic> <json>                握手后发一条 HostEvent
  --pipeline <Inbound|Outbound> <json>  发一次 HostPipelineInvoke（message JSON）
  --command <name> [args]               发一次 HostCommandInvoke
  --capability <name> <json>            发一次 HostCapabilityInvoke（params JSON）
  --timeout <ms>                        超时（默认 5000）
  --help, -h                            显示本帮助
插件目录须含 plugin.json；入口是 .js/.cjs/.mjs 时用当前 node 执行，否则直接执行入口。
`;

function parseArgs(argv) {
  const out = {
    help: false,
    pluginDir: '',
    events: [],
    pipelines: [],
    commands: [],
    capabilities: [],
    timeoutMs: 5000,
  };
  const list = argv.slice();
  let i = 0;
  const isFlag = (s) => typeof s === 'string' && s.startsWith('--');
  if (list[0] && !isFlag(list[0])) {
    out.pluginDir = resolve(list[0]);
    i = 1;
  }
  const parseJson = (s, fallback) => {
    try {
      return JSON.parse(s);
    } catch {
      return fallback;
    }
  };
  for (; i < list.length; i++) {
    const a = list[i];
    if (a === '--help' || a === '-h') {
      out.help = true;
    } else if (a === '--event') {
      const topic = String(list[++i] ?? '');
      const payload = parseJson(list[++i] ?? '{}', {});
      out.events.push({ topic, payload });
    } else if (a === '--pipeline') {
      const stage = String(list[++i] ?? '');
      const message = parseJson(list[++i] ?? '{}', {});
      out.pipelines.push({ stage, message });
    } else if (a === '--command') {
      const name = String(list[++i] ?? '');
      let args = '';
      if (i + 1 < list.length && !isFlag(list[i + 1])) args = String(list[++i]);
      out.commands.push({ name, args });
    } else if (a === '--capability') {
      const name = String(list[++i] ?? '');
      const params = parseJson(list[++i] ?? '{}', {});
      out.capabilities.push({ name, params });
    } else if (a === '--timeout') {
      out.timeoutMs = Number(list[++i]) || 5000;
    }
  }
  return out;
}

function buildWelcome(manifest) {
  const caps = new Set([
    ...(Array.isArray(manifest.capabilities) ? manifest.capabilities : []),
    ...(manifest.contributes && Array.isArray(manifest.contributes.capabilities)
      ? manifest.contributes.capabilities
      : []),
  ]);
  return {
    apiVersion: 1,
    pluginId: typeof manifest.id === 'string' ? manifest.id : '',
    permissions: Array.isArray(manifest.permissions) ? manifest.permissions : [],
    capabilities: [...caps],
    slots: ['MenuServices', 'MenuTray', 'TabsRight', 'StatusbarLeft', 'StatusbarRight', 'ChatComposerToolbar'],
  };
}

/** 运行模拟宿主；返回 Promise<void>（握手超时/请求结束/子进程退出都会 resolve） */
function runSim(opts, deps = {}) {
  const spawnFn = deps.spawn || spawn;
  const log = deps.log || ((...a) => console.log(...a));
  return new Promise((done) => {
    const manifestPath = join(opts.pluginDir, 'plugin.json');
    let manifest = {};
    try {
      manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    } catch (err) {
      log(`xpr-sim: 无法读取 ${manifestPath}: ${err.message}`);
      done();
      return;
    }
    const runtime = manifest.runtime && typeof manifest.runtime === 'object' ? manifest.runtime : {};
    const entry = String(manifest.entry || runtime.entry || '');
    const entryAbs = resolve(opts.pluginDir, entry);
    if (!entry || !existsSync(entryAbs)) {
      log(`xpr-sim: 找不到插件入口：${entryAbs}`);
      done();
      return;
    }
    const isScript = /\.(cjs|mjs|js)$/i.test(entry);
    const cmd = isScript ? process.execPath : entryAbs;
    const args = isScript ? [entryAbs] : [];
    const env = {
      ...process.env,
      XPR_STDIO: 'rpc',
      XPR_PLUGIN_ID: String(manifest.id || ''),
      XPR_PLUGIN_DIR: opts.pluginDir,
    };
    const child = spawnFn(cmd, args, { cwd: opts.pluginDir, env, stdio: ['pipe', 'pipe', 'pipe'] });
    let helloDone = false;
    let finished = false;
    const pending = new Map();
    let nextId = 1;
    const config = new Map();

    const finish = (why) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      try {
        child.kill();
      } catch {
        /* ignore */
      }
      log(`xpr-sim: 结束${why ? `（${why}）` : ''}`);
      done();
    };
    const timer = setTimeout(() => finish('超时'), opts.timeoutMs || 5000);

    const send = (obj) => {
      try {
        child.stdin.write(JSON.stringify(obj) + '\n');
      } catch {
        /* ignore */
      }
    };
    const sendRequest = (method, params) =>
      new Promise((res) => {
        const id = nextId++;
        pending.set(id, res);
        send({ jsonrpc: '2.0', id, method, params });
      });

    const afterHello = async () => {
      for (const ev of opts.events) {
        send({ jsonrpc: '2.0', method: 'HostEvent', params: { topic: ev.topic, payload: ev.payload, ts: Date.now() } });
        log(`xpr-sim: → HostEvent ${ev.topic}`);
      }
      for (const p of opts.pipelines) {
        const r = await sendRequest('HostPipelineInvoke', { stage: p.stage, message: p.message });
        log(`xpr-sim: HostPipelineInvoke(${p.stage}) => ${JSON.stringify(r)}`);
      }
      for (const c of opts.commands) {
        const r = await sendRequest('HostCommandInvoke', {
          command: c.name,
          args: c.args,
          conversationId: '#sim',
        });
        log(`xpr-sim: HostCommandInvoke(${c.name}) => ${JSON.stringify(r)}`);
      }
      for (const cap of opts.capabilities) {
        const r = await sendRequest('HostCapabilityInvoke', {
          capability: cap.name,
          params: cap.params,
          caller: 'sim',
        });
        log(`xpr-sim: HostCapabilityInvoke(${cap.name}) => ${JSON.stringify(r)}`);
      }
      setTimeout(() => finish('动作已发送'), 100);
    };

    const handleIn = (msg) => {
      if (!msg || typeof msg !== 'object') return;
      const hasId = msg.id !== undefined && msg.id !== null;
      // 1. 响应（插件对我们请求的回包）
      if (hasId && (msg.result !== undefined || msg.error !== undefined) && pending.has(msg.id)) {
        const res = pending.get(msg.id);
        pending.delete(msg.id);
        res(msg.error ? { error: msg.error } : msg.result);
        return;
      }
      // 2. 请求（插件发起的，需要回包）
      if (hasId && typeof msg.method === 'string') {
        const p = msg.params || {};
        const reply = (result) => send({ jsonrpc: '2.0', id: msg.id, result });
        const fail = (code, message) => send({ jsonrpc: '2.0', id: msg.id, error: { code, message } });
        switch (msg.method) {
          case 'PluginHello':
            reply(buildWelcome(manifest));
            if (!helloDone) {
              helloDone = true;
              log(`xpr-sim: 握手完成（${manifest.id}）`);
              setTimeout(() => { afterHello().catch(() => {}); }, 0);
            }
            return;
          case 'HostLog': {
            const level = p.level || 'info';
            log(`[plugin:${level}] ${p.message ?? ''}`);
            reply({});
            return;
          }
          case 'HostNotify':
            log(`[notify] ${p.title ?? ''} — ${p.body ?? ''}`);
            reply({});
            return;
          case 'UiPanelUpdate':
          case 'UiStatusbarSet':
            log(`[ui] ${msg.method} ${JSON.stringify(p)}`);
            reply({});
            return;
          case 'HostConfigGet':
            reply({ value: config.get(String(p.key ?? '')) });
            return;
          case 'HostConfigSet':
            config.set(String(p.key ?? ''), p.value);
            reply({});
            return;
          case 'HostStorageGet':
            reply({ value: config.get(`storage:${String(p.key ?? '')}`) });
            return;
          case 'HostStorageSet':
            config.set(`storage:${String(p.key ?? '')}`, p.value);
            reply({});
            return;
          default:
            fail(-32601, `xpr-sim 未实现：${msg.method}`);
            return;
        }
      }
    };

    readline.createInterface({ input: child.stdout }).on('line', (line) => {
      try {
        handleIn(JSON.parse(line));
      } catch {
        log(`[stdout] ${line}`);
      }
    });
    child.stderr.on('data', (d) => process.stderr.write(d));
    child.on('error', (err) => {
      log(`xpr-sim: 启动失败：${err.message}`);
      finish('启动失败');
    });
    child.on('exit', (code) => finish(`插件退出 code=${code}`));
  });
}

module.exports = { parseArgs, buildWelcome, runSim, HELP };

if (require.main === module) {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help || !opts.pluginDir) {
    console.log(HELP);
    process.exit(opts.help ? 0 : 1);
  }
  runSim(opts).catch((err) => {
    console.error('xpr-sim 异常:', err);
    process.exit(1);
  });
}
