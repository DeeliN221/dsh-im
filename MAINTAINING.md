# Maintaining this fork

The upstream project is [xmanrui/dsh-im](https://github.com/xmanrui/dsh-im). See `UPSTREAM.md` and `THIRD_PARTY_NOTICES.md` for attribution and redistribution terms.

Build the complete Host and client with `npm run build:full`. Run `npm test` and `node scripts/verify-package.mjs` before packaging. The package lifecycle also builds both entry points when you run `npm pack`.

The QQ provisioning connector is an external dependency. Check its distribution terms before including it in a redistribution artifact.

## Sync record / 同步记录

The fork follows upstream releases and carries a `-zzl.N` suffix, where N restarts at 1 for each new upstream version and increments for further local builds on the same one. `lib/` is rebuilt from `plugin-src`, never committed (untracked since `c31c5890`, ignored since `75c54dc0`), so a sync commit carries source only and the `post-commit` hook rebuilds and propagates it.

Each row is added by the commit that landed that sync, so the local landing commit is the one that introduced the row (`git log -p -- MAINTAINING.md`). The `合并 sha` column pins the upstream head that was merged against.

| 上游版本 Upstream | 合并 sha Merge | 日期 Date | 门禁结果 Gates |
|---|---|---|---|
| 5.14.0 | `88a27c00`（基点 merge base `ab17e1c9`） | 2026-12-14 | `npm ci` ✅（上游锁文件）· `npm run build` ✅ 两次连编 sha256 一致 · `node scripts/verify-package.mjs` ✅ · `npm test` ❌ 27 例失败，对基线 30 例零新增（属已批准的既有红门禁） |
| 5.14.1 | `608e46cf`（基点 merge base `88a27c00`） | 2026-12-21 | `npm ci` ✅（上游锁文件）· `npm run build` ✅ 两次连编 sha256 一致 · `node scripts/verify-package.mjs` ✅ · `npm test` ❌ 5703 项中 21 例失败、5 取消、1 跳过，对基线 23 例零新增（属已批准的既有红门禁）；#718 新用例在夹具中显式使用 `queue`，适配本地默认值 |
