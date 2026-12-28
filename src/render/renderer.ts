/*
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, you can obtain one at https://mozilla.org/MPL/2.0/.
 *
 * Copyright Oxide Computer Company
 */
import { useThree } from '@react-three/fiber'
import * as THREE from 'three/webgpu'

/** `?backend=webgl` draws with WebGPURenderer's WebGL2 backend, which browsers
 *  without WebGPU get automatically. */
const forceWebGL = new URLSearchParams(window.location.search).get('backend') === 'webgl'

const powerPreference = 'high-performance'

/** A core WebGPU device, or null to use WebGL2. three would also accept a
 *  "compatibility" adapter, but those can't read the multisampled depth that the
 *  post-processing needs. */
async function requestDevice(): Promise<GPUDevice | null> {
  if (forceWebGL || !navigator.gpu) return null
  try {
    const adapter = await navigator.gpu.requestAdapter({ powerPreference })
    if (!adapter) return null
    // The defaults (8192px, 256MB) are too small for 4× PNG export of a large window.
    const { maxTextureDimension2D, maxBufferSize } = adapter.limits
    return await adapter.requestDevice({
      requiredFeatures: [...adapter.features] as GPUFeatureName[],
      requiredLimits: { maxTextureDimension2D, maxBufferSize },
    })
  } catch {
    return null
  }
}

/** `gl` factory for <Canvas>. The canvas only receives the final composite, so it
 *  needs neither depth nor antialiasing of its own. `onLost` runs when the GPU
 *  device goes away (driver reset, GPU switch); the renderer is dead after that. */
export async function createRenderer(canvas: HTMLCanvasElement, onLost: () => void) {
  const device = await requestDevice()
  const renderer = new THREE.WebGPURenderer({
    canvas,
    antialias: false,
    depth: false,
    alpha: false,
    powerPreference,
    ...(device ? { device } : { forceWebGL: true }),
  })
  const logLoss = renderer.onDeviceLost
  renderer.onDeviceLost = (info) => {
    logLoss.call(renderer, info)
    onLost()
  }
  await renderer.init()
  return renderer
}

type Backend = {
  isWebGLBackend?: boolean
  device?: GPUDevice
  gl?: WebGL2RenderingContext
}

export const isWebGLBackend = (renderer: THREE.WebGPURenderer) =>
  !!(renderer.backend as Backend).isWebGLBackend

/** Largest render-target edge, in pixels. */
export function maxTextureSize(renderer: THREE.WebGPURenderer): number {
  const { device, gl } = renderer.backend as Backend
  return device
    ? device.limits.maxTextureDimension2D
    : (gl!.getParameter(gl!.MAX_TEXTURE_SIZE) as number)
}

/** R3F types its renderer as WebGLRenderer whatever the `gl` factory returns. */
export const useRenderer = () => useThree((s) => s.gl) as unknown as THREE.WebGPURenderer
