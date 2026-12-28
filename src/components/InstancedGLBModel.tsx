/*
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, you can obtain one at https://mozilla.org/MPL/2.0/.
 *
 * Copyright Oxide Computer Company
 */

import { useFrame, useLoader, type Vector3 } from '@react-three/fiber'
import { computed } from '@tldraw/state'
import { useValue } from '@tldraw/state-react'
import { useReducedMotion } from 'motion/react'
import { memo, useEffect, useMemo, useRef } from 'react'
import * as THREE from 'three'
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js'

import {
  lowTierRendering,
  navigationMode,
  selectedId,
  selectionAnimGateOpen,
} from '../atoms'
import { getInstanceContext, isDescendantOf } from '../data/componentTree'
import { dracoLoader } from '../loaders'
import { downgradeMaterial, downgradeMaterials } from '../perf/materialDowngrade'
import { ensureBoundsTree } from '../perf/raycasting'
import { useRenderer } from '../render/renderer'
import { useSelectionOffset } from '../useSelectionOffset'
import { ModifiedSelect } from './Selection'
import { applyExternalTextures, rewritePerforations } from './textureApply'
import { skipWhenHidden } from './visibility'

export interface GLBInstance {
  id: string
  position: Vector3
}

interface InstancedGLBModelProps {
  path: string
  instances: GLBInstance[]
  selectionOffset?: [number, number, number]
  /** Map of material name → texture path to apply. */
  textures?: Record<string, string>
  /** Multiplier on the AnimationMixer's timeScale (default 1). */
  animationSpeed?: number
  /** Hidden models keep their GPU resources, so showing them again is cheap. */
  visible?: boolean
}

const DRAG_THRESHOLD = 5

// Pre-allocated objects to avoid GC pressure in the per-frame culling
const _translation = new THREE.Matrix4()
const _composed = new THREE.Matrix4()
const _viewProjection = new THREE.Matrix4()
const _frustum = new THREE.Frustum()
const _sphere = new THREE.Sphere()

/** One GLB mesh drawn once per instance (times its baked sub-instances). */
type Batch = {
  mesh: THREE.InstancedMesh
  matrices: THREE.Matrix4[]
  /** Bounds of one instance, all sub-instances included. */
  bounds: THREE.Sphere
  /** Which instance fills each slot of `mesh`: the visible ones, in order. */
  drawn: number[]
}

const positionOf = ({ position }: GLBInstance) =>
  (Array.isArray(position) ? position : [position, 0, 0]) as [number, number, number]

function createBatch(
  geometry: THREE.BufferGeometry,
  material: THREE.Material | THREE.Material[],
  matrices: THREE.Matrix4[],
  capacity: number,
): Batch {
  const mesh = new THREE.InstancedMesh(geometry, material, capacity * matrices.length)
  mesh.count = 0
  // Culled per instance below; three would only test the whole batch.
  mesh.frustumCulled = false
  geometry.computeBoundingBox()
  const box = new THREE.Box3()
  for (const m of matrices) {
    box.union(geometry.boundingBox!.clone().applyMatrix4(m))
  }
  return { mesh, matrices, bounds: box.getBoundingSphere(new THREE.Sphere()), drawn: [] }
}

/** Fills the batch with the instances inside the frustum, leaving out `hidden`.
 *  Touches the GPU buffer only when that set changes. */
function updateBatch(batch: Batch, instances: GLBInstance[], hidden: number) {
  const { mesh, matrices, bounds, drawn } = batch
  let count = 0
  let changed = false
  for (let i = 0; i < instances.length; i++) {
    if (i === hidden) continue
    const [x, y, z] = positionOf(instances[i])
    _sphere.copy(bounds)
    _sphere.center.x += x
    _sphere.center.y += y
    _sphere.center.z += z
    if (!_frustum.intersectsSphere(_sphere)) continue
    if (drawn[count] !== i) {
      drawn[count] = i
      changed = true
      _translation.makeTranslation(x, y, z)
      for (let s = 0; s < matrices.length; s++) {
        _composed.multiplyMatrices(_translation, matrices[s])
        mesh.setMatrixAt(count * matrices.length + s, _composed)
      }
    }
    count++
  }
  if (changed) mesh.instanceMatrix.needsUpdate = true
  if (changed || drawn.length !== count) {
    drawn.length = count
    mesh.count = count * matrices.length
    mesh.visible = count > 0
    // Raycasting recomputes this from the current instances.
    mesh.boundingSphere = null
  }
}

