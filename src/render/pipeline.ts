/*
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, you can obtain one at https://mozilla.org/MPL/2.0/.
 *
 * Copyright Oxide Computer Company
 */
import {
  clamp,
  cos,
  cross,
  dot,
  exp,
  float,
  Fn,
  fract,
  If,
  int,
  ivec2,
  length,
  max,
  min,
  mix,
  normalize,
  outputStruct,
  pow,
  property,
  screenCoordinate,
  screenUV,
  select,
  sin,
  smoothstep,
  texture,
  textureLoad,
  uniform,
  uniformArray,
  vec2,
  vec3,
  vec4,
} from 'three/tsl'
import * as THREE from 'three/webgpu'

import { blurRegions, MAX_BLUR_REGIONS } from '../components/canvasBlur'
import noiseUrl from './bluenoise.bin?url'
import { isWebGLBackend } from './renderer'

// The whole frame: the scene into one multisampled target, then ambient occlusion
// (a port of N8AO), the selection outline and the frosted panels (see canvasBlur.ts)
// as TSL passes, and a single composite to the canvas. Pixel coordinates are y down
// throughout, whichever backend three is using.

type Float = THREE.Node<'float'>
type Int2 = THREE.Node<'ivec2'>
type Vec2 = THREE.Node<'vec2'>
type Vec3 = THREE.Node<'vec3'>
type Vec4 = THREE.Node<'vec4'>

export type AOQuality = 'full' | 'low' | 'off'

export type PipelineOptions = {
  ao: AOQuality
  outline: boolean
  samples: number
  /** CSS px per panel blur texel; 0 leaves the panels out. */
  blurTexel: number
  /** Keep the background transparent (exports) instead of blending over the page's. */
  transparent?: boolean
}

const AO_RADIUS = 0.1
const AO_FALLOFF = 0.01
const AO_SAMPLES = 16
const AO_INTENSITY = 3.3
const EDGE_STRENGTH = 2.5
const BLUR_SIGMA_CSS_PX = 12
const TAU = Math.PI * 2

const hemisphere = Array.from({ length: AO_SAMPLES }, (_, k) => {
  const r = Math.sqrt(k + 0.5) / Math.sqrt(AO_SAMPLES)
  const x = r * Math.cos(2.399963 * k)
  const y = r * Math.sin(2.399963 * k)
  return [x, y, Math.sqrt(1 - x * x - y * y)] as const
})

const denoiseKernel = (count: number) =>
  Array.from({ length: count }, (_, i) => {
    const radius = ((i + 1) / count) ** 0.75
    const angle = ((TAU * 11) / count) * i
    return [Math.cos(angle) * radius, Math.sin(angle) * radius] as const
  })

/** Gaussian out to three sigma, paired so each bilinear fetch covers two texels. */
function gaussianTaps(sigma: number) {
  const radius = Math.ceil(sigma * 3)
  const w = (i: number) => Math.exp(-(i * i) / (2 * sigma * sigma))
  const taps = [{ offset: 0, weight: w(0) }]
  for (let i = 1; i <= radius; i += 2) {
    const a = w(i)
    const b = i < radius ? w(i + 1) : 0
    taps.push({ offset: (i * a + (i + 1) * b) / (a + b), weight: a + b })
  }
  const total = taps.reduce((sum, t, i) => sum + t.weight * (i ? 2 : 1), 0)
  return taps.map((t) => ({ offset: t.offset, weight: t.weight / total }))
}

const target = (options: THREE.RenderTargetOptions) =>
  new THREE.RenderTarget(1, 1, { depthBuffer: false, ...options })

const pass = (name: string, fragmentNode: THREE.Node) => {
  const material = new THREE.NodeMaterial()
  material.name = name
  material.fragmentNode = fragmentNode
  material.depthTest = false
  material.depthWrite = false
  return new THREE.QuadMesh(material)
}

