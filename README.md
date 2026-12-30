# @tychat/xpr —— JS 插件 SDK

把 TYChat 插件的 JSON-RPC 协议封装成普通 JS 调用：**插件作者不碰 stdin/stdout，不拼帧，不管请求 id。**

## 为什么要这层

进程内 C++ 插件必须和主程序用**完全相同的编译器 ABI 与 Qt 版本**，主程序一升 Qt 就得全体重编译；
JS 插件跑在独立进程里，只通过文本协议通信，**不依赖任何 ABI**。

| | C++ 进程内插件 | JS 插件（本 SDK） |
|---|---|---|
| ABI 依赖 | 强（编译器 + Qt 版本） | 无 |
| 主程序升级 | 需重编译 | 无需改动 |
| 崩溃影响 | 可能拖垮主程序 | 只死自己，内核可重启 |
| 上手成本 | 需要 Qt 工程 | 一个 `.cjs` 文件 |

## 怎么用

1. 把 `xpr.cjs` 复制到你的插件目录
2. 写 `main.cjs`（**必须是 `.cjs`**，避免父目录 `"type": "module"` 把它当 ESM）
3. 清单里用 `node.exe` 作为 entry：

```json
{
  "apiVersion": 1,
  "id": "myplugin",
  "name": "我的插件",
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

```js
const { connect } = require('./xpr.cjs');

const host = connect();                    // 自动发 PluginHello

host.on('ChatMessageInbound', (payload) => {
  const m = payload.message;
  if (m.text === '!ping') {
    host.chat.send(m.conversationId, 'pong').catch(err => host.log.error(err.message));
  }
});

host.log.info('已启动');                    // 走 RPC，进插件面板日志
host.trace('调试信息');                      // 只走 stderr，不占 RPC
```

## API

### 生命周期

| 方法 | 说明 |
|---|---|
| `connect(options?)` | 创建并启动，自动握手 |
| `host.ready` | 是否已收到 `HostWelcome` |
| `host.info` | `welcome` 参数（apiVersion / permissions / capabilities / slots） |
| `host.onReady(fn)` | 握手完成回调 |
| `host.onShutdown(fn)` | 内核请求停止（默认随后 `exit(0)`） |
| `host.onError(fn)` | 回调抛异常时触发 |
| `host.stop()` | 请求内核停止自己 |

### 事件

```js
host.on(topic, fn)      // 只有清单 subscriptions 里声明过的主题才会被推送
host.once(topic, fn)
host.off(topic, fn?)
```

主题全集见 `https://github.com/TYChat-org/tychat-protocol/blob/main/docs/plugin-api.md` 第 2 节（13 个）。

### RPC（全部返回 Promise）

| 调用 | 对应方法 |
|---|---|
| `host.chat.send(conv, text)` | `ChatSendAsUser` |
| `host.chat.history(conv, {limit})` | `ChatHistory` |
| `host.conv.list()` | `ConvList` |
| `host.notify(title, body)` | `HostNotify` |
| `host.ui.statusbar(slot, text, {ttlMs})` | `UiStatusbarSet` |
| `host.ui.panel(panelId, payload)` | `UiPanelUpdate` |
| `host.config.get(key)` / `.set(key, value)` | `host.config.*` |
| `host.store.get(key)` / `.set(key, value)` | `host.storage.*` |
| `host.log(level, msg)` + `.debug/.info/.warn/.error` | `HostLog` |
| `host.request(method, params)` | 任意方法（底层逃生口） |

### 预留（内核 M3/M4 接入后启用）

```js
host.onPipeline('Inbound', (message) => ({ action: 'pass' }));  // 必须 16ms 内返回
host.onUiAction('my.button', (ctx) => ({ insertText: 'hi' }));   // 输入框工具条按钮
```

## 错误处理

失败一律 reject 一个带 `code` 的 `XprError`：

```js
try {
  await host.chat.send('#general', 'hi');
} catch (err) {
  // -32001 超时 / -32003 权限不足 / -32004 状态不允许 / -32601 方法不存在
  host.log.error(`${err.code} ${err.message}`);
}
```

## 约定

- **`stdout` 只能输出协议帧**——SDK 已经替你写了；你自己的调试输出请用 `host.trace()` 或 `console.error`。
- 回包必须带原请求的 `id`——SDK 自动处理。
- 回调里的异常不会打死进程，会被 `onError` 捕获并写 stderr。

