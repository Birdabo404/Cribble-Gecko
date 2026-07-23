/* Dev tool: precomputes icons/hive-liquid-mask.png — the liquid-metal input
   texture (R = Poisson edge gradient, G = source alpha) for the hive mark.
   Running toProcessedLiquidMetal() offline means the popup never pays the
   solver cost at open; the solver ships only in paper-shaders-dev.js, not in
   vendor/paper-shaders.js. Drives headless Brave (the solver needs canvas).
   Usage: node gen-mask.js [outPath]  (after npm install && sh build.sh) */
const puppeteer = require('puppeteer-core')
const path = require('path')
const fs = require('fs')

const BRAVE = '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser'
const ROOT = path.resolve(__dirname, '..')
const OUT = process.argv[2]
  ? path.resolve(process.argv[2])
  : path.join(ROOT, 'icons', 'hive-liquid-mask.png')
// The intro renders the mark at ~230 CSS px (≈460 device px); 512 keeps the
// texture crisp at half the file size of 1024.
const SIZE = 512

async function main() {
  const browser = await puppeteer.launch({
    executablePath: BRAVE,
    headless: true,
    args: ['--no-first-run', '--no-default-browser-check', '--allow-file-access-from-files'],
    userDataDir: path.join(__dirname, '.profile-mask')
  })

  const page = await browser.newPage()
  page.on('console', (msg) => console.log('[page]', msg.text()))
  await page.goto('file://' + path.join(ROOT, 'vendor-build', 'blank.html'))
  await page.addScriptTag({ path: path.join(__dirname, 'paper-shaders-dev.js') })

  const svgText = fs.readFileSync(path.join(ROOT, 'icons', 'hive-mark.svg'), 'utf8')

  const dataUrl = await page.evaluate(async (svg, size) => {
    // Rasterize the SVG at a fixed size first: feeding the SVG directly makes
    // toProcessedLiquidMetal blow it up to 4096px and emit a 4 MB texture.
    const svgUrl = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml' }))
    const img = new Image()
    await new Promise((resolve, reject) => {
      img.onload = resolve
      img.onerror = () => reject(new Error('svg load failed'))
      img.src = svgUrl
    })
    const canvas = document.createElement('canvas')
    canvas.width = size
    canvas.height = size
    canvas.getContext('2d').drawImage(img, 0, 0, size, size)
    const rasterUrl = await new Promise((resolve) =>
      canvas.toBlob((b) => resolve(URL.createObjectURL(b)), 'image/png')
    )

    const { pngBlob } = await PaperShaders.toProcessedLiquidMetal(rasterUrl)
    const reader = new FileReader()
    return new Promise((resolve) => {
      reader.onload = () => resolve(reader.result)
      reader.readAsDataURL(pngBlob)
    })
  }, svgText, SIZE)

  const b64 = dataUrl.split(',')[1]
  fs.writeFileSync(OUT, Buffer.from(b64, 'base64'))
  console.log(`wrote ${OUT} (${fs.statSync(OUT).size} bytes)`)

  await browser.close()
}

main().catch((err) => { console.error(err); process.exit(1) })
