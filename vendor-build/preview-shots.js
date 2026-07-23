/* Dev tool: screenshots the popup preview harness in headless Brave with real
   wall-clock waits so animations (intro shader, privacy wire, handshake) play
   exactly as they would for a user. Output: ../.preview-shots/
   Usage: node preview-shots.js [sceneName ...]   (default: all scenes) */
const puppeteer = require('puppeteer-core')
const path = require('path')

const BRAVE = '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser'
const PAGE = 'file://' + path.resolve(__dirname, '../preview-handshake.html')
const OUT = path.resolve(__dirname, '../.preview-shots')

const SCENES = {
  intro:     { url: PAGE + '?screen=welcome',          delays: [900, 1700, 3400] },
  'intro-light': { url: PAGE + '?screen=welcome&theme=light', delays: [1400] },
  privacy:   { url: PAGE + '?screen=privacy',          delays: [2600, 5200, 8200] },
  'privacy-light': { url: PAGE + '?screen=privacy&theme=light', delays: [5200] },
  live:      { url: PAGE + '?screen=live',             delays: [1500] },
  handshake: { url: PAGE + '?screen=link&reg=3000',    delays: [8200, 11500] }
}

async function main () {
  const wanted = process.argv.slice(2)
  const names = wanted.length ? wanted : Object.keys(SCENES)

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
    const scene = SCENES[name]
    if (!scene) { console.warn('unknown scene:', name); continue }
    const page = await browser.newPage()
    page.on('console', (msg) => {
      if (msg.type() === 'error') console.log(`[${name}]`, msg.text())
    })
    await page.setViewport({ width: 360, height: 720, deviceScaleFactor: 2 })
    await page.goto(scene.url)
    const t0 = Date.now()
    for (const d of scene.delays) {
      const wait = t0 + d - Date.now()
      if (wait > 0) await new Promise((r) => setTimeout(r, wait))
      await page.screenshot({ path: `${OUT}/${name}-${d}.png` })
      console.log(`shot ${name}-${d}`)
    }
    await page.close()
  }

  await browser.close()
}

main().catch((err) => { console.error(err); process.exit(1) })