// three's types leave out ivec2 → vec2 conversion and integer clamping.
const toVec2 = (p: Int2) => vec2(p as unknown as Vec2)
const clampPixel = (p: Int2, limit: Int2) =>
  clamp(p as unknown as Vec2, ivec2(0) as unknown as Vec2, limit as unknown as Vec2)
    .toIVec2()
    .toVar()

const encodeSrgb = (c: Float) =>
  select(
    c.lessThanEqual(0.0031308),
    c.mul(12.92),
    pow(c, 1 / 2.4)
      .mul(1.055)
      .sub(0.055),
  )

/** 128×128 blue noise, shared by every pipeline. */
const noise = new THREE.DataTexture(new Uint8Array(128 * 128 * 4), 128, 128)
const noiseReady = fetch(noiseUrl)
  .then((r) => r.arrayBuffer())
  .then((data) => {
    ;(noise.image.data as Uint8Array).set(new Uint8Array(data))
    noise.needsUpdate = true
  })
  // Without it the occlusion shows banding, nothing worse.
  .catch((err) => console.error('Blue noise failed to load', err))

const _size = new THREE.Vector2()
const _clear = new THREE.Color()

/** Resolves once the first frame can include dithered occlusion. */
export const pipelineReady = noiseReady

export class FramePipeline {
  private readonly renderer: THREE.WebGPURenderer
  private readonly options: PipelineOptions

  private readonly near = uniform(1)
  private readonly far = uniform(100)
  /** P00, P11, P20, P21: enough of the projection to unproject any pixel. */
  private readonly proj = uniform(new THREE.Vector4())
  private readonly size = uniform(new THREE.Vector2(1, 1))
  private readonly half = uniform(new THREE.Vector2(1, 1))
  private readonly blurSize = uniform(new THREE.Vector2(1, 1))
  private readonly viewSize = uniform(new THREE.Vector2(1, 1))
  private readonly hasSelection = uniform(0)
  private readonly rects = Array.from(
    { length: MAX_BLUR_REGIONS },
    () => new THREE.Vector4(),
  )
  private readonly styles = Array.from(
    { length: MAX_BLUR_REGIONS },
    () => new THREE.Vector4(),
  )
  private readonly background = uniform(new THREE.Vector3())
  private readonly backgroundSrgb = uniform(new THREE.Vector3())

  private readonly sceneTarget: THREE.RenderTarget
  private readonly depth: THREE.DepthTexture
  private readonly halfTarget = target({
    count: 2,
    type: THREE.HalfFloatType,
    minFilter: THREE.NearestFilter,
    magFilter: THREE.NearestFilter,
  })
  private readonly ao = [target({}), target({})]
  private readonly mask = target({ format: THREE.RedFormat })
  private readonly edges = target({ format: THREE.RedFormat })
  private readonly blur = [
    target({ type: THREE.HalfFloatType }),
    target({ type: THREE.HalfFloatType }),
  ]

  private readonly maskScene = new THREE.Scene()
  private readonly prepared = new WeakSet<THREE.Object3D>()
  private disposed = false
  private readonly passes: Record<
    'downsample' | 'ao' | 'denoiseA' | 'denoiseB' | 'edges' | 'down' | 'x' | 'y' | 'final',
    THREE.QuadMesh
  >

  constructor(renderer: THREE.WebGPURenderer, options: PipelineOptions) {
    this.renderer = renderer
    this.options = options
    // The WebGL2 fallback resolves multisampled depth from a 24-bit buffer.
    this.depth = new THREE.DepthTexture(
      1,
      1,
      isWebGLBackend(renderer) ? THREE.UnsignedIntType : THREE.FloatType,
    )
    this.sceneTarget = target({
      type: THREE.HalfFloatType,
      samples: options.samples,
      depthBuffer: true,
      depthTexture: this.depth,
    })
    this.halfTarget.textures[0].format = THREE.RedFormat
    this.halfTarget.textures[0].type = THREE.FloatType
    const maskMaterial = new THREE.MeshBasicNodeMaterial({
      color: 0x000000,
      depthTest: false,
      depthWrite: false,
      // Transparent parts count as solid, and the red-only target can't blend.
      blending: THREE.NoBlending,
    })
    this.maskScene.overrideMaterial = maskMaterial
    // Borrows the selected meshes, whose matrices the main render has just updated.
    this.maskScene.matrixWorldAutoUpdate = false

    this.passes = {
      ...this.aoPasses(),
      ...this.blurPasses(),
      edges: pass('edges', this.edgesNode()),
      final: pass('composite', this.compositeNode()),
    }
  }