## 自测

```bash
node sdk/node/selftest.cjs
```

不依赖主程序，注入内存流跑完整协议闭环（21 项断言）。

## 打包成 .xprplugin

插件目录可以直接打成一个单文件包分发：

```powershell
# 打一个插件目录（输出 <目录名>.xprplugin）
node xprpack.cjs path\to\plugin

# 指定输出
node xprpack.cjs path\to\plugin -o dist\MyPlugin.xprplugin

# 查看包头信息
node xprpack.cjs --info dist\MyPlugin.xprplugin

# 旧式未加密包（默认是加密的）
node xprpack.cjs path\to\plugin -o dist\MyPlugin-plain.xprplugin --no-encrypt

# 监视插件目录，改动后自动重新打包（开发者模式，Ctrl+C 退出）
node xprpack.cjs path\to\plugin --watch
```

完整帮助：`node xprpack.cjs --help`（版本：`--version`）。`-o` 与 `--out` 等价，也支持 `--out=<文件>`。

`payload` 默认用 AES-256-CBC 加密（头部 `flags` bit1），普通压缩软件无法打开，只用于混淆。
打好的 `.xprplugin` 用 **TYChat-OfficialPlugins-Setup.exe** 导入：点「导入 .xprplugin…」解到插件库
`PluginLibrary\<id>\`（明文），再按类型「安装到客户端 / 服务端」。导入时会校验头部 CRC-32、
payload SHA-256、清单 SHA-256 与 id。

打包器会跳过以 `.` 开头的文件/目录和 `settings\`（运行期数据）。
目录里有 `plugin.json` → 客户端包；只有 `server-plugin.json` → 服务端包（`flags` bit0=1）。
格式规范（384 字节头部布局、加密、归档结构、路径规则）见 [tychat-protocol/docs/xprplugin-format.md](https://github.com/TYChat-org/tychat-protocol/blob/main/docs/xprplugin-format.md)。

## 文件传输（host.file.*，权限 FileTransfer）

```js
const svc = await host.file.service();        // { host, port, token, maxSize } 或 {}
const picked = await host.file.pickOpen();    // { path } 或 { cancelled: true }
const saved = await host.file.pickSave('a.txt'); // { path } 或 { cancelled: true }
await host.file.sendAsMessage(conversationId, meta); // → { id }
```

> 2026-12-29 起宿主不再提供代理上传/下载（`HostFileUpload`/`HostFileDownload` 调用返回 `-32601`，SDK 已移除 `host.file.upload/download` 封装，常量保留兼容）；文件传输由插件用 `service()` 返回的参数自实现 HTTP/Range。

协议与 HTTP/Range 细节见 `https://github.com/TYChat-org/tychat-protocol/blob/main/docs/file-transfer-contract.md`；示范插件见 `TYChat-org/tychat-plugins` 仓（`file-transfer/client/`）。

## 宿主模拟器（`xpr-sim.cjs`，开发者工具）

不开 TYChat 客户端，直接拉起一个插件进程并按 XPR 协议与它对话（握手 / 事件 / 管道 / 斜杠命令 / 能力调用）：

```bash
node sdk/xpr-sim.cjs <插件目录> \
  [--event <topic> '<json>'] [--pipeline <Inbound|Outbound> '<json>'] \
  [--command <name> [args]] [--capability <name> '<json>'] [--timeout <ms>]
```

- 收到 `PluginHello` 后回 `HostWelcome`；应答 `HostLog` / `HostConfig*` / `HostStorage*`（内存态）、打印 `HostNotify` / `UiPanelUpdate` 等。
- 其它请求回 `-32601`；不实现业务发送。
- 纯逻辑自测：`node --test --test-isolation=none sdk/xpr-sim.test.cjs`。

## 打包签名（Ed25519）

```bash
node sdk/xprpack.cjs <插件目录> --sign <Ed25519私钥.pem>   # PKCS#8 PEM；可配 --watch
node sdk/xprpack.cjs --verify <文件.xprplugin>            # 签名有效退出 0；无效或未签名退出 1
```

签名写入 `.xprplugin` 头的 `reserved` 区（布局与签名输入见 `protocol/docs/xprplugin-format.md` §1.1）。
