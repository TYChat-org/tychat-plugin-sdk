# 写一个 TYChat 插件

从零到一个能跑的插件，大约 5 分钟。

> 本文是**操作指南**。契约细节（方法表 / 事件表 / 权限表）见 [plugin-api.md](https://github.com/TYChat-org/tychat-protocol/blob/main/docs/plugin-api.md)，
> 目录与清单规范见 [plugin.md](plugin.md)，内核设计见 [plugin-kernel-v1.md](https://github.com/TYChat-org/tychat-client/blob/main/docs/plugin-kernel-v1.md)。

---

## 1. 五分钟搞定

### 1.1 建目录

```
<TYChat 安装目录>/ExPlugin/hello/
├── plugin.json
├── main.cjs        ← 插件脚本必须是 .cjs（见 §6.1）
├── xpr.cjs         ← 从 <安装目录>/sdk/node/ 复制
└── node.exe        ← 可从 ExPlugin/hub/node/ 复制，或系统 node
```

### 1.2 写清单

```json
{
  "apiVersion": 1,
  "id": "hello",
  "name": "你好",
  "version": "1.0.0",
  "runtime": {
    "type": "process",
    "entry": "node.exe",
    "args": ["main.cjs"],
    "stdio": "rpc"
  },
  "permissions": ["ChatRead"],
  "subscriptions": ["ChatMessageInbound"]
}
```

### 1.3 写脚本

```js
const { connect } = require('./xpr.cjs');

const host = connect();                       // 自动握手

host.on('ChatMessageInbound', (payload) => {
  const m = payload.message;
  if (m.text === '!hello') {
    host.chat.send(m.conversationId, '你好呀').catch(() => {});
  }
});

host.log.info('hello 插件已启动');             // 进插件面板的日志区
```

### 1.4 启动

主程序 → 右侧「插件」标签页 → 选中「你好」→ **启动** → 首次会弹信任确认框。

在任意会话里发 `!hello`，就会收到 `你好呀`。

---

## 2. 三种插件形态

| 形态 | `runtime.type` | 适合 | 现状 |
|---|---|---|---|
| 独立进程 | `process` | **绝大多数插件**（JS / Python / 任何语言） | ✅ 可用 |
| 内置 | `in-process` | 官方内置（如插件管理器），界面由主程序画 | ✅ 可用 |
| 进程内 C++ | — | — | ❌ 未做（ABI 脆弱，M6 的 JS SDK 是替代方案） |

**推荐用进程模式 + JS SDK**：不依赖编译器与 Qt 版本，主程序升级不用重编译插件，
插件崩了也只死自己。

---

## 3. 事件：插件能"听到"什么

清单里 `subscriptions` 声明过的主题才会推送——**没声明就一条都不发**。

```json
"subscriptions": ["ChatMessageInbound", "PresenceChanged"]
```

```js
host.on('ChatMessageInbound', (p) => {
  console.log(p.message.text, p.message.senderName);
});
```

13 个主题见 [plugin-api.md 第 2 节](https://github.com/TYChat-org/tychat-protocol/blob/main/docs/plugin-api.md)。常用的几个：

| 主题 | 时机 |
|---|---|
| `ChatMessageInbound` | 收到别人发的消息（落库后、渲染前） |
| `ChatMessageOutbound` | 自己发出的消息 |
| `PresenceChanged` | 在线名单变化 |
| `ConnState` | 连接状态变化 |
| `ConvCreated` / `ConvUpdated` | 会话新增 / 未读变化 |

---

## 4. 调用主程序：RPC

全部返回 Promise，失败 `catch` 到的错误带 `code`。

```js
await host.chat.send('#general', 'hi');       // 以用户身份发消息（需权限）
await host.conv.list();                        // 会话列表
await host.chat.history('#general', { limit: 20 });
await host.notify('提示', '完成了');            // 桌面通知
await host.ui.statusbar('StatusbarRight', '运行中');
await host.config.set('lastRun', Date.now());  // 插件私有配置
await host.store.get('counter');               // 插件私有 KV 存储
```

错误码：`-32001` 超时 / `-32003` 权限不足 / `-32004` 状态不允许 / `-32601` 方法不存在。

---

## 5. 界面：面板与管道

### 5.1 面板（不需要写界面代码）

```json
"contributes": {
  "panels": [{ "id": "hello.panel", "slot": "TabsRight", "title": "你好", "renderer": "kv" }]
}
```

```js
host.ui.panel('hello.panel', {
  kind: 'kv',
  rows: [
    { label: '运行时长', value: '3 分钟', level: 'ok' },
    { label: '处理条数', value: '12', level: 'info' },
  ],
});
```

`level` 决定颜色：`info` / `ok` / `warn` / `error`。
另一种 `renderer: "html"` 可以放静态 HTML 文件（**不支持 JS**）。

### 5.2 管道：拦截 / 改写发出的消息

```json
"contributes": {
  "pipelines": [{ "stage": "Outbound", "priority": 100 }]
}
```

```js
host.onPipeline('Outbound', (message) => {
  if (message.text.includes('secret')) return { action: 'drop' };
  return { action: 'replace', message: { ...message, text: message.text + ' [已签名]' } };
});
```

- `pass` 放行 / `drop` 丢弃 / `replace` 改写
- **单插件 80 ms、整条管道 120 ms**：超时按 `pass` 放行。跨进程往返做不到更短，
  所以插件必须快速返回，不能在这里做网络请求。

---

## 6. 常见坑

### 6.1 脚本必须是 `.cjs`

仓库根 `package.json` 声明了 `"type": "module"`，插件目录会继承它，
`.js` 会被当成 ESM，`require` 直接报 `ReferenceError`。用 `.cjs` 不受影响。

### 6.2 `stdout` 只能放协议帧

`stdout` 是内核与插件的通道。用 `console.log` 会写出非协议行——
内核容忍它（当日志收），但请不要依赖；调试输出用 `host.trace()` 或 `console.error`。

### 6.3 握手必须在 5 秒内

`connect()` 会自动发 `PluginHello`。如果自己写裸协议，忘记握手会在
`readyTimeoutMs`（默认 5000）后被判定失败并终止进程。

### 6.4 声明了权限才有权限

清单 `permissions` 里没写的方法调用：
- `permissionsMode: "advisory"`（默认）→ 只记日志，仍然执行
- `permissionsMode: "strict"` → 直接返回 `-32003`

用户首次启用（或清单变化）时会看到权限确认框。

### 6.5 插件崩了会自动重启

崩溃后按 1s / 2s / 3s 退避重启，60 秒内超过 3 次则熔断为「失败」。
如果你的插件依赖外部服务，记得在启动失败时给出清晰的 stderr 日志。

---

## 7. 调试

| 手段 | 位置 |
|---|---|
| `host.log.info()` | 插件面板 → 日志区（也走 RPC，有开销） |
| `host.trace()` / `console.error` | 同上，但只走 stderr，不占 RPC |
| 插件运行状态 / PID | 面板的「状态」列与详情 |
| 启动 / 停止 / 重启 | 面板按钮，或「服务端」菜单（若插件声明了菜单） |

日志每插件保留最近 2000 行，重启不清空。

---

## 8. 发布

1. 把 `plugin.json`、脚本、`xpr.cjs`、`node.exe` 打包成一个目录
2. 用户解压到 `<安装目录>/ExPlugin/<id>/`
3. 重启主程序（或等文件监听——M2 之后支持热刷新）

清单里 `version` 用语义化版本；升级后清单哈希会变，用户需要重新确认权限——
这是有意的，别试图绕过。

---

## 9. 最小可运行清单（复制即用）

```json
{
  "apiVersion": 1,
  "id": "myplugin",
  "name": "我的插件",
  "version": "1.0.0",
  "runtime": { "type": "process", "entry": "node.exe", "args": ["main.cjs"], "stdio": "rpc" },
  "permissions": [],
  "subscriptions": ["ChatMessageInbound"]
}
```

```js
const { connect } = require('./xpr.cjs');
const host = connect();
host.on('ChatMessageInbound', (p) => host.log.info(`收到：${p.message.text}`));
```

需要更多例子：`examples/ExPlugin/PingPong/`（裸协议写法，看协议原始形态）、
`sdk/node/README.md`（SDK API 全表）。