  setBackground(css: string) {
    // A canvas converts any CSS colour (the page uses oklch) to sRGB bytes.
    const ctx = document.createElement('canvas').getContext('2d')
    if (!ctx) return
    ctx.fillStyle = css
    ctx.fillRect(0, 0, 1, 1)
    const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data
    this.backgroundSrgb.value.set(r / 255, g / 255, b / 255)
    const {
      r: lr,
      g: lg,
      b: lb,
    } = new THREE.Color().setRGB(r / 255, g / 255, b / 255, THREE.SRGBColorSpace)
    this.background.value.set(lr, lg, lb)
  }

  /** Draws a frame to the canvas, whose CSS size is `cssWidth` × `cssHeight`. */
  render(
    scene: THREE.Scene,
    camera: THREE.PerspectiveCamera,
    selected: THREE.Object3D[],
    cssWidth: number,
    cssHeight: number,
  ) {
    const { x, y } = this.renderer.getDrawingBufferSize(_size)
    this.viewSize.value.set(cssWidth, cssHeight)
    this.resize(x, y)
    this.draw(scene, camera, selected, null)
  }

  /** Builds pipelines and uploads geometry and textures for everything hidden in
   *  `scene`, so it can be shown without dropping frames. Works in small slices
   *  between frames. */
  async prepare(scene: THREE.Scene, camera: THREE.PerspectiveCamera) {
    const found: THREE.Object3D[] = []
    const walk = (object: THREE.Object3D, parentHidden: boolean) => {
      const hidden = parentHidden || !object.visible
      const drawable = object instanceof THREE.Mesh || object instanceof THREE.Line
      if (hidden && drawable && !this.prepared.has(object)) found.push(object)
      for (const child of object.children) walk(child, hidden)
    }
    walk(scene, false)
    if (found.length === 0) return
    for (const object of found) this.prepared.add(object)

    const { renderer } = this
    scene.updateMatrixWorld()
    /** Runs `draw` with `objects` as the only children of `list`, all in view. They're
     *  borrowed, not reparented, so this has to be undone before the next frame. */
    const borrow = <T>(list: THREE.Object3D, objects: THREE.Object3D[], draw: () => T) => {
      const saved = objects.map((o) => [o.visible, o.frustumCulled] as const)
      const children = list.children
      for (const o of objects) {
        o.visible = true
        o.frustumCulled = false
      }
      list.children = objects
      try {
        return draw()
      } finally {
        renderer.setRenderTarget(null)
        list.children = children
        objects.forEach((o, i) => ([o.visible, o.frustumCulled] = saved[i]))
      }
    }

    const list = new THREE.Group()
    list.matrixWorldAutoUpdate = false
    // compileAsync lists the objects before it returns its promise, then compiles them
    // a few at a time.
    await borrow(list, found, () => {
      renderer.setRenderTarget(this.sceneTarget)
      // r188 takes this from the renderer, not the target, and the canvas has none.
      const { depth } = renderer
      renderer.depth = true
      const compiled = renderer.compileAsync(list, camera, scene)
      renderer.depth = depth
      return compiled
    })
    if (!this.options.outline) return
    // compileAsync doesn't work with an override material: three copies settings to it
    // from each object's own material as it goes. Draw for real, a few at a time.
    const meshes = found.filter((o) => o.type === 'Mesh')
    while (meshes.length > 0 && !this.disposed) {
      await new Promise(requestAnimationFrame)
      borrow(this.maskScene, meshes.splice(0, 4), () => {
        renderer.setRenderTarget(this.mask)
        renderer.render(this.maskScene, camera)
      })
    }
  }

