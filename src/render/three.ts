/*
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, you can obtain one at https://mozilla.org/MPL/2.0/.
 *
 * Copyright Oxide Computer Company
 */
// What `three` resolves to in the bundle (see vite.config.ts): the WebGPU build, plus
// the names only the WebGL build has. Our dependencies import those in code we never
// run, so they only have to exist. Leaves WebGLRenderer out of the download.
export * from 'three/webgpu'
export { CubeRenderTarget as WebGLCubeRenderTarget } from 'three/webgpu'

export class WebGLRenderer {
  constructor() {
    throw new Error('WebGLRenderer is not bundled; see src/render/three.ts')
  }
}
export const ShaderChunk = {}
export const ShaderLib = {}
export const UniformsLib = {}
export const UniformsUtils = {}
