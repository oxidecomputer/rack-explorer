/*
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, you can obtain one at https://mozilla.org/MPL/2.0/.
 *
 * Copyright Oxide Computer Company
 */

// Rack impostors: every configurator rack after the first is a 10-triangle box
// that looks like the full model.
//
// Bake: the real rack is rendered orthographically from five sides (nothing sees
// the underside) into one atlas of material properties, not lit color:
//   0  RGBA8 sRGB  base color, coverage
//   1  RGBA8       normal across the face (u, v), roughness, metalness
//   2  RG16F       height above the far side of the box (0–1), emissive strength
// Draw: the box's fragment shader walks the view ray through the height of the face
// it entered, texel column by texel column, so bays and handles keep their parallax
// and shelves a millimetre thick aren't stepped over. A second, coarse map with the
// highest point of each CELL × CELL block lets it cross empty space quickly. The
// baked properties at the hit then go through three's own lighting. The impostors therefore follow the HDRI,
// intensity and camera exactly as the modelled rack does. The hit's depth is
// written out so ambient occlusion and intersections see the relief too.

import * as THREE from 'three'
import { FullScreenQuad } from 'three/addons/postprocessing/Pass.js'

import { RACK_PITCH } from '../data/configurator'

type Vec3 = [number, number, number]

/** Box faces in atlas order. `u × v = n`, with u to the right and v up when
 *  looking at the face from outside. `density` is relative to the front. */
const FACES: { u: Vec3; v: Vec3; n: Vec3; density: number }[] = [
  { u: [1, 0, 0], v: [0, 1, 0], n: [0, 0, 1], density: 1 }, // front
  { u: [-1, 0, 0], v: [0, 1, 0], n: [0, 0, -1], density: 0.5 }, // back
  { u: [0, 0, -1], v: [0, 1, 0], n: [1, 0, 0], density: 0.5 }, // right
  { u: [0, 0, 1], v: [0, 1, 0], n: [-1, 0, 0], density: 0.5 }, // left
  { u: [1, 0, 0], v: [0, 0, -1], n: [0, 1, 0], density: 0.5 }, // top
]

/** Atlas pixels per scene unit (≈ metre) on the front face. */
const DENSITY_HIGH = 1024
const DENSITY_LOW = 512
/** Atlas pixels per block of the coarse height map. Faces are aligned to it. */
const CELL = 16
/** Empty pixels around each face, so mips up to MAX_LOD don't mix faces. */
const GUTTER = CELL
const MAX_LOD = 4

/** Extent of `size` along an axis-aligned unit vector. */
const along = (size: THREE.Vector3, axis: Vec3) =>
  Math.abs(size.x * axis[0]) + Math.abs(size.y * axis[1]) + Math.abs(size.z * axis[2])

type Rect = { x: number; y: number; w: number; h: number }

function layoutAtlas(size: THREE.Vector3, density: number) {
  const dims = FACES.map((f) => ({
    w: Math.ceil((along(size, f.u) * density * f.density) / CELL) * CELL,
    h: Math.ceil((along(size, f.v) * density * f.density) / CELL) * CELL,
  }))
  // Columns of [front], [right, left], [back, top]. The half-density faces are
  // half as tall, so each column comes out about the height of the front.
  const rects: Rect[] = []
  let x = GUTTER
  let height = 0
  for (const column of [[0], [2, 3], [1, 4]]) {
    let y = GUTTER
    let width = 0
    for (const i of column) {
      rects[i] = { x, y, ...dims[i] }
      y += dims[i].h + GUTTER
      width = Math.max(width, dims[i].w)
    }
    x += width + GUTTER
    height = Math.max(height, y)
  }
  return { rects, width: x, height }
}

// ——— Bake ———