  /** Draws a frame off-screen and reads it back as straight-alpha sRGB bytes. Rows
   *  are top-down on WebGPU, bottom-up on WebGL. */
  async readImage(
    scene: THREE.Scene,
    camera: THREE.PerspectiveCamera,
    selected: THREE.Object3D[],
    width: number,
    height: number,
  ) {
    await noiseReady
    const image = target({})
    image.setSize(width, height)
    try {
      this.resize(width, height)
      this.draw(scene, camera, selected, image)
      return (await this.renderer.readRenderTargetPixelsAsync(
        image,
        0,
        0,
        width,
        height,
      )) as Uint8Array
    } finally {
      image.dispose()
    }
  }

  private draw(
    scene: THREE.Scene,
    camera: THREE.PerspectiveCamera,
    selected: THREE.Object3D[],
    output: THREE.RenderTarget | null,
  ) {
    const { renderer, passes, options } = this
    // The composite encodes sRGB itself; anything but the working space here would
    // make three add a fullscreen conversion pass.
    renderer.outputColorSpace = THREE.LinearSRGBColorSpace
    renderer.toneMapping = THREE.NoToneMapping

    renderer.setClearColor(0x000000, 0)
    renderer.setRenderTarget(this.sceneTarget)
    renderer.render(scene, camera)

    const e = camera.projectionMatrix.elements
    this.proj.value.set(e[0], e[5], e[8], e[9])
    this.near.value = camera.near
    this.far.value = camera.far

    const draw = (quad: THREE.QuadMesh, to: THREE.RenderTarget | null) => {
      renderer.setRenderTarget(to)
      quad.render(renderer)
    }
    if (options.ao !== 'off') {
      draw(passes.downsample, this.halfTarget)
      draw(passes.ao, this.ao[0])
      draw(passes.denoiseA, this.ao[1])
      draw(passes.denoiseB, this.ao[0])
    }
    if (options.blurTexel > 0 && this.syncPanels() > 0) {
      draw(passes.down, this.blur[0])
      draw(passes.x, this.blur[1])
      draw(passes.y, this.blur[0])
    }
    const outlined = options.outline && selected.length > 0
    this.hasSelection.value = outlined ? 1 : 0
    if (outlined) {
      renderer.setClearColor(0xffffff, 1)
      renderer.setRenderTarget(this.mask)
      this.maskScene.children = selected
      renderer.render(this.maskScene, camera)
      this.maskScene.children = []
      renderer.setClearColor(_clear.set(0x000000), 0)
      draw(passes.edges, this.edges)
    }
    draw(passes.final, output)
    renderer.setRenderTarget(null)
  }

  dispose() {
    this.disposed = true
    for (const quad of Object.values(this.passes))
      (quad.material as THREE.Material).dispose()
    ;(this.maskScene.overrideMaterial as THREE.Material).dispose()
    const targets = [this.sceneTarget, this.halfTarget, this.mask, this.edges]
    for (const t of [...targets, ...this.ao, ...this.blur]) t.dispose()
    this.depth.dispose()
  }

  private resize(w: number, h: number) {
    if (this.size.value.x === w && this.size.value.y === h) return
    const half = [Math.max(1, Math.floor(w / 2)), Math.max(1, Math.floor(h / 2))] as const
    const blur = [
      Math.max(1, Math.round(this.viewSize.value.x / (this.options.blurTexel || 1))),
      Math.max(1, Math.round(this.viewSize.value.y / (this.options.blurTexel || 1))),
    ] as const
    this.size.value.set(w, h)
    this.half.value.set(...half)
    this.blurSize.value.set(...blur)
    this.sceneTarget.setSize(w, h)
    this.mask.setSize(w, h)
    for (const t of [this.halfTarget, this.edges, ...this.ao]) t.setSize(...half)
    for (const t of this.blur) t.setSize(...blur)
  }

