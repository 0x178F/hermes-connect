const QR_CAPACITIES_L = [0, 17, 32, 53, 78, 106, 134, 154, 192, 230, 271]
const QR_TOTAL_CODEWORDS = [0, 26, 44, 70, 100, 134, 172, 196, 242, 292, 346]
const QR_EC_CODEWORDS_L = [0, 7, 10, 15, 20, 26, 36, 40, 48, 60, 72]
const QR_BLOCKS_L = [0, 1, 1, 1, 1, 1, 2, 2, 2, 2, 4]
const QR_ALIGN_POS = [
  [],
  [],
  [6, 18],
  [6, 22],
  [6, 26],
  [6, 30],
  [6, 34],
  [6, 22, 38],
  [6, 24, 42],
  [6, 26, 46],
  [6, 28, 50],
]

function rsComputeGenerator(degree) {
  let poly = new Uint8Array([1])
  for (let i = 0; i < degree; i++) {
    const next = new Uint8Array(poly.length + 1)
    const root = gfPow(i)
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j]
      next[j + 1] ^= gfMul(poly[j], root)
    }
    poly = next
  }
  return poly
}

function gfPow(exp) {
  let v = 1
  for (let i = 0; i < exp; i++) {
    v = (v << 1) ^ (v & 0x80 ? 0x11d : 0)
  }
  return v
}

function gfMul(a, b) {
  let res = 0
  let x = a
  let y = b
  while (y > 0) {
    if (y & 1) res ^= x
    y >>= 1
    x = (x << 1) ^ (x & 0x80 ? 0x11d : 0)
  }
  return res
}

function rsRemainder(data, degree) {
  const gen = rsComputeGenerator(degree)
  const rem = new Uint8Array(degree)
  for (const byte of data) {
    const factor = byte ^ rem[0]
    rem.copyWithin(0, 1)
    rem[degree - 1] = 0
    for (let i = 0; i < degree; i++) {
      rem[i] ^= gfMul(gen[i + 1], factor)
    }
  }
  return rem
}