/** A copy of `source` that writes material properties instead of lit color. */
function createBakeMaterial(source: THREE.Material): THREE.Material {
  const src = source as THREE.MeshStandardMaterial
  const mat = new THREE.MeshStandardMaterial({
    color: src.color,
    map: src.map,
    alphaMap: src.alphaMap,
    alphaTest: src.alphaTest,
    side: src.side,
    vertexColors: src.vertexColors,
    // The shared perforation material is Lambert, which has neither.
    roughness: src.roughness ?? 1,
    metalness: src.metalness ?? 0,
    emissive: src.emissive,
    emissiveIntensity: src.emissiveIntensity,
  })
  mat.onBeforeCompile = (shader) => {
    shader.fragmentShader = shader.fragmentShader
      .replace(
        'void main() {',
        `layout(location = 1) out highp vec4 gSurface;
        layout(location = 2) out highp vec4 gRelief;
        void main() {`,
      )
      // The target is SRGB8_ALPHA8, so linear in, encoded by the GPU.
      .replace(
        '#include <colorspace_fragment>',
        `pc_fragColor = vec4( diffuseColor.rgb, 1.0 );
        // The bake camera's axes are the face's u and v.
        gSurface = vec4( normal.xy * 0.5 + 0.5, roughnessFactor, metalnessFactor );
        gRelief = vec4( 1.0 - gl_FragCoord.z, totalEmissiveRadiance.g, 0.0, 1.0 );`,
      )
  }
  mat.customProgramCacheKey = () => 'rack-impostor-bake'
  return mat
}

export type ImpostorPart = {
  scene: THREE.Object3D
  /** Where the part sits in the rack; one copy each. */
  positions: Vec3[]
  /** Bake only the positions in the current sled configuration. */
  isSled: boolean
}

type BakeBatch = {
  mesh: THREE.InstancedMesh
  part: ImpostorPart
  /** Transforms of this mesh within its part. */
  locals: THREE.Matrix4[]
}

export type RackImpostor = ReturnType<typeof createRackImpostor>

/** Holds the bake scene and atlas for one rack. `bake` is cheap enough to run
 *  whenever the sled count changes. */
