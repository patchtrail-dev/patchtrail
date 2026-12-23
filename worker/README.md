# PatchTrail License Proxy (Cloudflare Workers Free Tier)

Keeps your `CREEM_API_KEY` out of the `.vsix` extension bundle. Fits easily inside Cloudflare Workers Free Tier (100,000 requests/day, ¥0/month).

## Deploy in 3 Commands

```powershell
cd worker
npx --yes wrangler login
npx --yes wrangler secret put CREEM_API_KEY
npx --yes wrangler deploy
```

> Tip: During testing, override `CREEM_API_BASE` to `https://test-api.creem.io/v1` and supply your `creem_test_...` key. Switch to `https://api.creem.io/v1` + `creem_live_...` before launch.

After deploying, paste the returned `https://patchtrail-license-proxy.<subdomain>.workers.dev` URL into `patchtrail.licenseProxyUrl` (and bake it in as the default before publishing).
