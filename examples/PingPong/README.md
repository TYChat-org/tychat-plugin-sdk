# PingPong —— XPR 最小示例插件

收到 `!ping` 自动回 `pong`，演示「事件订阅 + RPC 代发消息」这条最小闭环。

## 怎么用

1. 把本目录整个复制到 `<TYChat 安装目录>/ExPlugin/PingPong/`
2. 把 `node.exe` 也放进该目录（可从 `dist/TYChat-Hub-Plugin/node/` 复制）
3. 打开「插件」面板 → 选中「乒乓」→ **启动**
4. 在任意会话里发 `!ping`
5. 你会收到自己发出的 `pong`，日志区能看到握手与代发记录

目录应长这样：

```
ExPlugin/PingPong/
├── plugin.json
├── main.cjs
└── node.exe
```

## 它演示了什么

| 能力 | 位置 |
|---|---|
| `apiVersion` 声明与 `PluginHello` 握手 | `main.cjs` 末尾 |
| 事件订阅（清单 `subscriptions`） | `plugin.json` |
| `ChatSendAsUser` 代发消息（内核强制注入 `via`） | `main.cjs` 的 `!ping` 分支 |
| 日志走 stderr | 全程 `process.stderr` |
| 响应内核请求（`HostPing` / `HostShutdown`） | `msg.id !== undefined` 分支 |

## 注意

- `stdout` **只能**输出协议帧；调试信息一律走 `stderr`，否则会被当成协议帧。
- 回包必须带与请求相同的 `id`。
- 未在清单 `permissions` 里声明的权限，当前版本（M2）只记录不拦截，M4 起会真正拒绝。
