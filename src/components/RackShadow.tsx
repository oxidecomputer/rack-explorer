/*
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, you can obtain one at https://mozilla.org/MPL/2.0/.
 *
 * Copyright Oxide Computer Company
 */

import { useEffect, useMemo } from 'react'
import * as THREE from 'three'

import { getRackPosition } from '../data/configurator'

/** Soft contact shadow under each of the first `racks` racks. */
export function RackShadow({ racks = 1 }: { racks?: number }) {
  const { geometry, material } = useMemo(() => {
    const canvas = document.createElement('canvas')
    canvas.width = 256
    canvas.height = 256
    const ctx = canvas.getContext('2d')!
    const gradient = ctx.createRadialGradient(128, 128, 0, 128, 128, 128)
    gradient.addColorStop(0, 'rgba(0, 0, 0, 1)')
    gradient.addColorStop(0.5, 'rgba(0, 0, 0, 0.5)')
    gradient.addColorStop(1, 'rgba(0, 0, 0, 0)')
    ctx.fillStyle = gradient
    ctx.fillRect(0, 0, 256, 256)
    return {
      geometry: new THREE.PlaneGeometry(1, 1.75).rotateX(-Math.PI / 2),
      material: new THREE.MeshBasicMaterial({
        map: new THREE.CanvasTexture(canvas),
        transparent: true,
        depthWrite: false,
      }),
    }
  }, [])

  useEffect(() => {
    return () => {
      geometry.dispose()
      material.map?.dispose()
      material.dispose()
    }
  }, [geometry, material])

  const mesh = useMemo(() => {
    const m = new THREE.InstancedMesh(geometry, material, racks)
    const matrix = new THREE.Matrix4()
    for (let i = 0; i < racks; i++) {
      const [x, , z] = getRackPosition(i)
      m.setMatrixAt(i, matrix.makeTranslation(x, 0.001, z))
    }
    return m
  }, [geometry, material, racks])
  useEffect(() => () => void mesh.dispose(), [mesh])

  return <primitive object={mesh} />
}
