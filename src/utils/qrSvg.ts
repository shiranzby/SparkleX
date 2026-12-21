// Pure TypeScript ISO/IEC 18004 Byte-mode QR matrix generator (Versions 1..15, ECC-L)
// Zero network dependencies and offline safe for rendering scannable inline <svg> QR codes.

export interface QrMatrix {
  size: number
  version: number
  modules: boolean[][]
  truncated: boolean
}

interface VersionSpec {
  version: number
  totalCodewords: number
  ecPerBlock: number
  g1Blocks: number
  g1Data: number
  g2Blocks: number
  g2Data: number
  align: number[]
}

const VERSION_SPECS: VersionSpec[] = [
  { version: 1, totalCodewords: 26, ecPerBlock: 7, g1Blocks: 1, g1Data: 19, g2Blocks: 0, g2Data: 0, align: [] },
  { version: 2, totalCodewords: 44, ecPerBlock: 10, g1Blocks: 1, g1Data: 34, g2Blocks: 0, g2Data: 0, align: [6, 18] },
  { version: 3, totalCodewords: 70, ecPerBlock: 15, g1Blocks: 1, g1Data: 55, g2Blocks: 0, g2Data: 0, align: [6, 22] },
  { version: 4, totalCodewords: 100, ecPerBlock: 20, g1Blocks: 1, g1Data: 80, g2Blocks: 0, g2Data: 0, align: [6, 26] },
  { version: 5, totalCodewords: 134, ecPerBlock: 26, g1Blocks: 1, g1Data: 108, g2Blocks: 0, g2Data: 0, align: [6, 30] },
  { version: 6, totalCodewords: 172, ecPerBlock: 18, g1Blocks: 2, g1Data: 68, g2Blocks: 0, g2Data: 0, align: [6, 34] },
  { version: 7, totalCodewords: 196, ecPerBlock: 20, g1Blocks: 2, g1Data: 78, g2Blocks: 0, g2Data: 0, align: [6, 22, 38] },
  { version: 8, totalCodewords: 242, ecPerBlock: 24, g1Blocks: 2, g1Data: 97, g2Blocks: 0, g2Data: 0, align: [6, 24, 42] },
  { version: 9, totalCodewords: 292, ecPerBlock: 30, g1Blocks: 2, g1Data: 116, g2Blocks: 0, g2Data: 0, align: [6, 26, 46] },
  { version: 10, totalCodewords: 346, ecPerBlock: 18, g1Blocks: 2, g1Data: 68, g2Blocks: 2, g2Data: 69, align: [6, 28, 50] },
  { version: 11, totalCodewords: 404, ecPerBlock: 20, g1Blocks: 4, g1Data: 81, g2Blocks: 0, g2Data: 0, align: [6, 30, 54] },
  { version: 12, totalCodewords: 466, ecPerBlock: 24, g1Blocks: 2, g1Data: 92, g2Blocks: 2, g2Data: 93, align: [6, 32, 58] },
  { version: 13, totalCodewords: 532, ecPerBlock: 26, g1Blocks: 4, g1Data: 107, g2Blocks: 0, g2Data: 0, align: [6, 34, 62] },
  { version: 14, totalCodewords: 581, ecPerBlock: 30, g1Blocks: 3, g1Data: 115, g2Blocks: 1, g2Data: 116, align: [6, 26, 46, 66] },
  { version: 15, totalCodewords: 655, ecPerBlock: 22, g1Blocks: 5, g1Data: 87, g2Blocks: 1, g2Data: 88, align: [6, 26, 48, 70] }
]

const GF_EXP = new Uint8Array(512)
const GF_LOG = new Uint8Array(256)
{
  let x = 1
  for (let i = 0; i < 255; i += 1) {
    GF_EXP[i] = x
    GF_LOG[x] = i
    x <<= 1
    if (x & 0x100) x ^= 0x11d
  }
  for (let i = 255; i < 512; i += 1) {
    GF_EXP[i] = GF_EXP[i - 255]
  }
}

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0
  return GF_EXP[GF_LOG[a] + GF_LOG[b]]
}

