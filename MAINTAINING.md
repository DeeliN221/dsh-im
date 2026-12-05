# 自维护 fork 说明

本仓库是 `xmanrui/dsh-im` 的自维护 fork。**只单向拉取上游更新，在本地解决兼容与缺陷；不向上游提交 PR，也不向上游推送任何分支。**（2026-12-01 用户决定：上游审阅不会发生，自己维护即可。）

## 分支与发布

| 项 | 约定 |
|---|---|
| `main` | 自维护主干，包含本地补丁；日常同步上游后在此解决冲突 |
| `fix/*` | 一次性修复分支，验证后快进合入 `main` |
| tag `vX.Y.Z` | 正式发布点（纯数字版本号）；发布产物见本文「发布流程」 |
| 上游 | remote `upstream` = `https://github.com/xmanrui/dsh-im.git`，**只 fetch 不 push** |

## 已发布的版本

| 版本 | 所在提交 | 状态 |
|---|---|---|
| `v5.10.1` | 发布分支 `fix/cordis-4-1-root-5.10.1`（基于上游 `v5.10.0` tag + root-context 修复） | home 生产在跑这一版（Release 资产已校验） |
| 后续版本 | 从 `main` 出（`main` 已含同一修复） | 未发布 |

## 本地补丁清单（相对上游）

| 文件 | 改动 | 原因 |
|---|---|---|
| `src/channels/shared/harness-client.mjs` | `createSession` 在默认 IM 目录先查 Host 已注册的工作区：已注册则用 `workspaceId` 建会话，未注册仍用 `cwd`（未分组）；`workspaceId()` 复用同一查找 | 默认目录已注册为 Host 工作区时，新会话应挂进该工作区而不是一直留在「未分组」 |
| `test/default-workspace.test.mjs` | 覆盖已注册／未注册默认目录两种建会话路径 | 同上 |
| `README.md`、`docs/bot-commands.md` | 记录上述行为（`README.en.md` 的英文对应段落尚未补，属已知缺口） | 同上 |
| `plugin-src/client/session-channel-logos.js` | 标题渠道图标同时识别 Host 新版「外层标题 span + 内层 marquee span」结构；内层只允许单个纯文本节点 | DSH 0.2.3 把标题文字包进内层动画 span，旧适配只认单层纯文本，图标失效后标题退回「渠道名 · 」文字前缀 |
| `test/browser/session-channel-logos.fixture.js` | 覆盖包裹结构与「包裹内含标记」两种情况（真实 Chromium 校验） | 同上 |
| `lib/index.js`、`lib/client.js` | 重建产物 | 保持仓库内提交产物与源码一致 |
| `MAINTAINING.md` | 本文件（上游没有） | fork 模型、补丁清单与发布流程 |

> Cordis 根上下文补丁（原 `plugin-src/host/root-context.mjs`、5 处调用点与 `test/host-root-context.test.mjs`）自 2026-12-03 同步起不再本地维护：上游 `v5.11.0` 以 `plugin-src/host/root-scope.mjs`（`Symbol.for('cordis.root')` + 受保护的旧 `ctx.root` 回退）实现了等价修复，本 fork 直接采纳上游版本。

## 同步记录

| 日期 | 合入范围 | 处理 |
|---|---|---|
| 2026-12-03 | `upstream/main` 50 个提交（`793ce61b`，v5.11.0） | 根上下文修复与上游等价，采纳上游 `root-scope.mjs` 并删除本地 `root-context.mjs`、其测试与 CHANGELOG 条目；`CHANGELOG.md` 取上游原文；`lib/` 按上游锁文件（`ws 8.23.1`）重建；保留默认目录工作区分组补丁（`26871610`）与本仓库文档提交（`a54d20ce`、`b46224ca`）。合并提交 `cbabd8bc`，合入前 `main` 为 `26871610`。全量 5211 项测试 0 失败。 |

## 同步上游（单向）

```sh
git fetch upstream
git checkout -b sync/upstream-YYYYMMDD main
git merge upstream/main            # 解决冲突：上游已有等价实现时采纳上游、删除本地副本
npm ci && npm run check            # 构建 + 全量测试（约 5210 项）+ 包体校验
git checkout main && git merge --ff-only sync/upstream-YYYYMMDD
git branch -d sync/upstream-YYYYMMDD
git push origin main
```

- `lib/` 是提交进仓库的产物，冲突时不要手工合并：先按上游锁文件 `npm ci`，再用 `npm run build` 重建；`lib/index.js` 需与本机构建逐字节一致（CI 会校验）。
- 提交 `lib/index.js`（约 10 MB）需 `DSH_HOOK_MAX_MB=20 git commit …`，否则 pre-commit 的体积上限会拦下；不要用 `--no-verify`。
- 本机 `/tmp` 若残留 root 拥有的测试临时文件（`unused-email-binding*.json`、`dsh-feishu-host-test/`），email/feishu 会有 4 项环境性失败；用私有 `/tmp` 跑全量：
  `unshare -rm sh -c 'mount -t tmpfs tmpfs /tmp; npm test'`。

## 发布流程

1. 版本号纯数字递增（`package.json`），并补 `dsh.compatibility.dshReleases` 中已验证的 DSH 版本。
2. `npm pack` 产出 `dsh-im-X.Y.Z.tgz`；生成 `SHA256SUMS` 与 `release-manifest.json`（含 commit、tag、tarball sha256、bytes、entries、artifacts 逐文件 sha256）。
3. `gh release create vX.Y.Z`（仓库 `DeeliN221/dsh-im`）上传三件产物；GitHub 资产 digest 必须与 manifest 一致。
4. 设备安装：解包 tarball → `npm install --omit=dev --ignore-scripts` → profile 依赖改 `link:<安装目录>` → `node_modules` 软链与 `plugin-links.json` 同步 → 重启 DSH。
   注意：本机 profile 依赖树含未发布的 `@deepseek-ai/dsh-acp-app@0.2.16`，`dsh plugin add` 会因 pnpm 全量解析失败而不可用，故走本地 link。
5. 验收：`/api/dsh-im/<channel>` 的 `connection.status`、页面客户端包版本、日志无 `<channel>-startup-failed`；保留回滚脚本与备份。

## 禁止

- 向 `xmanrui/dsh-im` 提交 PR 或推送分支。
- 在设备上直接改插件文件（只能安装 Release 的同一份字节）。
