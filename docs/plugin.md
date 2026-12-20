# TYChat 插件规范 v1

TYChat 主程序只负责**聊天客户端**。服务端（Hub）等附加能力以**插件**形式安装到 `ExPlugin` 目录，由主程序在启动时扫描加载。

> **本文的范围**：插件的**目录结构与清单字段**（`plugin.json`）。
> 运行期契约（RPC 方法 / 事件 / 权限 / 槽位）见 [plugin-api.md](https://github.com/TYChat-org/tychat-protocol/blob/main/docs/plugin-api.md)；
> 想直接写一个插件，看 [plugin-guide.md](plugin-guide.md)；
> 内核设计与里程碑见 [plugin-kernel-v1.md](https://github.com/TYChat-org/tychat-client/blob/main/docs/plugin-kernel-v1.md)。

---

## 1. 目录结构

```
<TYChat 安装目录>\
├── tychat.exe
├── Qt6*.dll
├── Uninstall.exe
└── ExPlugin\                    ← 插件根目录
    └── hub\                     ← 一个插件一个子目录
        ├── plugin.json          ← 必需：插件清单
        ├── TYChat-backend.exe
        ├── node\node.exe
        └── server\*.js
```

- `ExPlugin` 目录随主程序安装创建，默认为空
- 每个插件是 `ExPlugin` 下的一个**子目录**
- 插件目录名建议与 `plugin.json` 的 `id` 一致（不强制）
- 插件之间互相独立，删掉某个目录即卸载该插件

---

## 2. plugin.json

```json
{
  "id": "hub",
  "name": "TYChat 服务端",
  "version": "0.1.0",
  "type": "server",
  "entry": "TYChat-backend.exe",
  "description": "内置 Hub，让本机成为聊天服务器",
  "author": "neolxsky"
}
```

| 字段 | 必需 | 说明 |
|---|---|---|
| `id` | 是 | 插件唯一标识：1–64 个字母/数字/连字符/下划线（字母含 Unicode，不强制小写；官方样本有 `ExPluginManager` 这类驼峰 id） |
| `name` | 是 | 显示名称 |
| `version` | 是 | 语义化版本 |
| `type` | 是 | 插件类型，见第 3 节 |
| `entry` | 是 | 相对插件目录的可执行文件，主程序据此启动 |
| `description` | 否 | 一句话说明 |
| `author` | 否 | 作者 |

主程序扫描时**校验失败就跳过该插件**，不影响其它插件和主程序本身。

### 2.1 契约版本（apiVersion，XPR 内核）

主程序内置的插件内核自 v1.2 起名为 **XPR**，契约版本 `apiVersion = 1`。

```json
{
  "apiVersion": 1,
  "id": "hub",
  "name": "TYChat 服务端",
  "version": "0.2.0",
  "runtime": {
    "type": "process",
    "entry": "TYChat-backend.exe",
    "args": ["--host-bridge"],
    "readyTimeoutMs": 5000
  },
  "requires": { "hostApi": 1, "plugins": [] },
  "permissions": ["FsReadPlugin", "NetListen:8418"],
  "contributes": {
    "capabilities": ["service.hub"],
    "menus": [{ "label": "启动服务端", "action": "launch" }],
    "panels": [{ "title": "服务端", "renderer": "html", "file": "panel.html" }]
  },
  "subscriptions": ["ChatMessageInbound"]
}
```

| 规则 | 说明 |
|---|---|
| `apiVersion` | 可选。**缺失按 1 处理并标记 legacy**；大于内核支持版本时拒绝加载 |
| `runtime.type` | `process`（独立进程）/ `in-process`（内置）。取代第 3 节的 `type` |
| `type` | v1 字段，仍接受；`server` / `tool` / `builtin` 会自动映射成等价能力 |
| `contributes` | 取代 `ui`：`menus` / `panels` / `capabilities` / `pipelines` |
| 未知字段 | 一律忽略，保证向前兼容 |

> v2 清单的**运行期能力**（RPC 方法、事件订阅、槽位、权限拦截）已由内核实现并生效：`subscriptions` 决定事件投递，`permissions` 按逐项授权约束宿主调用（2026-12-21 更新；此前「尚在开发中/暂不生效」的说明已过时）。
> 完整设计见 [plugin-kernel-v1.md](https://github.com/TYChat-org/tychat-client/blob/main/docs/plugin-kernel-v1.md)。

---

## 3. 插件类型

| type | 含义 | 主程序行为 |
|---|---|---|
| `server` | 提供聊天服务端 | 声明 `ui.menuTitle` 时菜单收进独立顶级菜单；否则在「服务」菜单显示「启动服务端」 |
| `tool` | 辅助工具 | 预留，当前不加载 |
| `builtin` | **官方内置插件** | 没有独立进程，`entry` 可为空，界面由主程序渲染 |

---

## 3.5 UI 注入

插件可以在 `plugin.json` 里声明要往主程序界面里加什么，主程序负责渲染。
**插件不需要写任何界面代码**。

```json
{
  "ui": {
    "menu": [
      { "label": "启动服务端", "action": "launch" },
      { "label": "打开数据目录", "action": "open", "target": "%APPDATA%\\TYChat" }
    ],
    "panel": {
      "title": "服务端",
      "file": "panel.html"
    }
  }
}
```

### menu（菜单项）

默认情况下，主程序会把它们加到顶部「服务」菜单里，按数组顺序排列。

**声明 `ui.menuTitle` 后**，本插件的菜单项不再进「服务」菜单，而是单独组成一个
以该标题命名的**顶级菜单**（例：Hub 插件的「服务端」）。这适合"服务端管理"这类
需要独立入口的功能块：

```json
{
  "ui": {
    "menuTitle": "服务端",
    "menu": [
      { "label": "启动服务端", "action": "launch" },
      { "label": "停止服务端", "action": "stop" },
      { "label": "重启服务端", "action": "restart" },
      { "label": "-" },
      { "label": "运行状态…", "action": "status" },
      { "label": "-" },
      { "label": "打开数据目录", "action": "open", "target": "%APPDATA%\\TYChat" },
      { "label": "打开插件目录", "action": "open", "target": "%PLUGINDIR%" }
    ]
  }
}
```

| action | 行为 | target |
|---|---|---|
| `launch` | 启动插件的 `entry` | 忽略 |
| `stop` | 停止该插件进程（受管插件） | 忽略 |
| `restart` | 重启插件进程 | 忽略 |
| `status` | 弹出运行状态：状态、PID、最近 12 行日志 | 忽略 |
| `open` | 用系统默认程序打开 | 文件/目录路径，支持变量 |
| `url` | 用浏览器打开 | URL |
| `message` | 弹提示框 | 提示文本 |

- `label` 写成 `-` 时渲染为分隔线（不触发任何动作）。
- `stop` / `restart` / `status` 只对**进程型插件**有意义；内置插件没有进程，调用会给出提示。
- **菜单项会按运行状态自动置灰**：`launch` 在插件运行中不可点，`stop` / `restart` 在未运行时不可点；
  `open` / `url` / `message` / `status` 始终可用。

### statusFile（运行状态文件）

插件运行时可以把自身状态写成 JSON，主程序「运行状态」动作会读取并展示，**插件不需要写任何 UI 代码**：

```json
{
  "ui": {
    "statusFile": "%APPDATA%\\TYChat\\hub.state"
  }
}
```

Hub 插件就是这么做的——启动时把端口、邀请码、PID 写进 `hub.state`，点「服务端 → 运行状态…」就能看到：

```
运行状态：
  pid：12345
  name：研发部
  port：8418
  invite：ABC123
  discovery：公开
  db：C:\Users\...\TYChat\tychat.db
  started：2026-12-14 18:30:00
```

规则：

- 路径支持与菜单 target 相同的变量（`%APPDATA%`、`%PLUGINDIR%` 等），加载清单时就展开
- 文件不存在或不是合法 JSON 时静默忽略，不影响插件运行
- 写文件是插件的责任；主程序只读

`target` 支持的变量：`%PLUGINDIR%`（插件自己所在目录）、`%APPDATA%`、`%LOCALAPPDATA%`、
`%PROGRAMFILES%`、`%PROGRAMFILES(X86)%`、`%USERPROFILE%`、`%TEMP%`。

> `%PLUGINDIR%` 展开发生在打开动作那一刻，因此插件不需要知道安装位置——无论装到
> `C:\Program Files\TYChat` 还是自定义目录都成立。

未声明 `ui.menu` 时，`type: "server"` 的插件会得到一个默认的「启动服务端」菜单项。

### panel（侧栏面板）

主程序右侧的标签页会多出一个面板。`panel.type` 决定渲染方式：

| type | 渲染方式 | 需要的字段 |
|---|---|---|
| `html`（默认） | `QTextBrowser` 渲染 HTML | `file` |
| `plugin-manager` | **主程序原生的插件管理界面** | 无 |

- `html` 面板：`file` 相对插件目录，支持基础 HTML/CSS（**不支持 JavaScript**）；文件不存在则忽略该面板
- `plugin-manager` 面板：由主程序绘制，提供插件列表、启用/禁用、备份、还原、删除、安装
- `title` 最多显示 12 个字符

### 内置插件：ExPluginManager

安装包自带 `ExPlugin/ExPluginManager/`，是一个 `type: "builtin"` 的官方插件：

```json
{
  "id": "ExPluginManager",
  "name": "插件管理",
  "type": "builtin",
  "entry": "",
  "ui": { "panel": { "title": "插件", "type": "plugin-manager" } }
}
```

它没有独立进程，`ui.panel.type = "plugin-manager"` 触发主程序渲染原生管理界面：

| 功能 | 说明 |
|---|---|
| 列出 | 表格显示名称、版本、类型、启用状态 |
| 启用/禁用 | 目录名加 `_disabled_` 前缀，扫描时跳过 |
| 备份 | 复制到 `ExPlugin/.backups/<id>-<时间戳>/` |
| 还原 | 从备份列表选择恢复，覆盖当前目录 |
| 删除 | 删除插件目录（内置插件不可删） |
| 安装 | 选择外部插件目录导入 |
| 打开目录 | 资源管理器定位到插件目录 |

### 安全约束

- `entry` 与面板文件都必须位于插件目录内，路径穿越会被拒绝
- 插件声明的 UI 只是数据，主程序不会执行插件提供的任何脚本

## 4. 加载时机

主程序启动时：

1. 定位 `ExPlugin` 目录（相对于 `tychat.exe` 所在目录）
2. 遍历每个子目录，读取 `plugin.json`
3. 校验字段，解析出 `PluginInfo`
4. 按 `type` 注册到对应入口

扫描是**只读**的，不会执行插件代码，也不会修改插件目录。

---

## 5. 启动插件

主程序通过 `QProcess` 启动 `<插件目录>/<entry>` 并**托管**它：

- 工作目录设为插件目录
- 子进程由内核管理，不阻塞主程序
- `stdout` / `stderr` 收进插件面板的日志区（每插件保留最近 2000 行）
- 启动后立即关闭子进程的 stdin：GUI 进程没有控制台，交互式插件读 stdin 会永久阻塞
- 插件面板可「停止 / 重启」；停止顺序为 `HostShutdown` → 3 s 后 terminate → 再 2 s 后 kill
- 崩溃后按 1s / 2s / 3s 退避自动重启，60 秒内超过 3 次则熔断为「失败」，不再自动重启
- **主程序退出时会一并停止插件进程**（与 v1.2 之前「退出不影响插件」不同）

---

## 6. Hub 插件

`hub` 插件即 TYChat 服务端，结构与主程序解耦：

```
ExPlugin\hub\
├── plugin.json
├── TYChat-backend.exe      启动器（交互式收集配置）
├── node\node.exe           Node 运行时
└── server\*.js             服务端代码
```

它有自己的安装程序 `TYChat-Hub-Setup.exe`：

1. 自动查找 TYChat 主程序安装目录（注册表 + 常见路径）
2. 找不到时提示手动指定
3. 把上述文件解压到 `<主程序目录>\ExPlugin\hub\`
4. 不创建独立快捷方式（入口在主程序里）

---

## 7. 版本兼容

- 插件清单里的 `version` 与主程序版本**不做强制匹配**
- 将来如需要，可增加 `minAppVersion` 字段做校验
- 当前阶段：字段未知即忽略，保证向前兼容

---

## 8. 卸载

- **卸载主程序**：`ExPlugin` 目录随安装目录一起删除
- **只卸载某个插件**：直接删掉 `ExPlugin\<id>` 目录即可；或在主程序「插件」页点删除
- **禁用而不删除**：把目录改名为 `_disabled_<id>`（插件管理页会代为处理），重启后不再加载
- **备份**：插件管理页可把插件复制到 `ExPlugin/.backups/<id>-<时间戳>/`，随时还原
- Hub 插件的独立安装程序提供「卸载插件」选项，仅删除 `ExPlugin\hub`
- `ExPluginManager`（内置）不可删除、不可禁用；目录被手工删除后「插件」页会消失，重装客户端即可恢复

---

## 9. 变更记录

| 版本 | 日期 | 变更 |
|---|---|---|
| v1 | 2026-12-13 | 初版：目录规范、plugin.json 字段、类型、加载时机 |
| v1.1 | 2026-12-13 | 增加 `builtin` 类型、`ui.panel.type`、ExPluginManager 内置插件 |
| v1.2 | 2026-12-14 | 内核重构为 XPR（`apiVersion = 1`）：解析 v2 清单（`runtime` / `contributes` / `requires` / `permissions` / `subscriptions`），v1 清单零改动继续可用；新增面板路径越界防护；插件 id 重复时只登记先扫描到的那个 |
| v1.3 | 2026-12-14 | 插件改为**受管进程**：日志区、停止/重启、崩溃退避重启与熔断；新增 `runtime.stdio`（默认 `inherit`，`rpc` 才桥接 NDJSON）；面板增加启动/停止/重启按钮；主程序退出时停止插件 |
| v1.4 | 2026-12-14 | 菜单注入支持 `ui.menuTitle`：插件菜单可单独组成顶级菜单（Hub 插件改为「服务端」菜单，含启动/停止/重启/状态/打开目录）；新增 `stop`/`restart`/`status` 动作、`-` 分隔线、`%PLUGINDIR%` 变量 |
| v1.5 | 2026-12-14 | 新增 `ui.statusFile`（插件运行状态由主程序读取展示）；菜单项按运行状态自动置灰；Hub 插件记住上次配置，启动时一键复用 |
| v1.6 | 2026-12-14 | Hub 插件的配置/数据库/状态/文件统一改到 `<插件目录>\settings\`，不再依赖 `%APPDATA%`；程序目录不可写时自动回退到 `%APPDATA%\TYChat`；数据库路径自动清理引号、转绝对路径并做可写自检 |