function rsGeneratorPoly(degree: number): number[] {
  let poly = [1]
  for (let i = 0; i < degree; i += 1) {
    const next = new Array<number>(poly.length + 1).fill(0)
    const root = GF_EXP[i]
    for (let j = 0; j < poly.length; j += 1) {
      next[j] ^= poly[j]
      next[j + 1] ^= gfMul(poly[j], root)
    }
    poly = next
  }
  return poly
}

function computeEcCodewords(data: number[], ecLen: number): number[] {
  const gen = rsGeneratorPoly(ecLen)
  const res = new Array<number>(data.length + ecLen).fill(0)
  for (let i = 0; i < data.length; i += 1) res[i] = data[i]
  for (let i = 0; i < data.length; i += 1) {
    const factor = res[i]
    if (factor !== 0) {
      for (let j = 0; j < gen.length; j += 1) {
        res[i + j] ^= gfMul(gen[j], factor)
      }
    }
  }
  return res.slice(data.length)
}

function getRemainderBits(version: number): number {
  if (version >= 2 && version <= 6) return 7
  if (version >= 14 && version <= 20) return 3
  return 0
}

function encodeDataBits(bytes: Uint8Array, spec: VersionSpec): number[] {
  const totalDataCw = spec.g1Blocks * spec.g1Data + spec.g2Blocks * spec.g2Data
  const maxBits = totalDataCw * 8
  const bits: number[] = []
  const pushBits = (val: number, len: number) => {
    for (let i = len - 1; i >= 0; i -= 1) {
      bits.push((val >> i) & 1)
    }
  }

  // Byte mode (0100) + 8-bit char count for v1..v9, 16-bit for v10+
  pushBits(0b0100, 4)
  pushBits(bytes.length, spec.version >= 10 ? 16 : 8)
  for (const b of bytes) pushBits(b, 8)

  const term = Math.min(4, maxBits - bits.length)
  for (let i = 0; i < term; i += 1) bits.push(0)
  while (bits.length % 8 !== 0) bits.push(0)

  const codewords: number[] = []
  for (let i = 0; i < bits.length; i += 8) {
    let cw = 0
    for (let b = 0; b < 8; b += 1) cw = (cw << 1) | bits[i + b]
    codewords.push(cw)
  }
  let padIdx = 0
  while (codewords.length < totalDataCw) {
    codewords.push(padIdx % 2 === 0 ? 0xec : 0x11)
    padIdx += 1
  }

  const dataBlocks: number[][] = []
  const ecBlocks: number[][] = []
  let cursor = 0
  for (let i = 0; i < spec.g1Blocks; i += 1) {
    const blk = codewords.slice(cursor, cursor + spec.g1Data)
    cursor += spec.g1Data
    dataBlocks.push(blk)
    ecBlocks.push(computeEcCodewords(blk, spec.ecPerBlock))
  }
  for (let i = 0; i < spec.g2Blocks; i += 1) {
    const blk = codewords.slice(cursor, cursor + spec.g2Data)
    cursor += spec.g2Data
    dataBlocks.push(blk)
    ecBlocks.push(computeEcCodewords(blk, spec.ecPerBlock))
  }

  const interleaved: number[] = []
  const maxDataLen = Math.max(spec.g1Data, spec.g2Data)
  for (let i = 0; i < maxDataLen; i += 1) {
    for (const blk of dataBlocks) {
      if (i < blk.length) interleaved.push(blk[i])
    }
  }
  for (let i = 0; i < spec.ecPerBlock; i += 1) {
    for (const ec of ecBlocks) interleaved.push(ec[i])
  }

  const outBits: number[] = []
  for (const cw of interleaved) {
    for (let i = 7; i >= 0; i -= 1) outBits.push((cw >> i) & 1)
  }
  const rem = getRemainderBits(spec.version)
  for (let i = 0; i < rem; i += 1) outBits.push(0)
  return outBits
}

