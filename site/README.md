# Emberstage for OBS operator guide

Static post-install usage guide covering Scripture, Songs, Text, Media, Cameras, and streaming, with annotated screenshots, plans, and provider availability.

## Files

- `index.html`
- `styles.css`
- `script.js`
- `brand/` — self-contained site branding
- `screenshots/` — annotated local-tool and streaming captures
- `privacy.html`, `terms.html`, `legal.css` — owner-approved legal pages

## Local serve

From the `site/` directory:

```bash
python3 -m http.server 4173
```

Then open:

```text
http://localhost:4173
```

## Notes

- Plain HTML, CSS, and JS only
- No external frameworks; the legal pages load the approved Google Fonts
- Screenshots use synthetic example state; camera thumbnails are illustrative, not live hardware
- The guide is not connected to OBS, providers, billing, or accounts
- Do not upload the repository or runtime configuration. This operator-guide directory is not the authoritative source of the current live marketing homepage; do not replace that homepage with a bulk directory upload.

## Legal-page publication — 30 November 2026

- Public pages: <https://emberstage.live/privacy> and <https://emberstage.live/terms>.
- Approved source: `a34e3585061c4b6f1e8461f870a8128dc8554c29`; Google Stitch project `8643902531629831640`, screen `dfe01de191574ff783e966233bfbe74f`.
- Cloudflare Pages project `emberstage`, account `f21a69cc332850946af3ef0eda93a2b2`, production branch `main`.
- Live deployment: `d6fe9470-ee2e-49f5-8063-d59df5265907`. Verified preview: `9340edbb-8143-44db-adc1-d07db959b798`. Previous deployment `2ea0abd7-551c-4e0d-9155-73320a9c275f` is retained; no rollback was executed.
- The overlay preserves all 11 other live asset hashes. The homepage differs only in its existing Privacy Policy and Terms of Service `href` values. The three legal assets bring the manifest to 15 entries. Custom-domain configuration, portal backend, database and SES were not changed by this publication.
- Checks: approved paragraphs and anchors, exact preview/source bytes, unchanged hosting security headers, loaded typography and desktop/mobile rendering, working mobile menu, and public HTTP 200 with both homepage links bound to the new pages.

For another scoped overlay, start from the authoritative deployment's `files` map and preserve unrelated hashes. Direct-upload asset keys use the SDK's BLAKE3 hash of base64 file bytes plus the extension **without the dot**, truncated to 32 hexadecimal characters. Publish and inspect a preview before creating a production deployment. Do not migrate this Pages project to Workers as part of a legal-page update.