export function createRackImpostor(parts: ImpostorPart[], lowQuality: boolean) {
  const scene = new THREE.Scene()
  const materials = new Map<THREE.Material, THREE.Material>()
  const batches: BakeBatch[] = []
  const matrix = new THREE.Matrix4()

  const bakeMaterial = (source: THREE.Material) => {
    let mat = materials.get(source)
    if (!mat) materials.set(source, (mat = createBakeMaterial(source)))
    return mat
  }

  const place = (batch: BakeBatch, slots: ReadonlySet<number> | null) => {
    let n = 0
    batch.part.positions.forEach((position, slot) => {
      if (slots && batch.part.isSled && !slots.has(slot)) return
      for (const local of batch.locals) {
        matrix.makeTranslation(...position).multiply(local)
        batch.mesh.setMatrixAt(n++, matrix)
      }
    })
    batch.mesh.count = n
    batch.mesh.instanceMatrix.needsUpdate = true
  }

  for (const part of parts) {
    part.scene.updateMatrixWorld(true)
    part.scene.traverse((child) => {
      if (!(child instanceof THREE.Mesh)) return
      const locals: THREE.Matrix4[] = []
      if (child instanceof THREE.InstancedMesh) {
        for (let i = 0; i < child.count; i++) {
          child.getMatrixAt(i, matrix)
          locals.push(child.matrixWorld.clone().multiply(matrix))
        }
      } else {
        locals.push(child.matrixWorld.clone())
      }
      const material = Array.isArray(child.material)
        ? child.material.map(bakeMaterial)
        : bakeMaterial(child.material)
      const mesh = new THREE.InstancedMesh(
        child.geometry,
        material,
        locals.length * part.positions.length,
      )
      mesh.frustumCulled = false
      const batch = { mesh, part, locals }
      place(batch, null)
      batches.push(batch)
      scene.add(mesh)
    })
  }

  // Bounds with every bay filled, so they don't move with the configuration.
  const bounds = new THREE.Box3().setFromObject(scene)
  // The legs' lowest point can dip under the floor; the box stops above it.
  bounds.min.y = Math.max(bounds.min.y, 0)
  const size = bounds.getSize(new THREE.Vector3())
  const center = bounds.getCenter(new THREE.Vector3())

  const { rects, width, height } = layoutAtlas(
    size,
    lowQuality ? DENSITY_LOW : DENSITY_HIGH,
  )
  const target = new THREE.WebGLRenderTarget(width, height, {
    count: 3,
    minFilter: THREE.LinearMipmapLinearFilter,
    magFilter: THREE.LinearFilter,
    generateMipmaps: true,
    // Attached by `bake` for as long as it runs.
    depthBuffer: false,
  })
  const [albedo, surface, relief] = target.textures
  albedo.colorSpace = THREE.SRGBColorSpace
  relief.format = THREE.RGFormat
  relief.type = THREE.HalfFloatType

  // Highest point of each CELL × CELL block, for skipping empty space.
  const peaks = new THREE.WebGLRenderTarget(width / CELL, height / CELL, {
    format: THREE.RedFormat,
    type: THREE.HalfFloatType,
    minFilter: THREE.NearestFilter,
    magFilter: THREE.NearestFilter,
    depthBuffer: false,
  })
  const peakPass = new FullScreenQuad(
    new THREE.ShaderMaterial({
      uniforms: { relief: { value: relief } },
      vertexShader: 'void main() { gl_Position = vec4( position.xy, 0.0, 1.0 ); }',
      fragmentShader: /* glsl */ `
        uniform highp sampler2D relief;
        void main() {
          ivec2 origin = ivec2( gl_FragCoord.xy ) * ${CELL};
          highp float peak = 0.0;
          for ( int y = 0; y < ${CELL}; y ++ )
            for ( int x = 0; x < ${CELL}; x ++ )
              peak = max( peak, texelFetch( relief, origin + ivec2( x, y ), 0 ).r );
          gl_FragColor = vec4( peak );
        }`,
      depthTest: false,
      depthWrite: false,
    }),
  )

  const cameras = FACES.map((f) => {
    const w = along(size, f.u) / 2
    const h = along(size, f.v) / 2
    const d = along(size, f.n)
    const camera = new THREE.OrthographicCamera(-w, w, h, -h, 0, d)
    const n = new THREE.Vector3(...f.n)
    camera.matrixAutoUpdate = false
    camera.matrix
      .makeBasis(new THREE.Vector3(...f.u), new THREE.Vector3(...f.v), n)
      .setPosition(center.clone().addScaledVector(n, d / 2))
    camera.updateMatrixWorld(true)
    return camera
  })

  const prevColor = new THREE.Color()

  return {
    size,
    center,
    albedo,
    surface,
    relief,
    peaks: peaks.texture,
    /** Atlas rect per face in pixels, as (offset, size). */
    rects: rects.map((r) => new THREE.Vector4(r.x, r.y, r.w, r.h)),

    /** Compile the bake's shaders, and those of `mesh` as drawn in `mainScene`,
     *  without blocking where the browser can. */
    async compile(
      gl: THREE.WebGLRenderer,
      mesh: THREE.Object3D,
      camera: THREE.Camera,
      mainScene: THREE.Scene,
    ) {
      // Shaders differ between the canvas and a render target; both the bake and
      // the composer draw to a target.
      const prevTarget = gl.getRenderTarget()
      gl.setRenderTarget(target)
      const pending = [
        gl.compileAsync(scene, cameras[0]),
        gl.compileAsync(mesh, camera, mainScene),
      ]
      gl.setRenderTarget(prevTarget)
      await Promise.all(pending)
    },

    bake(gl: THREE.WebGLRenderer, slots: ReadonlySet<number> | null) {
      for (const batch of batches) if (batch.part.isSled) place(batch, slots)
      // The perforation mask loads on its own schedule; pick it up when it's in.
      for (const [source, mat] of materials) {
        const from = (source as THREE.MeshStandardMaterial).alphaMap
        const to = mat as THREE.MeshStandardMaterial
        if (from === to.alphaMap) continue
        to.alphaMap = from
        to.needsUpdate = true
      }

      const prevTarget = gl.getRenderTarget()
      const prevAlpha = gl.getClearAlpha()
      const prevAutoClear = gl.autoClear
      gl.getClearColor(prevColor)
      gl.autoClear = false
      gl.setClearColor(0x000000, 0)
      target.scissorTest = false
      target.viewport.set(0, 0, width, height)
      gl.setRenderTarget(target)
      // Only the bake needs a depth buffer, and it's as big as the atlas (~16 MB),
      // so it's created here and freed below. Three has no API for that.
      const ctx = gl.getContext() as WebGL2RenderingContext
      const depth = ctx.createRenderbuffer()
      ctx.bindRenderbuffer(ctx.RENDERBUFFER, depth)
      ctx.renderbufferStorage(ctx.RENDERBUFFER, ctx.DEPTH_COMPONENT24, width, height)
      ctx.framebufferRenderbuffer(
        ctx.FRAMEBUFFER,
        ctx.DEPTH_ATTACHMENT,
        ctx.RENDERBUFFER,
        depth,
      )
      gl.clear()
      cameras.forEach((camera, i) => {
        const r = rects[i]
        target.viewport.set(r.x, r.y, r.w, r.h)
        target.scissor.set(r.x, r.y, r.w, r.h)
        target.scissorTest = true
        gl.setRenderTarget(target)
        // Build the mip chain once, after the last face.
        for (const t of target.textures) t.generateMipmaps = i === cameras.length - 1
        gl.render(scene, camera)
      })
      gl.setRenderTarget(target)
      ctx.framebufferRenderbuffer(
        ctx.FRAMEBUFFER,
        ctx.DEPTH_ATTACHMENT,
        ctx.RENDERBUFFER,
        null,
      )
      ctx.bindRenderbuffer(ctx.RENDERBUFFER, null)
      ctx.deleteRenderbuffer(depth)
      gl.setRenderTarget(peaks)
      peakPass.render(gl)
      gl.setRenderTarget(prevTarget)
      gl.setClearColor(prevColor, prevAlpha)
      gl.autoClear = prevAutoClear
    },

    /** Geometries belong to the shared GLTF cache and are left alone. */
    dispose() {
      target.dispose()
      peaks.dispose()
      peakPass.material.dispose()
      peakPass.dispose()
      for (const { mesh } of batches) mesh.dispose()
      for (const mat of materials.values()) mat.dispose()
    },
  }
}

