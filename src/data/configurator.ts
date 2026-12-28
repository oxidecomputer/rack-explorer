/*
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, you can obtain one at https://mozilla.org/MPL/2.0/.
 *
 * Copyright Oxide Computer Company
 */

// Rack configurator: the options a buyer can choose (Turin sleds only), the totals
// they add up to, and where extra racks sit on the data center floor.

import { getNode, type ComponentWaypoint } from './componentTree'

type Vec3 = [number, number, number]

export type ConfigOption = { id: string; label: string; detail: string }

// ——— Options ———
// Mirrors the configurable lines of the Oxide price list (Turin compute sled,
// 0x1 rack). Fixed lines — switches, power shelves, PSUs, boot drive — aren't
// exposed.

/** OXC-C-TCS: 8–24 Turin compute sleds per rack. */
export const MAX_SLEDS = 24
export const MIN_SLEDS = 8
/** Sleds are added in pairs. */
export const SLED_STEP = 2

/** OXC-S-U2-*: 2–10 U.2 NVMe drives per sled. */
export const MAX_DRIVES_PER_SLED = 10
export const MIN_DRIVES_PER_SLED = 2

/** OXC-MEM-DDR5-*: 6–12 DIMMs per sled. */
export const MAX_DIMMS_PER_SLED = 12
export const MIN_DIMMS_PER_SLED = 6

/** OXC-O-*: 4–64 QSFP transceivers per rack. */
export const MAX_TRANSCEIVERS = 64
export const MIN_TRANSCEIVERS = 4

export const MAX_RACKS = 100
export const MIN_RACKS = 1

type Sku = { sku: string }

/** One CPU per sled. */
export const CPU_OPTIONS: (ConfigOption & Sku & { cores: number; threads: number })[] = [
  { id: '9555P', sku: 'OXC-CPU-AMD9555P', cores: 64, threads: 128 },
  { id: '9575F', sku: 'OXC-CPU-AMD9575F', cores: 64, threads: 128 },
  { id: '9655P', sku: 'OXC-CPU-AMD9655P', cores: 96, threads: 192 },
  { id: '9755', sku: 'OXC-CPU-AMD9755', cores: 128, threads: 256 },
  { id: '9845', sku: 'OXC-CPU-AMD9845', cores: 160, threads: 320 },
  { id: '9965', sku: 'OXC-CPU-AMD9965', cores: 192, threads: 384 },
].map((o) => ({ ...o, label: `EPYC ${o.id}`, detail: `${o.cores}C / ${o.threads}T` }))

export const MEMORY_OPTIONS: (ConfigOption & Sku & { gib: number })[] = [
  { gib: 64, detail: 'DDR5' },
  { gib: 96, detail: 'DDR5' },
  { gib: 128, detail: 'DDR5' },
  { gib: 256, detail: '3DS DDR5' },
].map((o) => ({
  ...o,
  id: `${o.gib}`,
  sku: `OXC-MEM-DDR5-${o.gib}`,
  label: `${o.gib} GiB`,
}))

export const DRIVE_OPTIONS: (ConfigOption & Sku & { tb: number })[] = [
  { tb: 3.2 },
  { tb: 3.84 },
  { tb: 6.4 },
].map((o) => ({
  ...o,
  id: `${o.tb}`,
  sku: `OXC-S-U2-${o.tb}`,
  label: `${o.tb} TB`,
  detail: 'U.2 NVMe',
}))

/** Uplink optics in the switches. */
export const TRANSCEIVER_OPTIONS: (ConfigOption & Sku)[] = [
  { id: '100G-SR4', detail: 'QSFP28' },
  { id: '100G-FR1', detail: 'QSFP28' },
  { id: '100G-CWDM4', detail: 'QSFP28' },
  { id: '100G-LR4', detail: 'QSFP28' },
  { id: '200G-FR4', detail: 'QSFP56' },
].map((o) => ({ ...o, sku: `OXC-O-${o.id}`, label: o.id.replace('-', ' ') }))

export type RackConfig = {
  sleds: number
  cpuId: string
  memoryId: string
  dimmsPerSled: number
  driveId: string
  drivesPerSled: number
  transceiverId: string
  transceivers: number
  racks: number
}

export const DEFAULT_CONFIG: RackConfig = {
  sleds: 16,
  cpuId: '9655P',
  memoryId: '128',
  dimmsPerSled: 12,
  driveId: '3.84',
  drivesPerSled: 10,
  transceiverId: '100G-FR1',
  transceivers: 8,
  racks: 1,
}

// ——— Totals ———

export type RackTotals = {
  cores: number
  threads: number
  memoryGiB: number
  storageTB: number
  drives: number
}

const pick = <T extends { id: string }>(options: T[], id: string) =>
  options.find((o) => o.id === id) ?? options[0]

export const getCpu = (id: string) => pick(CPU_OPTIONS, id)
export const getMemory = (id: string) => pick(MEMORY_OPTIONS, id)
export const getDrive = (id: string) => pick(DRIVE_OPTIONS, id)
export const getTransceiver = (id: string) => pick(TRANSCEIVER_OPTIONS, id)

