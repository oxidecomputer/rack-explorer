/*
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, you can obtain one at https://mozilla.org/MPL/2.0/.
 *
 * Copyright Oxide Computer Company
 */
import { useThree } from '@react-three/fiber'
import { useValue } from '@tldraw/state-react'
import { useContext, useEffect, useRef } from 'react'
import type * as THREE from 'three/webgpu'

import { canvasExportRequest } from '../atoms'
import { FramePipeline, type AOQuality } from '../render/pipeline'
import { isWebGLBackend, maxTextureSize, useRenderer } from '../render/renderer'
import { SelectedObjectsContext } from './selectedObjects'

const EXPORT_SCALE = 4

function downloadPNG(pixels: Uint8Array, width: number, height: number, filename: string) {
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext('2d')
  if (!ctx) return
  const data = new Uint8ClampedArray(pixels.buffer as ArrayBuffer)
  ctx.putImageData(new ImageData(data, width, height), 0, 0)
  canvas.toBlob((blob) => {
    if (!blob) return
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = filename
    document.body.appendChild(a)
    a.click()
    document.body.removeChild(a)
    URL.revokeObjectURL(url)
  }, 'image/png')
}

/** Reverses the row order in place. */
function flipRows(pixels: Uint8Array, width: number, height: number) {
  const rowBytes = width * 4
  const row = new Uint8Array(rowBytes)
  for (let y = 0; y < height >> 1; y++) {
    const a = y * rowBytes
    const b = (height - 1 - y) * rowBytes
    row.set(pixels.subarray(a, a + rowBytes))
    pixels.copyWithin(a, b, b + rowBytes)
    pixels.set(row, b)
  }
}

/** Renders the current view off-screen at EXPORT_SCALE on a transparent background,
 *  without the frosted panels, and downloads it. */
async function exportPNG(
  renderer: THREE.WebGPURenderer,
  scene: THREE.Scene,
  camera: THREE.PerspectiveCamera,
  selected: THREE.Object3D[],
  size: { width: number; height: number },
  ao: AOQuality,
) {
  const scale = Math.min(
    EXPORT_SCALE,
    maxTextureSize(renderer) / Math.max(size.width, size.height),
  )
  const width = Math.floor(size.width * scale)
  const height = Math.floor(size.height * scale)
  // No MSAA: at 4× the pixel density it isn't visible, and it would quadruple the
  // memory of targets that are already large.
  const pipeline = new FramePipeline(renderer, {
    ao,
    outline: true,
    samples: 0,
    blurTexel: 0,
    transparent: true,
  })
  const background = scene.background
  try {
    scene.background = null
    const pixels = await pipeline.readImage(scene, camera, selected, width, height)
    if (isWebGLBackend(renderer)) flipRows(pixels, width, height)
    downloadPNG(pixels, width, height, `rack-explorer-${Date.now()}.png`)
  } finally {
    scene.background = background
    pipeline.dispose()
  }
}

export function CanvasExporter({ aoQuality }: { aoQuality: AOQuality }) {
  const renderer = useRenderer()
  const scene = useThree((s) => s.scene)
  const camera = useThree((s) => s.camera)
  const size = useThree((s) => s.size)
  const invalidate = useThree((s) => s.invalidate)
  const selected = useContext(SelectedObjectsContext)
  const requestId = useValue(canvasExportRequest)
  const lastHandledRef = useRef(0)

  useEffect(() => {
    if (requestId === 0 || requestId === lastHandledRef.current) return
    lastHandledRef.current = requestId
    exportPNG(
      renderer,
      scene as THREE.Scene,
      camera as THREE.PerspectiveCamera,
      selected,
      size,
      aoQuality,
    )
      .catch((err) => console.error('Canvas export failed', err))
      .finally(invalidate)
  }, [requestId, renderer, scene, camera, selected, size, aoQuality, invalidate])

  return null
}