export function calcBchFormat(eccLevelBits: number, mask: number): number {
  const data = (eccLevelBits << 3) | mask
  let d = data << 10
  const gen = 0b10100110111
  for (let i = 14; i >= 10; i -= 1) {
    if ((d >> i) & 1) d ^= gen << (i - 10)
  }
  return ((data << 10) | d) ^ 0b101010000010010
}

function calcBchVersion(version: number): number {
  let d = version << 12
  const gen = 0b1111100100101
  for (let i = 17; i >= 12; i -= 1) {
    if ((d >> i) & 1) d ^= gen << (i - 12)
  }
  return (version << 12) | d
}

function applyMaskRule(mask: number, r: number, c: number): boolean {
  switch (mask) {
    case 0:
      return (r + c) % 2 === 0
    case 1:
      return r % 2 === 0
    case 2:
      return c % 3 === 0
    case 3:
      return (r + c) % 3 === 0
    case 4:
      return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0
    case 5:
      return ((r * c) % 2) + ((r * c) % 3) === 0
    case 6:
      return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0
    default:
      return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0
  }
}

export function encodeQrSvgMatrix(text: string): QrMatrix {
  const rawBytes = new TextEncoder().encode(text)
  const spec =
    VERSION_SPECS.find((s) => {
      const cap = s.g1Blocks * s.g1Data + s.g2Blocks * s.g2Data
      const headerBytes = s.version >= 10 ? 3 : 2
      return rawBytes.length + headerBytes <= cap
    }) ?? VERSION_SPECS[VERSION_SPECS.length - 1]

  const maxCapBytes =
    spec.g1Blocks * spec.g1Data + spec.g2Blocks * spec.g2Data - (spec.version >= 10 ? 3 : 2)
  const truncated = rawBytes.length > maxCapBytes
  const cappedBytes = truncated ? rawBytes.slice(0, maxCapBytes) : rawBytes

  const size = spec.version * 4 + 17
  const baseModules: boolean[][] = Array.from({ length: size }, () =>
    Array<boolean>(size).fill(false)
  )
  const isFunc: boolean[][] = Array.from({ length: size }, () =>
    Array<boolean>(size).fill(false)
  )

  const setFunc = (r: number, c: number, val: boolean) => {
    if (r < 0 || r >= size || c < 0 || c >= size) return
    baseModules[r][c] = val
    isFunc[r][c] = true
  }

  const drawFinder = (r0: number, c0: number) => {
    for (let dr = -1; dr <= 7; dr += 1) {
      for (let dc = -1; dc <= 7; dc += 1) {
        const r = r0 + dr
        const c = c0 + dc
        if (r < 0 || r >= size || c < 0 || c >= size) continue
        const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6
        const onRing =
          inOuter && (dr === 0 || dr === 6 || dc === 0 || dc === 6)
        const inCore = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4
        setFunc(r, c, onRing || inCore)
      }
    }
  }

  drawFinder(0, 0)
  drawFinder(0, size - 7)
  drawFinder(size - 7, 0)

  for (let i = 8; i < size - 8; i += 1) {
    setFunc(6, i, i % 2 === 0)
    setFunc(i, 6, i % 2 === 0)
  }

  for (const rCenter of spec.align) {
    for (const cCenter of spec.align) {
      const overlapsFinder =
        (rCenter < 8 && cCenter < 8) ||
        (rCenter < 8 && cCenter >= size - 8) ||
        (rCenter >= size - 8 && cCenter < 8)
      if (overlapsFinder) continue
      for (let dr = -2; dr <= 2; dr += 1) {
        for (let dc = -2; dc <= 2; dc += 1) {
          const val = Math.abs(dr) === 2 || Math.abs(dc) === 2 || (dr === 0 && dc === 0)
          setFunc(rCenter + dr, cCenter + dc, val)
        }
      }
    }
  }

  setFunc(spec.version * 4 + 9, 8, true)
  for (let i = 0; i < 9; i += 1) {
    if (!isFunc[8][i]) setFunc(8, i, false)
    if (!isFunc[i][8]) setFunc(i, 8, false)
  }
  for (let i = 0; i < 8; i += 1) {
    if (!isFunc[8][size - 1 - i]) setFunc(8, size - 1 - i, false)
    if (!isFunc[size - 1 - i][8]) setFunc(size - 1 - i, 8, false)
  }

  if (spec.version >= 7) {
    const vBits = calcBchVersion(spec.version)
    for (let i = 0; i < 18; i += 1) {
      const bit = ((vBits >> i) & 1) === 1
      const a = Math.floor(i / 3)
      const b = (i % 3) + size - 11
      setFunc(a, b, bit)
      setFunc(b, a, bit)
    }
  }

  const dataBits = encodeDataBits(cappedBytes, spec)
  const unmasked = baseModules.map((row) => [...row])
  let bitIdx = 0
  let up = true
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5
    for (let step = 0; step < size; step += 1) {
      const r = up ? size - 1 - step : step
      for (let colOff = 0; colOff < 2; colOff += 1) {
        const c = right - colOff
        if (!isFunc[r][c]) {
          unmasked[r][c] = bitIdx < dataBits.length ? dataBits[bitIdx] === 1 : false
          bitIdx += 1
        }
      }
    }
    up = !up
  }

  let bestPenalty = Number.POSITIVE_INFINITY
  let bestMatrix = unmasked

  for (let mask = 0; mask < 8; mask += 1) {
    const grid = unmasked.map((row, r) =>
      row.map((val, c) => (isFunc[r][c] ? val : applyMaskRule(mask, r, c) ? !val : val))
    )
    const fmt = calcBchFormat(0b01, mask) // ECC-L = 01
    // ISO/IEC 18004 format placement: bit 14 (MSB, k=0) at (8,0)/(size-1,8) -> bit 0 (LSB, k=14) at (0,8)/(8,size-1)
    const fmtBit = (k: number) => ((fmt >> (14 - k)) & 1) === 1
    for (let k = 0; k <= 5; k += 1) {
      grid[8][k] = fmtBit(k)
    }
    grid[8][7] = fmtBit(6)
    grid[8][8] = fmtBit(7)
    grid[7][8] = fmtBit(8)
    for (let k = 9; k <= 14; k += 1) {
      grid[14 - k][8] = fmtBit(k)
    }
    for (let k = 0; k <= 6; k += 1) {
      grid[size - 1 - k][8] = fmtBit(k)
    }
    for (let k = 7; k <= 14; k += 1) {
      grid[8][size - 15 + k] = fmtBit(k)
    }

    let penalty = 0
    for (let r = 0; r < size; r += 1) {
      let run = 1
      for (let c = 1; c < size; c += 1) {
        if (grid[r][c] === grid[r][c - 1]) {
          run += 1
          if (run === 5) penalty += 3
          else if (run > 5) penalty += 1
        } else {
          run = 1
        }
      }
    }
    for (let c = 0; c < size; c += 1) {
      let run = 1
      for (let r = 1; r < size; r += 1) {
        if (grid[r][c] === grid[r - 1][c]) {
          run += 1
          if (run === 5) penalty += 3
          else if (run > 5) penalty += 1
        } else {
          run = 1
        }
      }
    }
    for (let r = 0; r < size - 1; r += 1) {
      for (let c = 0; c < size - 1; c += 1) {
        const v = grid[r][c]
        if (v === grid[r][c + 1] && v === grid[r + 1][c] && v === grid[r + 1][c + 1]) {
          penalty += 3
        }
      }
    }

    if (penalty < bestPenalty) {
      bestPenalty = penalty
      bestMatrix = grid
    }
  }

  return { size, version: spec.version, modules: bestMatrix, truncated }
}