  private syncPanels() {
    const height = this.viewSize.value.y
    const { count, rects, styles } = blurRegions
    for (let i = 0; i < MAX_BLUR_REGIONS; i++) {
      if (i >= count) {
        this.styles[i].set(0, 0, 0, 0)
        continue
      }
      const [x, y, w, h] = rects.subarray(i * 4, i * 4 + 4)
      this.rects[i].set(x, height - y - h, w, h)
      this.styles[i].set(styles[i * 2], styles[i * 2 + 1], 0, 0)
    }
    return count
  }

  // ——— Node helpers ———

  private depthAt(p: Int2): Float {
    const limit = ivec2(this.size).sub(1)
    return float(textureLoad(this.depth, clampPixel(p, limit)).x)
  }

  private viewPosition(px: Vec2, depth: Float): Vec3 {
    const { near, far, proj, size } = this
    const uv = px.div(size).mul(2).sub(1)
    const dist = near
      .mul(far)
      .div(far.sub(depth.mul(far.sub(near))))
      .toVar()
    return vec3(
      vec2(uv.x, uv.y.negate()).add(proj.zw).div(proj.xy).mul(dist),
      dist.negate(),
    )
  }

  /** Normal from neighbouring depths, using the smoother side of each axis. */
  private normalAt(p: Int2, depth: Float, position: Vec3): Vec3 {
    const c = toVec2(p).add(0.5).toVar()
    const axis = (x: number, y: number) => {
      const before = this.depthAt(p.sub(ivec2(x, y))).toVar()
      const after = this.depthAt(p.add(ivec2(x, y))).toVar()
      const before2 = this.depthAt(p.sub(ivec2(2 * x, 2 * y)))
      const after2 = this.depthAt(p.add(ivec2(2 * x, 2 * y)))
      const errorBefore = before.mul(2).sub(before2).sub(depth).abs()
      const errorAfter = after.mul(2).sub(after2).sub(depth).abs()
      return select(
        errorBefore.lessThan(errorAfter),
        position.sub(this.viewPosition(c.sub(vec2(x, y)), before)),
        this.viewPosition(c.add(vec2(x, y)), after).sub(position),
      )
    }
    // Pixel y runs down, view y up.
    return normalize(cross(axis(1, 0), axis(0, 1).negate()))
  }

  private noiseAt(p: Int2): Vec4 {
    const y = int(this.half.y).sub(1).sub(p.y)
    return vec4(textureLoad(noise, ivec2(p.x.bitAnd(127), y.bitAnd(127))))
  }

  // ——— Ambient occlusion: N8AO at half resolution ———

