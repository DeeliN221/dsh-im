# Maintaining this fork

The upstream project is [xmanrui/dsh-im](https://github.com/xmanrui/dsh-im). See `UPSTREAM.md` and `THIRD_PARTY_NOTICES.md` for attribution and redistribution terms.

Build the complete Host and client with `npm run build:full`. Run `npm test` and `node scripts/verify-package.mjs` before packaging. The package lifecycle also builds both entry points when you run `npm pack`.

The QQ provisioning connector is an external dependency. Check its distribution terms before including it in a redistribution artifact.