export function generateQrMatrix(text) {
  const bytes = Buffer.from(text, 'utf8')
  let version = 1
  while (version <= 10 && QR_CAPACITIES_L[version] < bytes.length) {
    version++
  }
  if (version > 10) {
    throw new Error('QR payload exceeds Version 10 capacity (271 bytes)')
  }

  const totalCw = QR_TOTAL_CODEWORDS[version]
  const ecCwTotal = QR_EC_CODEWORDS_L[version]
  const dataCwTotal = totalCw - ecCwTotal
  const numBlocks = QR_BLOCKS_L[version]

  const bits = []
  const pushBits = (val, len) => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1)
  }
  pushBits(0b0100, 4)
  pushBits(bytes.length, version < 10 ? 8 : 16)
  for (const b of bytes) pushBits(b, 8)
  const maxBits = dataCwTotal * 8
  pushBits(0, Math.min(4, maxBits - bits.length))
  while (bits.length % 8 !== 0) bits.push(0)

  const dataBytes = new Uint8Array(dataCwTotal)
  for (let i = 0; i < bits.length / 8; i++) {
    let v = 0
    for (let b = 0; b < 8; b++) v = (v << 1) | bits[i * 8 + b]
    dataBytes[i] = v
  }
  let padToggle = true
  for (let i = bits.length / 8; i < dataCwTotal; i++) {
    dataBytes[i] = padToggle ? 0xec : 0x11
    padToggle = !padToggle
  }

  const ecPerBlock = ecCwTotal / numBlocks
  const shortBlockLen = Math.floor(dataCwTotal / numBlocks)
  const numShortBlocks = numBlocks - (dataCwTotal % numBlocks)
  const dataBlocks = []
  const ecBlocks = []
  let offset = 0
  for (let b = 0; b < numBlocks; b++) {
    const len = shortBlockLen + (b < numShortBlocks ? 0 : 1)
    const slice = dataBytes.subarray(offset, offset + len)
    offset += len
    dataBlocks.push(slice)
    ecBlocks.push(rsRemainder(slice, ecPerBlock))
  }

  const interleaved = []
  const maxDataLen = shortBlockLen + (numShortBlocks < numBlocks ? 1 : 0)
  for (let i = 0; i < maxDataLen; i++) {
    for (let b = 0; b < numBlocks; b++) {
      if (i < dataBlocks[b].length) interleaved.push(dataBlocks[b][i])
    }
  }
  for (let i = 0; i < ecPerBlock; i++) {
    for (let b = 0; b < numBlocks; b++) {
      interleaved.push(ecBlocks[b][i])
    }
  }

  const size = version * 4 + 17
  const modules = Array.from({ length: size }, () => new Uint8Array(size))
  const isFunc = Array.from({ length: size }, () => new Uint8Array(size))

  const setFunctionModule = (x, y, dark) => {
    if (x < 0 || y < 0 || x >= size || y >= size) return
    modules[y][x] = dark ? 1 : 0
    isFunc[y][x] = 1
  }

  const drawFinder = (cx, cy) => {
    for (let dy = -4; dy <= 4; dy++) {
      for (let dx = -4; dx <= 4; dx++) {
        const dist = Math.max(Math.abs(dx), Math.abs(dy))
        setFunctionModule(cx + dx, cy + dy, dist !== 2 && dist !== 4)
      }
    }
  }

  drawFinder(3, 3)
  drawFinder(size - 4, 3)
  drawFinder(3, size - 4)

  for (let i = 8; i < size - 8; i++) {
    setFunctionModule(i, 6, i % 2 === 0)
    setFunctionModule(6, i, i % 2 === 0)
  }

  const align = QR_ALIGN_POS[version]
  for (const ay of align) {
    for (const ax of align) {
      if (
        (ax === 6 && ay === 6) ||
        (ax === 6 && ay === size - 7) ||
        (ax === size - 7 && ay === 6)
      ) {
        continue
      }
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) {
          setFunctionModule(
            ax + dx,
            ay + dy,
            Math.max(Math.abs(dx), Math.abs(dy)) !== 1,
          )
        }
      }
    }
  }

  for (let i = 0; i <= 8; i++) {
    if (i !== 6) {
      setFunctionModule(8, i, false)
      setFunctionModule(i, 8, false)
    }
  }
  for (let i = 0; i < 8; i++) {
    setFunctionModule(size - 1 - i, 8, false)
    setFunctionModule(8, size - 1 - i, false)
  }
  setFunctionModule(8, size - 8, true)

  if (version >= 7) {
    let rem = version
    for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25)
    const vBits = (version << 12) | rem
    for (let i = 0; i < 18; i++) {
      const bit = ((vBits >>> i) & 1) !== 0
      const a = size - 11 + (i % 3)
      const b = Math.floor(i / 3)
      setFunctionModule(a, b, bit)
      setFunctionModule(b, a, bit)
    }
  }

  let bitIdx = 0
  const totalBits = interleaved.length * 8
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5
    for (let vert = 0; vert < size; vert++) {
      for (let j = 0; j < 2; j++) {
        const x = right - j
        const upward = ((right + 1) & 2) === 0
        const y = upward ? size - 1 - vert : vert
        if (!isFunc[y][x] && bitIdx < totalBits) {
          const b =
            ((interleaved[bitIdx >>> 3] >>> (7 - (bitIdx & 7))) & 1) !== 0
          modules[y][x] = b ? 1 : 0
          bitIdx++
        }
      }
    }
  }

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      if (!isFunc[y][x] && (x + y) % 2 === 0) {
        modules[y][x] ^= 1
      }
    }
  }

  let fRem = 0b01000
  for (let i = 0; i < 10; i++) fRem = (fRem << 1) ^ ((fRem >>> 9) * 0x537)
  const formatBits = ((0b01000 << 10) | fRem) ^ 0x5412

  for (let i = 0; i <= 5; i++) setFunctionModule(8, i, ((formatBits >>> i) & 1) !== 0)
  setFunctionModule(8, 7, ((formatBits >>> 6) & 1) !== 0)
  setFunctionModule(8, 8, ((formatBits >>> 7) & 1) !== 0)
  setFunctionModule(7, 8, ((formatBits >>> 8) & 1) !== 0)
  for (let i = 9; i < 15; i++) {
    setFunctionModule(14 - i, 8, ((formatBits >>> i) & 1) !== 0)
  }
  for (let i = 0; i < 8; i++) {
    setFunctionModule(size - 1 - i, 8, ((formatBits >>> i) & 1) !== 0)
  }
  for (let i = 8; i < 15; i++) {
    setFunctionModule(8, size - 15 + i, ((formatBits >>> i) & 1) !== 0)
  }
  setFunctionModule(8, size - 8, true)

  return modules
}

export function renderTerminalQr(text) {
  const matrix = generateQrMatrix(text)
  const size = matrix.length
  const quiet = 2
  const paddedSize = size + quiet * 2
  const isDarkModule = (x, y) => {
    const mx = x - quiet
    const my = y - quiet
    if (mx < 0 || my < 0 || mx >= size || my >= size) return false
    return matrix[my][mx] === 1
  }

  const lines = []
  for (let y = 0; y < paddedSize; y += 2) {
    let row = '  '
    for (let x = 0; x < paddedSize; x++) {
      const topLight = !isDarkModule(x, y)
      const bottomLight = y + 1 < paddedSize ? !isDarkModule(x, y + 1) : true
      if (topLight && bottomLight) row += '█'
      else if (topLight && !bottomLight) row += '▀'
      else if (!topLight && bottomLight) row += '▄'
      else row += ' '
    }
    lines.push(row)
  }
  return lines.join('\n')
}
