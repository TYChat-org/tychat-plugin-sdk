# TYChat 插件规范 v1

TYChat 主程序只负责**聊天客户端**。服务端（Hub）等附加能力以**插件**形式安装到 `ExPlugin` 目录，由主程序在启动时扫描加载。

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
| `id` | 是 | 插件唯一标识，小写字母/数字/连字符 |
| `name` | 是 | 显示名称 |
| `version` | 是 | 语义化版本 |
| `type` | 是 | 插件类型，见第 3 节 |
| `entry` | 是 | 相对插件目录的可执行文件，主程序据此启动 |
| `description` | 否 | 一句话说明 |
| `author` | 否 | 作者 |

主程序扫描时**校验失败就跳过该插件**，不影响其它插件和主程序本身。

---

## 3. 插件类型

| type | 含义 | 主程序行为 |
|---|---|---|
| `server` | 提供聊天服务端 | 在「服务」菜单显示「启动服务端」入口 |
| `tool` | 辅助工具 | 预留，当前不加载 |

---

## 4. 加载时机

主程序启动时：

1. 定位 `ExPlugin` 目录（相对于 `tychat.exe` 所在目录）
2. 遍历每个子目录，读取 `plugin.json`
3. 校验字段，解析出 `PluginInfo`
4. 按 `type` 注册到对应入口

扫描是**只读**的，不会执行插件代码，也不会修改插件目录。

---

## 5. 启动插件

主程序通过 `QProcess` 启动 `<插件目录>/<entry>`：

- 工作目录设为**插件目录**
- 子进程独立运行，不阻塞主程序
- 主程序退出不影响已启动的插件
- 插件退出后主程序不做处理（用户可再次启动）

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
- **只卸载某个插件**：直接删掉 `ExPlugin\<id>` 目录即可
- Hub 插件的独立安装程序提供「卸载插件」选项，仅删除 `ExPlugin\hub`

---

## 9. 变更记录

| 版本 | 日期 | 变更 |
|---|---|---|
| v1 | 2026-12-13 | 初版：目录规范、plugin.json 字段、类型、加载时机 |
