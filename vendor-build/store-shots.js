/* Dev tool: builds the Chrome Web Store screenshot set (1280x800 PNGs).

   Phase 1 captures raw popup states through ../preview-handshake.html in
   headless Brave (real wall-clock waits, so the intro shader / privacy wire /
   handshake animations are genuinely mid-flight, exactly as a user sees them).
   Phase 2 composes each capture onto a branded 1280x800 canvas (popup tokens:
   #0a0a0a bg, #ff5c16 accent, Space Grotesk / Inter / JetBrains Mono).

   Usage:  node store-shots.js [shotName ...]     (default: all shots)
   Raw:    ../.preview-shots/store-raw/           (gitignored)
   Output: ../dist/store-assets/NN-name-1280x800.png (gitignored) */
const puppeteer = require('puppeteer-core')
const fs = require('fs')
const path = require('path')
const { execFileSync } = require('child_process')

const BRAVE = '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser'
const ROOT = path.resolve(__dirname, '..')
const PAGE = 'file://' + path.join(ROOT, 'preview-handshake.html')
const RAW = path.join(ROOT, '.preview-shots', 'store-raw')
const OUT = path.join(ROOT, 'dist', 'store-assets')

const fileUrl = (rel) => 'file://' + path.join(ROOT, rel)

// Raw popup captures: 360x600 (the popup's real size) at 3x for crispness.
// delay = wall-clock ms after load, tuned so animations are at their peak.
const SHOTS = {
  '01-live': {
    query: '?screen=live',
    delay: 1600,
    cropBottom: 22, // hide the half-visible leaderboard row at the fold
    kicker: 'Cribble — AI usage tracker',
    title: 'All your AI time,\none score',
    sub: 'XP, streaks and a per-tool breakdown for every AI tool you use — synced to the global leaderboard.'
  },
  '02-privacy': {
    query: '?screen=privacy',
    delay: 5200,
    kicker: 'Privacy by design',
    title: 'Watch the wire',
    sub: 'A built-in inspector shows exactly what leaves your device: a domain and seconds of use. Never your prompts, chats or page content.'
  },
  '03-intro': {
    query: '?screen=welcome',
    delay: 1400,
    kicker: 'Chrome extension',
    title: 'Track your AI usage.\nCompete globally.',
    sub: 'Chat, coding, image, video, voice and music tools — 60+ tracked, one leaderboard.'
  },
  '04-link': {
    query: '?screen=link&reg=3000',
    delay: 2200, // pre-registration: the handshake scene is mid-animation
    kicker: 'Setup in seconds',
    title: 'Link once,\nsync forever',
    sub: 'Pair with your cribble.dev account in one click. Usage batches every 30 seconds, queues offline and retries on its own.'
  }
}

