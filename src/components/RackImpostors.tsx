/*
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, you can obtain one at https://mozilla.org/MPL/2.0/.
 *
 * Copyright Oxide Computer Company
 */

import { useFrame, useLoader, useThree } from '@react-three/fiber'
import { useValue } from '@tldraw/state-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import * as THREE from 'three'
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js'

import { lowTierRendering, visibleSledSlots } from '../atoms'
import {
  componentTree,
  getNodeModels,
  type ComponentNode,
  type ModelConfig,
} from '../data/componentTree'
import { getRackPosition, MAX_RACKS, RACKS_PER_ROW } from '../data/configurator'
import { dracoLoader } from '../loaders'
import { onIdle } from '../preload'
import {
  createImpostorGeometry,
  createImpostorMaterial,
  createRackImpostor,
} from './rackImpostor'
import { rewritePerforations, SHARED_PERF_MATERIAL } from './textureApply'

/** Everything the rack overview draws, already loaded for the modelled rack. */
const RACK_MODELS: { node: ComponentNode; model: ModelConfig }[] = [
  componentTree,
  ...(componentTree.children ?? []),
].flatMap((node) => getNodeModels(node).map((model) => ({ node, model })))
const RACK_MODEL_PATHS = RACK_MODELS.map(({ model }) => model.path)

/** Racks 1…count-1, closest to `eye` first. */
function nearestFirst(count: number, eye: THREE.Vector3): number[] {
  const distance = (i: number) => {
    const [x, , z] = getRackPosition(i)
    return (x - eye.x) ** 2 + (z - eye.z) ** 2
  }
  return Array.from({ length: Math.max(0, count - 1) }, (_, i) => i + 1).sort(
    (a, b) => distance(a) - distance(b),
  )
}

const _matrix = new THREE.Matrix4()

/** Fill the instance buffers in draw order. */
function placeRacks(mesh: THREE.InstancedMesh, order: number[], count: number) {
  const hidden = mesh.geometry.getAttribute('hiddenSides')
  order.forEach((i, slot) => {
    mesh.setMatrixAt(slot, _matrix.makeTranslation(...getRackPosition(i)))
    // Rows run right to left, so a rack's right neighbour comes before it.
    const right = i % RACKS_PER_ROW > 0
    const left = (i + 1) % RACKS_PER_ROW > 0 && i + 1 < count
    hidden.setX(slot, (right ? 1 : 0) + (left ? 2 : 0))
  })
  hidden.needsUpdate = true
  mesh.instanceMatrix.needsUpdate = true
  mesh.count = order.length
}

/** Racks 1…count-1 as impostors baked from the current sled configuration. The
 *  buffers hold every possible rack, so stepping the count only moves a number. */
export function RackImpostors({ count }: { count: number }) {
  const gl = useThree((s) => s.gl)
  const get = useThree((s) => s.get)
  const invalidate = useThree((s) => s.invalidate)
  const lowTier = useValue(lowTierRendering)
  const slots = useValue(visibleSledSlots)
  const gltfs = useLoader(GLTFLoader, RACK_MODEL_PATHS, (loader) => {
    loader.setDRACOLoader(dracoLoader)
  })

  const { impostor, mesh } = useMemo(() => {
    const parts = RACK_MODELS.map(({ node, model }, i) => {
      rewritePerforations(gltfs[i].scene, model.textures, gl)
      return {
        scene: gltfs[i].scene,
        positions: node.instances ?? [model.position ?? [0, 0, 0]],
        isSled: node.id === 'compute-sled',
      }
    })
    const impostor = createRackImpostor(parts, lowTier)
    const anisotropy = Math.min(lowTier ? 2 : 8, gl.capabilities.getMaxAnisotropy())
    impostor.albedo.anisotropy = anisotropy
    impostor.surface.anisotropy = anisotropy

    const mesh = new THREE.InstancedMesh(
      createImpostorGeometry(impostor),
      createImpostorMaterial(impostor, lowTier),
      MAX_RACKS - 1,
    )
    mesh.geometry.setAttribute(
      'hiddenSides',
      new THREE.InstancedBufferAttribute(new Float32Array(MAX_RACKS - 1), 1),
    )
    // Rows span the view, so there's nothing to gain from culling the batch.
    mesh.frustumCulled = false
    mesh.raycast = () => {}
    return { impostor, mesh }
  }, [gltfs, gl, lowTier])

  useEffect(
    () => () => {
      impostor.dispose()
      mesh.geometry.dispose()
      ;(mesh.material as THREE.Material).dispose()
      mesh.dispose()
    },
    [impostor, mesh],
  )

  // Draw nearest first, so racks behind others are rejected before shading.
  const drawn = useRef<{ mesh?: THREE.InstancedMesh; order: number[] }>({ order: [] })
  useFrame(({ camera }) => {
    const order = nearestFirst(count, camera.position)
    const last = drawn.current
    if (
      last.mesh === mesh &&
      last.order.length === order.length &&
      order.every((rack, slot) => rack === last.order[slot])
    )
      return
    drawn.current = { mesh, order }
    placeRacks(mesh, order, count)
  })

  // Compile and bake while idle after the configurator opens, so adding the
  // second rack doesn't stall. If that comes first, the frame loop bakes.
  const [warm, setWarm] = useState(false)
  useEffect(() => {
    let cancelled = false
    const cancelIdle = onIdle(() => {
      void impostor.compile(gl, mesh, get().camera, get().scene).then(() => {
        if (!cancelled) setWarm(true)
      })
    })
    return () => {
      cancelled = true
      cancelIdle()
    }
  }, [impostor, mesh, gl, get])

  // Bake in the frame loop, ahead of the composer, and only when what's baked
  // has changed.
  const baked = useRef<unknown[]>([])
  useEffect(() => invalidate(), [impostor, slots, count, warm, invalidate])
  useFrame(() => {
    if (count <= 1 && !warm) return
    const key = [impostor, slots, SHARED_PERF_MATERIAL.alphaMap]
    if (key.every((k, i) => k === baked.current[i])) return
    baked.current = key
    impostor.bake(gl, slots)
  })

  if (count <= 1) return null
  return <primitive object={mesh} />
}