// ——— Draw ———

/** Unit-cube faces, in FACES order, as a box of the impostor's size centered on
 *  its bounds. Each vertex carries its face index in `face`. */
export function createImpostorGeometry({ size, center }: RackImpostor) {
  const position: number[] = []
  const normal: number[] = []
  const face: number[] = []
  const index: number[] = []
  const p = new THREE.Vector3()
  FACES.forEach((f, i) => {
    for (const [s, t] of [
      [-1, -1],
      [1, -1],
      [1, 1],
      [-1, 1],
    ]) {
      p.set(
        f.n[0] + s * f.u[0] + t * f.v[0],
        f.n[1] + s * f.u[1] + t * f.v[1],
        f.n[2] + s * f.u[2] + t * f.v[2],
      )
      p.multiply(size).multiplyScalar(0.5).add(center)
      position.push(p.x, p.y, p.z)
      normal.push(...f.n)
      face.push(i)
    }
    const v = i * 4
    index.push(v, v + 1, v + 2, v, v + 2, v + 3)
  })
  const geo = new THREE.InstancedBufferGeometry()
  geo.setAttribute('position', new THREE.Float32BufferAttribute(position, 3))
  geo.setAttribute('normal', new THREE.Float32BufferAttribute(normal, 3))
  geo.setAttribute('face', new THREE.Float32BufferAttribute(face, 1))
  geo.setIndex(index)
  return geo
}

const VERTEX_PARS = /* glsl */ `
attribute float face;
/** Which sides stand flush against a neighbour: 1 = right, 2 = left, 3 = both. */
attribute float hiddenSides;
varying highp vec3 vBoxPos;
flat varying highp vec3 vBoxCamera;
flat varying highp vec2 vDepthTerms;
flat varying highp int vFace;
flat varying highp float vHiddenSides;
void main() {`

const VERTEX_MAIN = /* glsl */ `
#include <project_vertex>
vBoxPos = position;
// Impostors are only ever translated.
vBoxCamera = cameraPosition - ( modelMatrix * instanceMatrix )[ 3 ].xyz;
vDepthTerms = vec2( projectionMatrix[ 2 ][ 2 ], projectionMatrix[ 3 ][ 2 ] );
vFace = int( face + 0.5 );
vHiddenSides = hiddenSides;
// Nothing sees a side pressed against the next rack: collapse it.
if ( ( vFace == 2 && mod( hiddenSides, 2.0 ) > 0.5 ) || ( vFace == 3 && hiddenSides > 1.5 ) )
  gl_Position = vec4( 0.0, 0.0, 2.0, 1.0 );
`