function composeHtml (shot, rawPng) {
  const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;')
  const title = esc(shot.title).replace(/\n/g, '<br>')
  // Raw capture is the popup's 360x600 shown at 664px tall; cropBottom is in
  // raw CSS px, so scale it into display px and clip via the frame.
  const IMG_H = 664
  const frameH = Math.round(IMG_H - (shot.cropBottom || 0) * (IMG_H / 600))
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><style>
  @font-face { font-family: 'Space Grotesk'; src: url('${fileUrl('fonts/SpaceGrotesk-var.woff2')}') format('woff2'); font-weight: 300 700; }
  @font-face { font-family: 'Inter'; src: url('${fileUrl('fonts/Inter-var.woff2')}') format('woff2'); font-weight: 100 900; }
  @font-face { font-family: 'JetBrains Mono'; src: url('${fileUrl('fonts/JetBrainsMono-var.woff2')}') format('woff2'); font-weight: 100 800; }
  * { margin: 0; box-sizing: border-box; }
  html, body { width: 1280px; height: 800px; overflow: hidden; }
  body {
    position: relative;
    display: flex;
    align-items: center;
    background: #0a0a0a;
    color: #f4f1ea;
    font-family: 'Inter', system-ui, sans-serif;
  }
  .glow {
    position: absolute;
    top: 50%; right: 100px;
    width: 980px; height: 980px;
    transform: translate(50%, -50%);
    background: radial-gradient(circle, rgba(255,92,22,0.15) 0%, rgba(255,92,22,0.05) 42%, transparent 68%);
  }
  .hairline-top, .hairline-bottom {
    position: absolute; left: 0; right: 0; height: 1px;
    background: rgba(255,252,245,0.07);
  }
  .hairline-top { top: 44px; }
  .hairline-bottom { bottom: 44px; }
  .copy { position: relative; z-index: 2; flex-shrink: 0; width: 660px; padding-left: 96px; }
  .kicker {
    font-family: 'JetBrains Mono', monospace;
    font-size: 13px; font-weight: 500;
    letter-spacing: 0.22em; text-transform: uppercase;
    color: #ff5c16;
    margin-bottom: 24px;
  }
  h1 {
    font-family: 'Space Grotesk', sans-serif;
    font-size: 54px; font-weight: 650;
    letter-spacing: -0.03em; line-height: 1.06;
    margin-bottom: 22px;
  }
  .sub { font-size: 18px; line-height: 1.55; color: #99938a; max-width: 470px; }
  .foot {
    position: absolute; z-index: 2; left: 96px; bottom: 72px;
    display: flex; align-items: center; gap: 14px;
    font-family: 'JetBrains Mono', monospace;
    font-size: 12px; letter-spacing: 0.14em; color: #5e5951;
  }
  .foot img { width: 26px; height: 26px; }
  .shot { position: relative; z-index: 2; margin-left: auto; margin-right: 104px; }
  .frame {
    height: ${frameH}px;
    overflow: hidden;
    border-radius: 18px;
    border: 1px solid rgba(255,252,245,0.14);
    box-shadow: 0 40px 90px rgba(0,0,0,0.65), 0 0 120px rgba(255,92,22,0.10);
  }
  .frame img { display: block; height: ${IMG_H}px; width: auto; }
</style></head><body>
  <div class="glow"></div>
  <div class="hairline-top"></div><div class="hairline-bottom"></div>
  <div class="copy">
    <div class="kicker">${esc(shot.kicker)}</div>
    <h1>${title}</h1>
    <div class="sub">${esc(shot.sub)}</div>
  </div>
  <div class="foot"><img src="${fileUrl('icons/48x48.png')}">cribble.dev</div>
  <div class="shot"><div class="frame"><img src="file://${rawPng}"></div></div>
</body></html>`
}

async function main () {
  const wanted = process.argv.slice(2)
  const names = wanted.length ? wanted : Object.keys(SHOTS)
  fs.mkdirSync(RAW, { recursive: true })
  fs.mkdirSync(OUT, { recursive: true })

  const browser = await puppeteer.launch({
    executablePath: BRAVE,
    headless: true,
    args: [
      '--no-first-run',
      '--no-default-browser-check',
      '--hide-scrollbars',
      '--allow-file-access-from-files',
      '--use-gl=angle' // WebGL in headless for the intro shader
    ],
    userDataDir: path.join(__dirname, '.profile-shots')
  })

  for (const name of names) {
    const shot = SHOTS[name]
    if (!shot) { console.warn('unknown shot:', name); continue }

    // Phase 1: raw popup capture at its true 360x600, 3x. The compose step
    // renders at 2x, where the 664px popup slot needs 1328 physical rows —
    // a 3x (1800-row) source keeps every step in the chain a downscale.
    const rawPng = path.join(RAW, `${name}.png`)
    const page = await browser.newPage()
    page.on('console', (msg) => {
      if (msg.type() === 'error') console.log(`[${name}]`, msg.text())
    })
    await page.setViewport({ width: 360, height: 600, deviceScaleFactor: 3 })
    const t0 = Date.now()
    await page.goto(PAGE + shot.query)
    const wait = t0 + shot.delay - Date.now()
    if (wait > 0) await new Promise((r) => setTimeout(r, wait))
    await page.screenshot({ path: rawPng })
    await page.close()

    // Phase 2: compose onto the 1280x800 store canvas. The page must be a
    // real file:// document — about:blank (setContent) can't load file://
    // subresources (popup capture, fonts, icon).
    const composePath = path.join(RAW, `${name}-compose.html`)
    fs.writeFileSync(composePath, composeHtml(shot, rawPng))
    // Render at 2x and downscale with sips so text is supersampled — a 1x
    // render is visibly soft on Retina. The store demands exactly 1280x800.
    const canvas = await browser.newPage()
    await canvas.setViewport({ width: 1280, height: 800, deviceScaleFactor: 2 })
    await canvas.goto('file://' + composePath, { waitUntil: 'networkidle0' })
    await canvas.evaluate(() => document.fonts.ready)
    const tmpPng = path.join(RAW, `${name}-2x.png`)
    const outPng = path.join(OUT, `${name}-1280x800.png`)
    await canvas.screenshot({ path: tmpPng })
    await canvas.close()
    execFileSync('sips', ['-z', '800', '1280', tmpPng, '--out', outPng]) // -z takes height, width
    fs.unlinkSync(tmpPng)
    console.log('built', path.relative(ROOT, outPng))
  }

  await browser.close()
}

main().catch((err) => { console.error(err); process.exit(1) })
