/*
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, you can obtain one at https://mozilla.org/MPL/2.0/.
 *
 * Copyright Oxide Computer Company
 */

import * as THREE from 'three'
import { acceleratedRaycast, computeBoundsTree, disposeBoundsTree } from 'three-mesh-bvh'

import { onIdle } from '../onIdle'

// Patch Three.js prototypes once at module load. Geometries with a `boundsTree`
// will use BVH-accelerated raycasting (O(log N) vs O(N)). Meshes whose
// geometries have no `boundsTree` fall back to default behavior — so this is
// safe to apply globally.
;(
  THREE.BufferGeometry.prototype as unknown as {
    computeBoundsTree: typeof computeBoundsTree
  }
).computeBoundsTree = computeBoundsTree
;(
  THREE.BufferGeometry.prototype as unknown as {
    disposeBoundsTree: typeof disposeBoundsTree
  }
).disposeBoundsTree = disposeBoundsTree
;(THREE.Mesh.prototype as unknown as { raycast: typeof acceleratedRaycast }).raycast =
  acceleratedRaycast

const BUILT_KEY = '__rackExplorerBvhBuilt'

const scheduled = new WeakSet<THREE.Object3D>()

const queue: THREE.BufferGeometry[] = []
let running = false

/** Schedule a BVH build for every Mesh geometry under `root`, in idle time.
 *  Idempotent — safe to call during render from every component that shares
 *  the same cached GLTF scene. Raycasts only happen on click, and
 *  acceleratedRaycast falls back to the standard per-triangle path for any
 *  geometry without a BVH yet, so deferring is safe. Built one geometry at a
 *  time, because a whole interior takes tens of ms. */
export function ensureBoundsTree(root: THREE.Object3D): void {
  if (scheduled.has(root)) return
  scheduled.add(root)
  root.traverse((child) => {
    if (child instanceof THREE.Mesh) queue.push(child.geometry)
  })
  if (!running && queue.length > 0) {
    running = true
    onIdle(buildNext)
  }
}

function buildNext(): void {
  const start = performance.now()
  while (queue.length > 0 && performance.now() - start < 2) {
    const geom = queue.shift() as THREE.BufferGeometry & {
      [BUILT_KEY]?: true
      computeBoundsTree?: typeof computeBoundsTree
    }
    if (geom[BUILT_KEY] || !geom.computeBoundsTree) continue
    geom.computeBoundsTree()
    geom[BUILT_KEY] = true
  }
  running = queue.length > 0
  if (running) onIdle(buildNext)
}