const FRAGMENT_PARS = /* glsl */ `
#ifdef GL_EXT_conservative_depth
  layout( depth_greater ) out highp float gl_FragDepth;
#endif
uniform highp sampler2D impostorAlbedo;
uniform highp sampler2D impostorSurface;
uniform highp sampler2D impostorRelief;
uniform highp sampler2D impostorPeaks;
uniform highp vec4 impostorRects[ 5 ];
uniform highp vec3 impostorU[ 5 ];
uniform highp vec3 impostorV[ 5 ];
uniform highp vec3 impostorN[ 5 ];
uniform highp vec3 impostorSize;
uniform highp vec3 impostorCenter;
varying highp vec3 vBoxPos;
flat varying highp vec3 vBoxCamera;
flat varying highp vec2 vDepthTerms;
flat varying highp int vFace;
flat varying highp float vHiddenSides;

/** Whether the rack covers face-space point \`p\` (0–1) when seen from the side.
 *  Height alone would extend the feet from the front of the rack to the back. */
bool impostorSolid( highp vec3 p ) {
  if ( vFace == 4 ) return true;
  highp vec4 side = impostorRects[ vFace < 2 ? 2 : 0 ];
  highp float u = vFace == 0 || vFace == 3 ? 1.0 - p.z : p.z;
  highp vec2 px = clamp( vec2( u, p.y ) * side.zw, vec2( 0.5 ), side.zw - 0.5 );
  return texelFetch( impostorRelief, ivec2( side.xy + px ), 0 ).r > 0.0;
}

void main() {`