  private aoPasses() {
    const [halfDepth, halfNormal] = this.halfTarget.textures
    const toFull = this.size.div(this.half)

    // The struct has to be the outermost node, so the normal leaves the Fn this way.
    const normalOut = property('vec4', 'halfNormal')
    const depthOut = Fn(() => {
      const p = ivec2(screenCoordinate.xy).toVar()
      const base = p.mul(2).toVar()
      const offsets = [ivec2(0, 1), ivec2(1, 1), ivec2(0, 0), ivec2(1, 0)]
      const d = offsets.map((o) => this.depthAt(base.add(o)).toVar())
      const nearest = min(min(d[0], d[1]), min(d[2], d[3]))
      const farthest = max(max(d[0], d[1]), max(d[2], d[3]))
      // Checkerboard between nearest and farthest to avoid bias.
      const flippedY = int(this.half.y).sub(1).sub(p.y)
      const odd = p.x.add(flippedY).add(1).bitAnd(1).equal(1)
      const pick = select(odd, farthest, nearest).toVar()
      const chosen = base
        .add(
          select(
            d[0].equal(pick),
            offsets[0],
            select(
              d[1].equal(pick),
              offsets[1],
              select(d[2].equal(pick), offsets[2], offsets[3]),
            ),
          ),
        )
        .toVar()
      const position = this.viewPosition(toVec2(chosen).add(0.5), pick).toVar()
      // Not an If(): r188 leaves those out of a Fn that feeds an outputStruct().
      // Background pixels get a meaningless normal, which nothing reads.
      normalOut.assign(vec4(this.normalAt(chosen, pick, position), 0))
      return vec4(pick, 0, 0, 1)
    })()
    const downsample = outputStruct(depthOut, normalOut)

    const occlusion = Fn(() => {
      const p = ivec2(screenCoordinate.xy).toVar()
      const depth = float(textureLoad(halfDepth, p).x).toVar()
      const n = textureLoad(halfNormal, p).xyz.toVar()
      const result = float(1).toVar()
      If(depth.lessThan(1), () => {
        const position = this.viewPosition(screenCoordinate.xy.mul(toFull), depth).toVar()
        const noise = this.noiseAt(p).toVar()
        const helper = select(n.y.greaterThan(0.99), vec3(1, 0, 0), vec3(0, 1, 0))
        const tangent = normalize(cross(helper, n)).toVar()
        const bitangent = cross(n, tangent).toVar()
        const angle = noise.x.mul(TAU)
        const c = cos(angle).toVar()
        const s = sin(angle).toVar()
        const occluded = float(0).toVar()
        const total = float(0).toVar()
        hemisphere.forEach(([x, y, z], i) => {
          const direction = tangent
            .mul(c.mul(x).add(s.mul(y)))
            .add(bitangent.mul(c.mul(y).sub(s.mul(x))))
            .add(n.mul(z))
          const reach = fract(noise.y.add(i / AO_SAMPLES)).mul(AO_RADIUS)
          const sp = position.add(direction.mul(reach)).toVar()
          const distWorld = sp.z.negate().toVar()
          const ndc = sp.xy.mul(this.proj.xy).div(distWorld).sub(this.proj.zw).toVar()
          const uv = vec2(ndc.x, ndc.y.negate()).mul(0.5).add(0.5).toVar()
          const inside = ndc.x.abs().lessThan(1).and(ndc.y.abs().lessThan(1))
          If(inside, () => {
            total.addAssign(1)
            const q = ivec2(uv.mul(this.half)).toVar()
            const sampleDepth = float(textureLoad(halfDepth, q).x).toVar()
            const distSample = this.viewPosition(vec2(0), sampleDepth).z.negate().toVar()
            const diff = vec2(p.x.sub(q.x), q.y.sub(p.y)).add(0.5).toVar()
            const hit = distSample
              .lessThan(distWorld)
              .and(sampleDepth.notEqual(depth))
              .and(dot(diff, diff).greaterThanEqual(1))
            If(hit, () => {
              const falloff = float(AO_FALLOFF).div(distWorld.sub(distSample))
              occluded.addAssign(smoothstep(0, 1, falloff))
            })
          })
        })
        result.assign(clamp(float(1).sub(occluded.div(max(total, 1))), 0, 1))
      })
      return vec4(result, n.mul(0.5).add(0.5))
    })()

    const isLow = this.options.ao === 'low'
    const kernel = denoiseKernel(isLow ? 2 : 4)
    const radius = isLow ? 3 : 6
    const denoise = (source: THREE.Texture, channel: 'z' | 'w') =>
      Fn(() => {
        const p = ivec2(screenCoordinate.xy).toVar()
        const data = vec4(textureLoad(source, p)).toVar()
        const depth = float(textureLoad(halfDepth, p).x).toVar()
        const result = data.x.toVar()
        If(depth.lessThan(1), () => {
          const n = data.yzw.mul(2).sub(1).toVar()
          const position = this.viewPosition(screenCoordinate.xy.mul(toFull), depth).toVar()
          const angle = this.noiseAt(p)[channel].mul(TAU)
          const c = cos(angle).toVar()
          const s = sin(angle).toVar()
          const sum = data.x.toVar()
          const count = float(1).toVar()
          for (const [x, y] of kernel) {
            const offset = vec2(c.mul(x).add(s.mul(y)), s.mul(x).sub(c.mul(y))).mul(radius)
            const sp = screenCoordinate.xy.add(offset).toVar()
            const tap = texture(source, sp.div(this.half), 0).toVar()
            const q = clampPixel(ivec2(sp), ivec2(this.half).sub(1))
            const d = float(textureLoad(halfDepth, q).x).toVar()
            const plane = dot(this.viewPosition(sp.mul(toFull), d).sub(position), n).abs()
            const facing = max(dot(n, tap.yzw.mul(2).sub(1)), 0)
            const w = exp(plane.negate().div(AO_FALLOFF))
              .mul(facing)
              .mul(select(d.lessThan(1), float(1), float(0)))
              .toVar()
            sum.addAssign(tap.x.mul(w))
            count.addAssign(w)
          }
          result.assign(clamp(sum.div(count), 0, 1))
          result.assign(select(result.equal(0), float(1), result))
        })
        return vec4(result, data.yzw)
      })()

    return {
      downsample: pass('ao downsample', downsample),
      ao: pass('ao', occlusion),
      denoiseA: pass('ao denoise a', denoise(this.ao[0].texture, 'w')),
      denoiseB: pass('ao denoise b', denoise(this.ao[1].texture, 'z')),
    }
  }