export const InstancedGLBModel = memo(function InstancedGLBModel({
  path,
  instances,
  selectionOffset,
  textures,
  animationSpeed = 1,
  visible = true,
}: InstancedGLBModelProps) {
  const pointerDownPos = useRef<{ x: number; y: number } | null>(null)
  const gl = useRenderer()
  const gltf = useLoader(GLTFLoader, path, (loader) => {
    loader.setDRACOLoader(dracoLoader)
  })
  ensureBoundsTree(gltf.scene)
  const lowTier = useValue(lowTierRendering)

  // Swap any perforation material on the loaded scene to the shared module-
  // level material before meshesInfo and the overlay clone capture it.
  // Idempotent per gltf.scene.
  useMemo(() => rewritePerforations(gltf.scene, textures, gl), [gltf.scene, textures, gl])

  // Extract all meshes from the GLB. For InstancedMesh (from EXT_mesh_gpu_instancing),
  // expand per-instance matrices so each sub-instance gets rendered at its baked transform.
  // When low tier, materials are swapped to Lambert; the new materials live in
  // `meshesInfo.created` and get disposed when this memo's value is replaced.
  const meshesInfo = useMemo(() => {
    const result: {
      geometry: THREE.BufferGeometry
      material: THREE.Material | THREE.Material[]
      matrices: THREE.Matrix4[]
    }[] = []
    const created: THREE.Material[] = []
    const swap = (mat: THREE.Material | THREE.Material[]) => {
      if (!lowTier) return mat
      const next = downgradeMaterial(mat)
      if (next === mat) return mat
      if (Array.isArray(next)) {
        for (let i = 0; i < next.length; i++) {
          if (Array.isArray(mat) ? next[i] !== mat[i] : true) created.push(next[i])
        }
      } else {
        created.push(next)
      }
      return next
    }
    gltf.scene.updateMatrixWorld(true)
    const local = new THREE.Matrix4()
    gltf.scene.traverse((child) => {
      if (child instanceof THREE.InstancedMesh) {
        const matrices: THREE.Matrix4[] = []
        for (let i = 0; i < child.count; i++) {
          child.getMatrixAt(i, local)
          matrices.push(child.matrixWorld.clone().multiply(local))
        }
        result.push({ geometry: child.geometry, material: swap(child.material), matrices })
      } else if (child instanceof THREE.Mesh) {
        result.push({
          geometry: child.geometry,
          material: swap(child.material),
          matrices: [child.matrixWorld.clone()],
        })
      }
    })
    return { meshes: result, created }
  }, [gltf.scene, lowTier])
  const meshes = meshesInfo.meshes

  useEffect(() => {
    return () => {
      for (const m of meshesInfo.created) m.dispose()
    }
  }, [meshesInfo])

  // Derived atom: only triggers re-render when the matched index actually changes
  const selectedIndexAtom = useMemo(
    () =>
      computed('instsel-' + path, () => {
        // Drilling into an instance keeps it selected here, so it's still pulled
        // out when the rack comes back.
        const context = getInstanceContext(selectedId.get())
        const base = instances[0]?.id.split(':')[0]
        return context && context.instanceAncestor.id === base ? context.instanceIndex : -1
      }),
    [instances, path],
  )
  const selectedIndex = useValue(selectedIndexAtom)
  const selectedInstance = selectedIndex >= 0 ? instances[selectedIndex] : undefined

  // Whether the current selection skips its slide-out: it was made while the rack
  // was hidden, or in the same step that showed it.
  const appearance = useRef<{ visible: boolean; index: number; snap: boolean }>(null)
  const last = appearance.current
  if (!last || last.visible !== visible || last.index !== selectedIndex) {
    appearance.current = {
      visible,
      index: selectedIndex,
      snap: !last || !visible || !last.visible,
    }
  }
  const snap = appearance.current!.snap

  // Outline overlay: clone (and optionally downgrade) the scene once per
  // gltf+lowTier combination. The clone is reused across selection changes —
  // we just toggle whether we render it. Created lambert materials are
  // disposed when this combo changes.
  const overlayInfo = useMemo(() => {
    const cloned = gltf.scene.clone(true)
    const created = lowTier ? downgradeMaterials(cloned) : []
    return { scene: cloned, created }
  }, [gltf.scene, lowTier])

  useEffect(() => {
    return () => {
      for (const m of overlayInfo.created) m.dispose()
    }
  }, [overlayInfo])

  // GLB animations replayed on the overlay clone when its sled is selected.
  // Lock-* clips are reserved for the (future) deselect sequence. The gate is
  // a shared atom so siblings (perforations) wait for the clip-bearing mesh
  // (exterior) before sliding out together.
  const selectionClips = useMemo(
    () => gltf.animations.filter((c) => !c.name.startsWith('Lock-')),
    [gltf.animations],
  )
  const gateOpen = useValue(selectionAnimGateOpen)
  const reducedMotion = useReducedMotion()

  const playingRef = useRef(false)
  // The first time we see a *given* mixer, treat any active selection as a
  // post-anim state and snap bones to the clamped end pose. Tracking per
  // mixer (rather than once per component lifetime) is what makes this work
  // across strict-mode synthetic remounts: the mixer cleanup runs
  // `stopAllAction` which restores bones to rest pose via three.js's
  // `binding.restoreOriginalState`, so the second mount needs to re-establish
  // the end pose on the new mixer instance.
  const lastConfiguredMixerRef = useRef<THREE.AnimationMixer | null>(null)
  // Actions currently in flight for the active selection. The 'finished'
  // listener (registered once per mixer instance, not per selection) consults
  // this so that switching sleds mid-animation doesn't lose track of the
  // pending completion.
  const pendingActionsRef = useRef<Set<THREE.AnimationAction>>(new Set())

  // Latest animationSpeed, kept in a ref so the mixer-creation effect can seed
  // a freshly recreated mixer (e.g. after a lowTier toggle rebuilds
  // overlayInfo.scene) without listing animationSpeed as a dep — which would
  // tear down and recreate the mixer every time the speed knob moves.
  const animationSpeedRef = useRef(animationSpeed)
  animationSpeedRef.current = animationSpeed

  const mixerRef = useRef<THREE.AnimationMixer | null>(null)
  useEffect(() => {
    if (selectionClips.length === 0) return
    const mixer = new THREE.AnimationMixer(overlayInfo.scene)
    mixer.timeScale = animationSpeedRef.current
    mixerRef.current = mixer
    const onFinished = (e: { action: THREE.AnimationAction }) => {
      const pending = pendingActionsRef.current
      if (!pending.delete(e.action)) return
      if (pending.size === 0) {
        playingRef.current = false
        selectionAnimGateOpen.set(true)
      }
    }
    mixer.addEventListener('finished', onFinished as never)
    return () => {
      mixer.removeEventListener('finished', onFinished as never)
      mixer.stopAllAction()
      mixerRef.current = null
    }
  }, [overlayInfo.scene, selectionClips])

  useEffect(() => {
    if (mixerRef.current) mixerRef.current.timeScale = animationSpeed
  }, [animationSpeed])

  useEffect(() => {
    if (selectionClips.length === 0) return
    const mixer = mixerRef.current
    if (!mixer) return

    const isNewMixer = lastConfiguredMixerRef.current !== mixer
    lastConfiguredMixerRef.current = mixer

    if (!selectedInstance) {
      mixer.stopAllAction()
      pendingActionsRef.current.clear()
      playingRef.current = false
      selectionAnimGateOpen.set(true)
      return
    }

    if (isNewMixer || snap || reducedMotion) {
      // Fresh mixer with an active selection (initial mount, drilldown
      // return, or strict-mode synthetic remount), or user has reduced
      // motion enabled. Snap bones to the end pose so the handle reads
      // as unlocked, leave the gate open so the offset stays at its
      // extended target.
      const maxDuration = Math.max(...selectionClips.map((c) => c.duration))
      for (const clip of selectionClips) {
        const action = mixer.clipAction(clip)
        action.reset()
        action.setLoop(THREE.LoopOnce, 1)
        action.clampWhenFinished = true
        action.play()
      }
      mixer.setTime(maxDuration)
      playingRef.current = false
      pendingActionsRef.current.clear()
      selectionAnimGateOpen.set(true)
      return
    }

    selectionAnimGateOpen.set(false)
    playingRef.current = true
    mixer.stopAllAction()
    const pending = pendingActionsRef.current
    pending.clear()
    for (const clip of selectionClips) {
      const action = mixer.clipAction(clip)
      action.reset()
      action.setLoop(THREE.LoopOnce, 1)
      action.clampWhenFinished = true
      action.play()
      pending.add(action)
    }
    // Snap bones to time=0 synchronously. Without this, the previous run's
    // clamped end pose (handle = unlocked) would render for one frame before
    // the next useFrame's mixer.update advances from rest.
    mixer.update(0)
  }, [selectedInstance, selectionClips, snap, reducedMotion])

  useFrame((state, delta) => {
    if (!mixerRef.current || !playingRef.current) return
    mixerRef.current.update(delta)
    state.invalidate()
  })

  // Apply external textures to materials on both the instanced render path
  // (`meshes[].material`) and the selection-outline overlay scene. After a
  // lowTier toggle these are separate material refs, so both need the texture.
  useEffect(() => {
    if (!textures) return
    applyExternalTextures(textures, () => {
      const mats: THREE.Material[] = []
      for (const m of meshes) {
        const ms = Array.isArray(m.material) ? m.material : [m.material]
        mats.push(...ms)
      }
      overlayInfo.scene.traverse((child) => {
        if (child instanceof THREE.Mesh) {
          const ms = Array.isArray(child.material) ? child.material : [child.material]
          mats.push(...ms)
        }
      })
      return mats
    })
  }, [meshes, overlayInfo, textures])

  const selectedScene = overlayInfo.scene

  const batches = useMemo(
    () =>
      meshes.map((mesh) =>
        createBatch(mesh.geometry, mesh.material, mesh.matrices, instances.length),
      ),
    [meshes, instances],
  )

  // The selected instance is drawn by the overlay clone when it slides out.
  const hidden = selectionOffset ? selectedIndex : -1

  // After the camera has moved for this frame, before PostProcessing renders it.
  useFrame(({ camera }) => {
    if (!visible) return
    camera.updateMatrixWorld()
    _viewProjection.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse)
    _frustum.setFromProjectionMatrix(_viewProjection, camera.coordinateSystem)
    for (const batch of batches) updateBatch(batch, instances, hidden)
  }, 0.5)

  // Dispose the instanced meshes; their geometry belongs to the cached GLTF. We can't
  // dispose synchronously in the cleanup because React StrictMode's synthetic
  // effect cycle (cleanup → setup) would dispose meshes that are still mounted
  // in the scene for the upcoming setup, causing GL "deleted buffer" errors.
  // Defer dispose via microtask; the next setup cancels it if it's reusing
  // the same batches (StrictMode case). Different ones (real prop change) → dispose.
  const pendingDisposeRef = useRef<{
    batches: Batch[]
    cancelled: boolean
  } | null>(null)

  useEffect(() => {
    if (pendingDisposeRef.current && pendingDisposeRef.current.batches === batches) {
      pendingDisposeRef.current.cancelled = true
      pendingDisposeRef.current = null
    }
    return () => {
      const handle = { batches, cancelled: false }
      pendingDisposeRef.current = handle
      queueMicrotask(() => {
        if (handle.cancelled) return
        pendingDisposeRef.current = null
        for (const { mesh } of handle.batches) {
          mesh.dispose()
        }
      })
    }
  }, [batches])

  const selectedGroupRef = useSelectionOffset(
    selectedIndex >= 0 && gateOpen,
    selectionOffset,
    snap,
    selectedIndex,
  )

  useEffect(() => {
    if (!selectedInstance) return
    selectedScene.traverse((child) => {
      child.userData = { id: selectedInstance.id }
    })
  }, [selectedScene, selectedInstance])

  return (
    <group
      visible={visible}
      raycast={skipWhenHidden}
      onPointerDown={(e) => {
        pointerDownPos.current = { x: e.clientX, y: e.clientY }
      }}
      onClick={(e) => {
        e.stopPropagation()
        if (navigationMode.get() === 'guided') return
        if (pointerDownPos.current) {
          const dx = e.clientX - pointerDownPos.current.x
          const dy = e.clientY - pointerDownPos.current.y
          if (dx * dx + dy * dy > DRAG_THRESHOLD * DRAG_THRESHOLD) return
        }
        const intersection = e.intersections[0]
        if (intersection?.instanceId != null && intersection.object) {
          const batch = batches.find((b) => b.mesh === intersection.object)
          if (!batch) return
          const slot = Math.floor(intersection.instanceId / batch.matrices.length)
          const sledIdx = batch.drawn[slot]
          const targetId = instances[sledIdx].id
          // Don't re-select the parent sled if we're already viewing one of its children
          const currentBase = selectedId.get().split(':')[0]
          const targetBase = targetId.split(':')[0]
          if (isDescendantOf(currentBase, targetBase)) return
          selectedId.set(targetId)
        }
      }}
    >
      {batches.map(({ mesh }, i) => (
        <primitive key={i} object={mesh} />
      ))}

      {/* Render a single clone at the selected position for the outline effect */}
      <ModifiedSelect
        enabled={visible && !!selectedInstance}
        visible={!!selectedInstance}
        raycast={skipWhenHidden}
      >
        <group position={selectedInstance?.position}>
          <group ref={selectedGroupRef}>
            <primitive object={selectedScene} />
          </group>
        </group>
      </ModifiedSelect>
    </group>
  )
})
