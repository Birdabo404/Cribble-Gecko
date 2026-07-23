/* One-off: screenshot the live-screen settings drawer with the API host row. */
const puppeteer = require('puppeteer-core')
const path = require('path')

const BRAVE = '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser'
const PAGE = 'file://' + path.resolve(__dirname, '../preview-handshake.html') + '?screen=live'
const OUT = path.resolve(__dirname, '../.preview-shots')

async function main () {
  const browser = await puppeteer.launch({
    executablePath: BRAVE,
    headless: true,
    args: ['--no-first-run', '--no-default-browser-check', '--hide-scrollbars', '--allow-file-access-from-files'],
    userDataDir: path.join(__dirname, '.profile-shots')
  })

  const page = await browser.newPage()
  page.on('console', (msg) => {
    if (msg.type() === 'error') console.log('[settings]', msg.text())
  })
  await page.setViewport({ width: 360, height: 720, deviceScaleFactor: 2 })
  await page.goto(PAGE)
  await new Promise((r) => setTimeout(r, 1200))

  await page.click('#settingsBtn')
  await new Promise((r) => setTimeout(r, 500))
  await page.screenshot({ path: `${OUT}/settings-prod.png` })
  console.log('shot settings-prod')

  await page.click('#apiSegmented button[data-api-pick="http://localhost:3000"]')
  await new Promise((r) => setTimeout(r, 700))
  await page.screenshot({ path: `${OUT}/settings-localhost.png` })
  console.log('shot settings-localhost')

  await browser.close()
}

main().catch((err) => { console.error(err); process.exit(1) })