  /** Depth- and normal-aware 3×3 upsample of the half-res AO. */
  private upsampledAO(p: Int2): Float {
    const map = this.ao[0].texture
    const depth = this.depthAt(p).toVar()
    const result = float(1).toVar()
    If(depth.lessThan(1), () => {
      const position = this.viewPosition(toVec2(p).add(0.5), depth).toVar()
      const n = this.normalAt(p, depth, position).toVar()
      const limit = ivec2(this.half).sub(1).toVar()
      const base = p.div(2).toVar()
      const sum = float(0).toVar()
      const total = float(0).toVar()
      for (let y = -1; y <= 1; y++) {
        for (let x = -1; x <= 1; x++) {
          const h = clampPixel(base.add(ivec2(x, y)), limit)
          const info = vec4(textureLoad(map, h)).toVar()
          const d = float(textureLoad(this.halfTarget.textures[0], h).x)
          const sp = this.viewPosition(toVec2(h.mul(2).add(ivec2(0, 2))), d)
          const w = exp(dot(sp.sub(position), n).abs().mul(-2))
            .mul(max(dot(n, info.yzw.mul(2).sub(1)), 0))
            .toVar()
          sum.addAssign(info.x.mul(w))
          total.addAssign(w)
        }
      }
      const nearest = float(textureLoad(map, clampPixel(base, limit)).x)
      result.assign(select(total.equal(0), nearest, sum.div(max(total, 1e-20))))
    })
    return result
  }

  // ——— Outline ———

  private edgesNode() {
    const mask = this.mask.texture
    return Fn(() => {
      const t = vec2(1).div(this.half).toVar()
      const at = (x: number, y: number) =>
        texture(mask, screenUV.add(t.mul(vec2(x, y))), 0).x
      const d = vec2(at(1, 0).sub(at(-1, 0)), at(0, 1).sub(at(0, -1)))
      return vec4(length(d).mul(0.5), 0, 0, 1)
    })()
  }

  // ——— Frosted panels ———

