# Cribble-Gecko

Firefox port of [Cribble](https://cribble.dev). Tracks time on AI tools and syncs it to the dashboard — domains and duration only, never prompts.

Firefox 140+ / Android 142+.

Load: `about:debugging` → **Load Temporary Add-on** → `manifest.json`

```bash
node scripts/package-store.mjs   # dist/cribble-gecko-v<version>-amo.zip
```