// Runs where three would sample `map`. Leaves the baked properties in locals the
// later replacements read.
const FRAGMENT_HIT = /* glsl */ `
highp vec4 rect = impostorRects[ vFace ];
highp vec3 faceU = impostorU[ vFace ];
highp vec3 faceV = impostorV[ vFace ];
highp vec3 faceN = impostorN[ vFace ];
// Work in face space: xy = pixels across the face, z = height, 0–1 in the box.
highp vec3 boxSize = vec3(
  abs( dot( impostorSize, faceU ) ), abs( dot( impostorSize, faceV ) ), abs( dot( impostorSize, faceN ) ) );
highp vec3 toFace = vec3( rect.zw, 1.0 ) / boxSize;
highp vec3 rel = vBoxPos - impostorCenter;
highp vec3 entry = vec3( dot( rel, faceU ), dot( rel, faceV ), dot( rel, faceN ) ) * toFace
  + 0.5 * vec3( rect.zw, 1.0 );
highp vec3 toEntry = vBoxPos - vBoxCamera;
highp vec3 dir = vec3( dot( toEntry, faceU ), dot( toEntry, faceV ), dot( toEntry, faceN ) ) * toFace;
dir.xy += vec2( lessThan( abs( dir.xy ), vec2( 1e-4 ) ) ) * 2e-4;
dir.z = min( dir.z, -1e-5 );

// Texture footprint from the box surface, which is smooth where the hit isn't,
// limited to the mips the gutters keep clean.
highp vec2 gradX = dFdx( entry.xy );
highp vec2 gradY = dFdy( entry.xy );
highp float footprint = sqrt( max( dot( gradX, gradX ), dot( gradY, gradY ) ) );
highp float gradScale = min( 1.0, ${(2 ** MAX_LOD).toFixed(1)} / max( footprint, 1e-6 ) );
highp vec2 atlasTexel = 1.0 / vec2( textureSize( impostorRelief, 0 ) );
gradX *= gradScale * atlasTexel;
gradY *= gradScale * atlasTexel;

// Walk the grid. In the coarse map, skip blocks the ray stays above; otherwise go
// through the block's texel columns, stopping at the first one the ray enters
// from the side (a wall) or comes down on (a surface the bake saw).
highp vec2 forward = step( 0.0, dir.xy );
highp vec2 nudge = ( forward * 2.0 - 1.0 ) * 0.01;
highp float t = 0.0;
highp float tBlock = 0.0;
highp float columnTop = 0.0;
highp vec2 column = vec2( 0.0 );
bool fine = false;
bool hit = false;
bool acrossU = false;
bool crossed = false;
// Racks touch at the body, but details like the logo stick out a little past it.
// Where there's a neighbour (at low u, at high u), stop at the body.
bool rightNeighbour = mod( vHiddenSides, 2.0 ) > 0.5;
bool leftNeighbour = vHiddenSides > 1.5;
bvec2 neighbours = faceU.x > 0.5 ? bvec2( leftNeighbour, rightNeighbour )
  : faceU.x < - 0.5 ? bvec2( rightNeighbour, leftNeighbour ) : bvec2( false );
// One texel further in, so filtering doesn't pick those details up either.
highp float inset = 0.5 * ( rect.z - ${RACK_PITCH} * toFace.x ) + 1.0;
highp vec2 sideLimits = vec2( neighbours.x ? inset : 0.0, rect.z - ( neighbours.y ? inset : 0.0 ) );
for ( int i = 0; i < IMPOSTOR_STEPS; i ++ ) {
  highp float cell = fine ? 1.0 : ${CELL.toFixed(1)};
  highp vec2 at = entry.xy + dir.xy * t + nudge;
  highp vec2 corner = floor( at / cell ) * cell;
  if ( corner.y < 0.0 || corner.y >= rect.w ) break;
  bool pastLow = at.x < sideLimits.x;
  if ( pastLow || at.x >= sideLimits.y ) {
    // Into the rack next door. It's identical, so that's the same height map, one
    // rack over.
    if ( crossed || ! ( pastLow ? neighbours.x : neighbours.y ) ) break;
    crossed = true;
    fine = false;
    entry.x += ( pastLow ? 1.0 : - 1.0 ) * ( rect.z - 2.0 * inset );
    continue;
  }
  highp vec2 tEdge = ( corner + forward * cell - entry.xy ) / dir.xy;
  highp float tNext = max( t, min( tEdge.x, tEdge.y ) );
  highp float zNext = entry.z + dir.z * tNext;
  if ( fine ) {
    columnTop = texelFetch( impostorRelief, ivec2( rect.xy + corner ), 0 ).r;
    column = corner;
    if ( columnTop > 0.0 && zNext <= columnTop ) {
      // Already below the top on the way in means a wall, hit right here.
      highp float tHit = max( t, ( columnTop - entry.z ) / dir.z );
      if ( impostorSolid( ( entry + dir * tHit ) / vec3( rect.zw, 1.0 ) ) ) {
        t = tHit;
        hit = true;
        break;
      }
    }
  } else {
    highp float peak = texelFetch( impostorPeaks, ivec2( ( rect.xy + corner ) / ${CELL.toFixed(1)} ), 0 ).r;
    if ( peak > 0.0 && zNext <= peak ) {
      // Drop to the block's highest point, then look closer.
      t = max( t, ( peak - entry.z ) / dir.z );
      tBlock = tNext;
      fine = true;
      continue;
    }
  }
  if ( zNext <= 0.0 ) break;
  acrossU = tEdge.x < tEdge.y;
  t = tNext;
  if ( fine && t >= tBlock - 1e-6 ) fine = false;
}
// Nothing here: the gaps between the legs, or a ray that clips a corner.
if ( ! hit ) discard;

// Walls run along the bake's view direction, so it has no picture of them. Give
// them the material of the edge they start from, and a normal facing out.
highp float below = ( columnTop - ( entry.z + dir.z * t ) ) * boxSize.z;
bool isWall = below > 0.01;
if ( isWall ) { gradX = vec2( 0.0 ); gradY = vec2( 0.0 ); }
highp vec2 hitPx = isWall ? column + 0.5 : clamp( entry.xy + dir.xy * t, vec2( 0.5 ), rect.zw - 0.5 );
highp vec2 hitUv = ( rect.xy + hitPx ) * atlasTexel;
// Dividing by coverage undoes the blend with empty texels at the outline.
vec4 bakedAlbedo = textureGrad( impostorAlbedo, hitUv, gradX, gradY );
float coverage = max( bakedAlbedo.a, 0.01 );
vec4 bakedSurface = textureGrad( impostorSurface, hitUv, gradX, gradY ) / coverage;
diffuseColor.rgb = bakedAlbedo.rgb / coverage;
totalEmissiveRadiance = vec3( isWall ? 0.0 : textureGrad( impostorRelief, hitUv, gradX, gradY ).g );

vec2 lateral = bakedSurface.xy * 2.0 - 1.0;
vec3 faceNormal = vec3( lateral, sqrt( max( 0.0, 1.0 - dot( lateral, lateral ) ) ) );
if ( isWall ) faceNormal = acrossU ? vec3( - sign( dir.x ), 0.0, 0.0 ) : vec3( 0.0, - sign( dir.y ), 0.0 );

// The hit is on the same view ray, so its clip w is the surface's, scaled by how
// much further along it is.
highp float hitW = ( 1.0 + t ) / gl_FragCoord.w;
gl_FragDepth = max( gl_FragCoord.z, 0.5 * ( vDepthTerms.y / hitW - vDepthTerms.x ) + 0.5 );
`