  private blurPasses() {
    const coarse = (uv: Vec2) => {
      const c = texture(this.sceneTarget.texture, uv, 0).toVar()
      if (this.options.ao === 'off') return vec4(c)
      const ao = pow(texture(this.ao[0].texture, uv, 0).x, AO_INTENSITY)
      return vec4(c.rgb.mul(ao), c.a)
    }
    const down = Fn(() => {
      const d = vec2(0.25).div(this.blurSize).toVar()
      return coarse(screenUV.add(d.mul(vec2(-1, -1))))
        .add(coarse(screenUV.add(d.mul(vec2(1, -1)))))
        .add(coarse(screenUV.add(d.mul(vec2(-1, 1)))))
        .add(coarse(screenUV.add(d)))
        .mul(0.25)
    })()
    const taps = gaussianTaps(BLUR_SIGMA_CSS_PX / (this.options.blurTexel || 1))
    const gaussian = (source: THREE.Texture, x: number, y: number) =>
      Fn(() => {
        const texel = vec2(x, y).div(this.blurSize).toVar()
        const sum = vec4(texture(source, screenUV, 0))
          .mul(taps[0].weight)
          .toVar()
        for (const { offset, weight } of taps.slice(1)) {
          const o = texel.mul(offset).toVar()
          sum.addAssign(
            texture(source, screenUV.add(o), 0)
              .add(texture(source, screenUV.sub(o), 0))
              .mul(weight),
          )
        }
        return sum
      })()
    return {
      down: pass('panel blur down', down),
      x: pass('panel blur x', gaussian(this.blur[0].texture, 1, 0)),
      y: pass('panel blur y', gaussian(this.blur[1].texture, 0, 1)),
    }
  }

  private panelMask() {
    const rects = uniformArray<'vec4'>(this.rects)
    const styles = uniformArray<'vec4'>(this.styles)
    const p = screenUV.mul(this.viewSize).toVar()
    const mask = float(0).toVar()
    for (let i = 0; i < MAX_BLUR_REGIONS; i++) {
      const style = vec4(styles.element(i)).toVar()
      If(style.y.greaterThan(0), () => {
        const r = vec4(rects.element(i)).toVar()
        const halfSize = r.zw.mul(0.5).toVar()
        const radius = min(style.x, min(halfSize.x, halfSize.y)).toVar()
        const q = p.sub(r.xy.add(halfSize)).abs().sub(halfSize).add(radius).toVar()
        const d = length(max(q, vec2(0)))
          .add(min(max(q.x, q.y), 0))
          .sub(radius)
        mask.assign(max(mask, clamp(float(0.5).sub(d), 0, 1).mul(style.y)))
      })
    }
    return mask
  }

  // ——— Composite ———

  private compositeNode() {
    // #48D597, linear
    const { ao, blurTexel, transparent } = this.options
    const outline = vec3(0.064803, 0.665387, 0.309469)
    return Fn(() => {
      const p = ivec2(screenCoordinate.xy).toVar()
      const panel = blurTexel > 0 ? this.panelMask() : float(0)
      const color = vec4(0).toVar()
      If(panel.lessThan(1), () => {
        color.assign(textureLoad(this.sceneTarget.texture, p))
        if (ao !== 'off')
          color.assign(vec4(color.rgb.mul(pow(this.upsampledAO(p), AO_INTENSITY)), color.a))
        If(this.hasSelection.greaterThan(0.5), () => {
          const edge = texture(this.edges.texture, screenUV, 0)
            .x.mul(EDGE_STRENGTH)
            .mul(textureLoad(this.mask.texture, p).x)
            .toVar()
          color.assign(mix(color, vec4(outline.mul(edge), edge), edge))
        })
      })
      If(panel.greaterThan(0), () => {
        const blurred = texture(this.blur[0].texture, screenUV, 0).toVar()
        const over = blurred.rgb.add(this.background.mul(float(1).sub(blurred.a)))
        color.assign(mix(color, vec4(over, 1), panel))
      })
      const c = clamp(color.rgb, 0, 1).toVar()
      const encoded = vec3(encodeSrgb(c.x), encodeSrgb(c.y), encodeSrgb(c.z))
      const alpha = clamp(color.a, 0, 1)
      // Exports keep their transparency. On the page, blend over the background here
      // so the browser can treat the canvas as opaque.
      if (transparent) return vec4(encoded, alpha)
      return vec4(mix(this.backgroundSrgb, encoded, alpha), 1)
    })()
  }
}
