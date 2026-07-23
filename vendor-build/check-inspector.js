/* Dev tool: one-off check of the privacy screen entered from the live
   dashboard (inspector mode) + the below-the-fold half of the screen. */
const puppeteer = require('puppeteer-core')
const path = require('path')

const BRAVE = '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser'
const PAGE = 'file://' + path.resolve(__dirname, '../preview-handshake.html')
const OUT = path.resolve(__dirname, '../.preview-shots')

async function main () {
  const browser = await puppeteer.launch({
    executablePath: BRAVE,
    headless: true,
    args: ['--no-first-run', '--no-default-browser-check', '--hide-scrollbars', '--allow-file-access-from-files'],
    userDataDir: path.join(__dirname, '.profile-shots')
  })

  const page = await browser.newPage()
  await page.setViewport({ width: 360, height: 720, deviceScaleFactor: 2 })
  await page.goto(PAGE + '?screen=live')
  await new Promise((r) => setTimeout(r, 1200))
  await page.click('#openPrivacyLive')
  await new Promise((r) => setTimeout(r, 2600))
  await page.screenshot({ path: `${OUT}/inspector-top.png` })
  await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight))
  await new Promise((r) => setTimeout(r, 800))
  await page.screenshot({ path: `${OUT}/inspector-bottom.png` })
  // "Done" must land back on live
  await page.click('#privacyNextBtn')
  await new Promise((r) => setTimeout(r, 600))
  await page.evaluate(() => window.scrollTo(0, 0))
  await page.screenshot({ path: `${OUT}/inspector-back-live.png` })
  console.log('done')
  await browser.close()
}

main().catch((err) => { console.error(err); process.exit(1) })
