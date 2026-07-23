// Dev tool: measures the hive-mark geometry from the 1024x1024 logo PNG so we
// can recreate it as an exact vector SVG. Minimal PNG decoder (8-bit RGB/RGBA,
// non-interlaced) using node's zlib — no npm deps.
const fs = require('fs')
const zlib = require('zlib')

const file = process.argv[2]
const buf = fs.readFileSync(file)

if (buf.readUInt32BE(0) !== 0x89504e47) throw new Error('not a png')

let pos = 8
let width = 0
let height = 0
let bitDepth = 0
let colorType = 0
const idat = []

while (pos < buf.length) {
  const len = buf.readUInt32BE(pos)
  const type = buf.toString('ascii', pos + 4, pos + 8)
  const data = buf.slice(pos + 8, pos + 8 + len)
  if (type === 'IHDR') {
    width = data.readUInt32BE(0)
    height = data.readUInt32BE(4)
    bitDepth = data[8]
    colorType = data[9]
    if (data[12] !== 0) throw new Error('interlaced png unsupported')
  } else if (type === 'IDAT') {
    idat.push(data)
  } else if (type === 'IEND') {
    break
  }
  pos += 12 + len
}

if (bitDepth !== 8) throw new Error('bit depth unsupported: ' + bitDepth)
const channels = { 0: 1, 2: 3, 4: 2, 6: 4 }[colorType]
if (!channels) throw new Error('color type unsupported: ' + colorType)

const raw = zlib.inflateSync(Buffer.concat(idat))
const stride = width * channels
const px = Buffer.alloc(height * stride)

// Undo PNG per-scanline filters.
for (let y = 0; y < height; y += 1) {
  const filter = raw[y * (stride + 1)]
  const line = raw.slice(y * (stride + 1) + 1, (y + 1) * (stride + 1))
  const out = px.slice(y * stride, (y + 1) * stride)
  const prev = y > 0 ? px.slice((y - 1) * stride, y * stride) : null
  for (let i = 0; i < stride; i += 1) {
    const a = i >= channels ? out[i - channels] : 0
    const b = prev ? prev[i] : 0
    const c = prev && i >= channels ? prev[i - channels] : 0
    let v = line[i]
    if (filter === 1) v = (v + a) & 0xff
    else if (filter === 2) v = (v + b) & 0xff
    else if (filter === 3) v = (v + ((a + b) >> 1)) & 0xff
    else if (filter === 4) {
      const p = a + b - c
      const pa = Math.abs(p - a)
      const pb = Math.abs(p - b)
      const pc = Math.abs(p - c)
      v = (v + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 0xff
    }
    out[i] = v
  }
}

function isShape(x, y) {
  const i = y * stride + x * channels
  const r = px[i]
  const g = channels >= 3 ? px[i + 1] : r
  const b = channels >= 3 ? px[i + 2] : r
  // Orange-ish on black: any pixel meaningfully brighter than background.
  return r + g + b > 90
}

// Row profile: for each y, min/max x of shape pixels.
const rows = []
for (let y = 0; y < height; y += 1) {
  let min = -1
  let max = -1
  for (let x = 0; x < width; x += 1) {
    if (isShape(x, y)) {
      if (min === -1) min = x
      max = x
    }
  }
  rows.push({ y, min, max })
}

// Split into vertical bands separated by empty rows.
const bands = []
let cur = null
for (const r of rows) {
  if (r.min >= 0) {
    if (!cur) cur = { y0: r.y, y1: r.y, rows: [] }
    cur.y1 = r.y
    cur.rows.push(r)
  } else if (cur) {
    bands.push(cur)
    cur = null
  }
}
if (cur) bands.push(cur)

for (const band of bands) {
  // Bands may contain 2 shapes side by side (bar + dot). Split each row run
  // into x-segments and cluster.
  const segs = []
  for (const r of band.rows) {
    let inSeg = false
    let s = 0
    for (let x = r.min; x <= r.max + 1; x += 1) {
      const on = x <= r.max && isShape(x, r.y)
      if (on && !inSeg) { inSeg = true; s = x }
      else if (!on && inSeg) { inSeg = false; segs.push({ y: r.y, x0: s, x1: x - 1 }) }
    }
  }
  // Cluster segments by x-overlap.
  const clusters = []
  for (const seg of segs) {
    let found = null
    for (const cl of clusters) {
      if (seg.x0 <= cl.x1 + 4 && seg.x1 >= cl.x0 - 4) { found = cl; break }
    }
    if (found) {
      found.x0 = Math.min(found.x0, seg.x0)
      found.x1 = Math.max(found.x1, seg.x1)
      found.y0 = Math.min(found.y0, seg.y)
      found.y1 = Math.max(found.y1, seg.y)
      found.n += 1
    } else {
      clusters.push({ x0: seg.x0, x1: seg.x1, y0: seg.y, y1: seg.y, n: 1 })
    }
  }
  for (const cl of clusters) {
    console.log(
      `shape x:[${cl.x0}..${cl.x1}] y:[${cl.y0}..${cl.y1}]` +
      `  w=${cl.x1 - cl.x0 + 1} h=${cl.y1 - cl.y0 + 1}`
    )
  }
}
console.log(`image ${width}x${height} colorType=${colorType}`)