export function getRackTotals(config: RackConfig): RackTotals {
  const cpu = getCpu(config.cpuId)
  const memory = getMemory(config.memoryId)
  const drive = getDrive(config.driveId)
  const drives = config.sleds * config.drivesPerSled
  return {
    cores: config.sleds * cpu.cores,
    threads: config.sleds * cpu.threads,
    memoryGiB: config.sleds * config.dimmsPerSled * memory.gib,
    storageTB: drives * drive.tb,
    drives,
  }
}

export function scaleTotals(totals: RackTotals, factor: number): RackTotals {
  return {
    cores: totals.cores * factor,
    threads: totals.threads * factor,
    memoryGiB: totals.memoryGiB * factor,
    storageTB: totals.storageTB * factor,
    drives: totals.drives * factor,
  }
}

const numberFormat = new Intl.NumberFormat('en-US')
const decimalFormat = new Intl.NumberFormat('en-US', {
  maximumFractionDigits: 1,
})

export const formatCount = (n: number) => numberFormat.format(n)

export function formatMemory(gib: number): string {
  if (gib >= 1024) return `${decimalFormat.format(gib / 1024)} TiB`
  return `${numberFormat.format(gib)} GiB`
}

export function formatStorage(tb: number): string {
  if (tb >= 1000) return `${decimalFormat.format(tb / 1000)} PB`
  return `${decimalFormat.format(tb)} TB`
}

// ——— Physical layout ———

/** Rack envelope in scene units, matching the rack wireframe used elsewhere
 *  (centered on x/z, resting on the floor). */
export const RACK_SIZE: Vec3 = [0.64, 2.28, 1.07]
export const RACK_CENTER: Vec3 = [0, 1.205, 0]

/** Published dimensions, for labels. The scene envelope above is the model's
 *  bounding box, which is close to but not exactly these. */
export const RACK_DIMENSIONS_MM = { height: 2354, width: 600, depth: 1060 }

/** Racks per row before starting the next row. */
export const RACKS_PER_ROW = 10
/** Side-by-side pitch: the width of the rack's body, so racks in a row touch.
 *  Slightly under RACK_SIZE, which is the envelope used for framing. */
export const RACK_PITCH = 0.6324
/** Row pitch: four floor tiles (each one rack wide), i.e. a two-tile rack
 *  footprint plus a two-tile (~1.2 m) aisle, so every row sits centered on
 *  the floor grid the same way the modelled rack does. */
const ROW_PITCH_Z = 4 * RACK_PITCH

/** Floor position of rack `i`. Rack 0 (the modelled one) sits at the origin,
 *  at the end of the front row; the row grows away to the left and further
 *  rows sit behind it, so the other racks never block the modelled one. */
export function getRackPosition(i: number): Vec3 {
  const row = Math.floor(i / RACKS_PER_ROW)
  const col = i % RACKS_PER_ROW
  return [-col * RACK_PITCH, 0, -row * ROW_PITCH_Z]
}

/** Bounds of every rack in the layout, padded so the dimension labels on the
 *  modelled rack stay in frame. */
export function getLayoutBounds(racks: number): { min: Vec3; max: Vec3 } {
  const cols = Math.min(racks, RACKS_PER_ROW)
  const rows = Math.ceil(racks / RACKS_PER_ROW)
  const [w, h, d] = RACK_SIZE
  const pad = 0.25
  return {
    min: [-(cols - 1) * RACK_PITCH - w / 2, 0, -(rows - 1) * ROW_PITCH_Z - d / 2],
    max: [w / 2 + pad, RACK_CENTER[1] + h / 2, d / 2 + pad],
  }
}

/** Camera framing for the whole layout: the rack overview angle, pulled back
 *  until every rack fits. */
export function getLayoutWaypoint(racks: number): ComponentWaypoint {
  const { min, max } = getLayoutBounds(racks)
  return {
    direction: [5, 3.8, 10],
    target: [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2],
    scale: [max[0] - min[0], max[1] - min[1], max[2] - min[2]],
    fitFraction: 0.8,
  }
}

// ——— Sled fill order ———

/** Sled bays in the order they're populated: from the middle of the rack
 *  (next to the switches) outwards, alternating the halves above and below,
 *  so a partial rack keeps its weight centred. Indexes into the compute-sled
 *  instance list. */
const SLED_FILL_ORDER: number[] = (() => {
  const positions = getNode('compute-sled')?.node.instances ?? []
  const ys = positions.map((p) => p[1])
  const middle = (Math.min(...ys) + Math.max(...ys)) / 2
  // Rounded so rows mirrored about the middle tie, letting the stable sort
  // keep the lower one (lower index) first.
  const distance = (y: number) => Math.round(Math.abs(y - middle) * 1e4)
  return positions.map((_, i) => i).sort((a, b) => distance(ys[a]) - distance(ys[b]))
})()

export function getFilledSledSlots(sleds: number): ReadonlySet<number> {
  return new Set(SLED_FILL_ORDER.slice(0, sleds))
}