const FRAGMENT_NORMAL = /* glsl */ `
float faceDirection = 1.0;
vec3 normal = normalize( mat3( viewMatrix ) *
  ( faceU * faceNormal.x + faceV * faceNormal.y + faceN * faceNormal.z ) );
// Only used to roughen curved geometry, which the flat box doesn't have.
vec3 nonPerturbedNormal = normalize( mat3( viewMatrix ) * faceN );
`

/** Writing depth normally stops the GPU rejecting hidden fragments before they're
 *  shaded. EXT_conservative_depth restores that, given the promise (kept above)
 *  that the relief is never in front of the box. The directive has to come before
 *  any code, and three's shader prefix leaves no place for it, so it's added to
 *  the next impostor fragment shader on its way to the driver. */
function enableConservativeDepth(ctx: WebGL2RenderingContext) {
  if (!ctx.getExtension('EXT_conservative_depth')) return
  const version = '#version 300 es\n'
  ctx.shaderSource = (shader, source) => {
    const isImpostor = source.includes('depth_greater')
    // Back to the prototype's own method once it's done.
    if (isImpostor) delete (ctx as Partial<WebGL2RenderingContext>).shaderSource
    WebGL2RenderingContext.prototype.shaderSource.call(
      ctx,
      shader,
      isImpostor
        ? source.replace(
            version,
            `${version}#extension GL_EXT_conservative_depth : enable\n`,
          )
        : source,
    )
  }
}

/** The box material. Standard, or Lambert to match the modelled rack on the
 *  low-quality setting. */
export function createImpostorMaterial(impostor: RackImpostor, lowQuality: boolean) {
  const material = lowQuality
    ? new THREE.MeshLambertMaterial()
    : new THREE.MeshStandardMaterial({ roughness: 1, metalness: 1 })
  const axes = (key: 'u' | 'v' | 'n') => FACES.map((f) => new THREE.Vector3(...f[key]))
  material.defines = { ...material.defines, IMPOSTOR_STEPS: lowQuality ? 96 : 192 }
  material.onBeforeCompile = (shader, gl) => {
    enableConservativeDepth(gl.getContext() as WebGL2RenderingContext)
    Object.assign(shader.uniforms, {
      impostorAlbedo: { value: impostor.albedo },
      impostorSurface: { value: impostor.surface },
      impostorRelief: { value: impostor.relief },
      impostorPeaks: { value: impostor.peaks },
      impostorRects: { value: impostor.rects },
      impostorU: { value: axes('u') },
      impostorV: { value: axes('v') },
      impostorN: { value: axes('n') },
      impostorSize: { value: impostor.size },
      impostorCenter: { value: impostor.center },
    })
    shader.vertexShader = shader.vertexShader
      .replace('void main() {', VERTEX_PARS)
      .replace('#include <project_vertex>', VERTEX_MAIN)
    shader.fragmentShader = shader.fragmentShader
      .replace('void main() {', FRAGMENT_PARS)
      .replace('#include <map_fragment>', FRAGMENT_HIT)
      .replace(
        '#include <roughnessmap_fragment>',
        'float roughnessFactor = roughness * bakedSurface.b;',
      )
      .replace(
        '#include <metalnessmap_fragment>',
        'float metalnessFactor = metalness * bakedSurface.a;',
      )
      .replace('#include <normal_fragment_begin>', FRAGMENT_NORMAL)
  }
  material.customProgramCacheKey = () => 'rack-impostor'
  return material
}
