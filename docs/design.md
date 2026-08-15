# dsh-plugin-backup 设计文档

- 日期：2025-06（会话内）
- 状态：已批准并实现

## 目标

一个 DSH 插件（bundle 形态，装进 web profile）：
- **一键导出**：把当前已安装的第三方插件导出为 JSON 快照（浏览器下载）
- **一键还原**：从 JSON 快照增量还原——已安装的跳过，缺失的重新安装

## 安装态数据源（只读官方机制，与 plugin-console 一致）

| 来源 | 内容 |
|---|---|
| `~/.dsh/profiles/web/package.json` | `dependencies`（包名→安装源串）+ `dsh.profile.bundles`（bundle 层栈） |
| `~/.dsh/profiles/web/cordis.patch.yml` | `- insert:` 行（非 bundle 插件）+ `disabled: true/false` 标记 |
| bundle 自带 `cordis.patch.yml`（node_modules 内） | 挂载 id（还原 disabled 标记用） |

排除项：官方命名空间（`@deepseek-ai/*`、`@cordisjs/*`、`cordis:*`）、无依赖源的模板/内置层。

## JSON 快照结构（version 1）

```json
{
  "version": 1,
  "exportedAt": "ISO-8601",
  "plugins": [
    { "name": "@dsh-external/dsh-usage-meter", "kind": "bundle", "source": "link:C:/Users/yanzh/dsh-usage-plugin", "id": "dsh-usage-meter", "disabled": false },
    { "name": "dsh-xxx", "kind": "plugin", "source": "dsh-xxx", "id": "dsh-xxx", "disabled": true }
  ]
}
```

`source` 即安装源串（`github:user/repo#ref` / `link:本地路径` / 版本号），还原时直接 `pnpm add <source>`。

## Host 半（lib/index.mjs，Node）

路由（`webServer.register`，prefix `/api/plugin-backup`）：
- `GET  /api/plugin-backup/export` → `{ ok, snapshot }`
- `POST /api/plugin-backup/restore`（body `{ snapshot }` 或裸快照）→ `{ ok, results: [{name, kind, status, message}] }`

增量还原算法：
1. `kind: bundle`：name 已在 `dependencies`（或源串已解析到依赖）→ `skipped`；否则 `pnpm add <source>` + reconcile 层栈 → `installed`（提示重启 web 生效）
2. `kind: plugin`：insert 行（按 id 或 name）已存在 → `skipped`；否则 `pnpm add <name>`，若包声明 `dsh.bundle` → 进层栈，否则 `writeInsertRow(id, name)`（配置 HMR 实时挂载）
3. 快照标 `disabled: true` 的条目 → 补写 disabled 标记
4. 官方/内置条目 → `skipped`；pnpm 失败 → `failed`（带输出尾部）

复用 plugin-console 已验证的机制：`readInsertRows` / `writeInsertRow` / `readUiPlugins` / `writeUiPluginDisabled` / `reconcileBundles` / `runPnpm` / `resolveInstalledName`。

## Client 半（lib/index.js，浏览器）

设置页 `settings.section` 插槽（id `plugin-backup`，order 61，label「插件备份」），仿 plugin-console 面板：
- 「导出 JSON」→ fetch export → Blob 下载 `dsh-plugins-<时间戳>.json`
- 「导入还原」→ 文件选择器 → 校验 JSON 结构 → `confirm` → POST restore → 逐项结果（已安装/已跳过/失败，颜色区分）
- 全部 token 走 `--dsw-alias-*`，零 CSS 依赖

## 安全与限制

- 0 patch：只做官方机制（pnpm add + reconcile + patch 行），不碰官方代码
- 还原是增量：不会卸载现有插件、不会改动无关配置
- 本地路径源（`link:`）跨机器还原会 `failed`（路径不存在）——符合预期，提示明确
- bundle 类安装/卸载需重启 web 生效；非 bundle 即时生效

## 验收

- [x] `node --check` 两个 lib 文件通过
- [x] 冒烟测试：导出 11 个第三方 bundle 插件（源串/id/disabled 正确）；空快照、坏 JSON、缺字段、官方条目各分支正确
- [x] 修复：`resolveDshHome` 改用 `os.homedir()`（与官方 dsh-home-paths 一致）——服务器环境 `DSH_HOME` 空、`HOME=C:\tmp` 时原实现会解析到 `C:\tmp\.dsh` 导致空导出（已复现并修复，模拟服务器环境下验证导出正常）
- [x] 安装进 web profile（`pnpm add link:...` + `dsh.profile.bundles` 层栈 + junction 就位 + 导入检查通过）
- [x] `runPnpm` 修复：win32 下解析 `pnpm.cmd` 全路径（PATH 搜索 + `%APPDATA%\npm` 兜底）+ `shell: true`（官方 CLI 同款）
- [ ] 重启 web 后：设置页「插件备份」面板导出返回完整插件列表（当前挂载的是旧模块 + 一次失败 toggle 留下的运行时禁用态，重启即恢复）
