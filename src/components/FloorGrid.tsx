/*
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, you can obtain one at https://mozilla.org/MPL/2.0/.
 *
 * Copyright Oxide Computer Company
 */
import { useEffect, useMemo } from 'react'
import {
  cameraPosition,
  distance,
  float,
  Fn,
  fract,
  fwidth,
  min,
  mix,
  positionWorld,
  vec4,
} from 'three/tsl'
import * as THREE from 'three/webgpu'

const CELL = 0.025
const SCALE = 15
const FADE_DISTANCE = 25

/** Fading floor grid, after drei's <Grid> (a WebGL-only shader). Lines are laid out
 *  in the plane's own units, so a cell is CELL × SCALE in the world. */
export function FloorGrid() {
  const material = useMemo(() => {
    const m = new THREE.MeshBasicNodeMaterial({ transparent: true, side: THREE.DoubleSide })
    m.fragmentNode = Fn(() => {
      const r = positionWorld.xz.div(SCALE * CELL).toVar()
      const width = fwidth(r).toVar()
      const g = fract(r.sub(0.5)).sub(0.5).abs().div(width).toVar()
      const nearest = min(g.x, g.y).toVar()
      const line = (thickness: number) => float(1).sub(min(nearest.add(1 - thickness), 1))
      const g2 = line(1).toVar()
      const fade = float(1).sub(
        min(distance(cameraPosition.xz, positionWorld.xz).div(FADE_DISTANCE), 1),
      )
      const a = line(0.5).add(g2).mul(fade.sqrt()).toVar()
      const alpha = mix(a.mul(0.75), a, g2).toVar()
      alpha.lessThanEqual(0).discard()
      // #373F41, linear
      return vec4(0.038204, 0.049707, 0.052861, alpha)
    })()
    return m
  }, [])
  useEffect(() => () => material.dispose(), [material])
  return (
    <mesh rotation-x={-Math.PI / 2} scale={SCALE} material={material} raycast={() => null}>
      <planeGeometry args={[2, 2]} />
    </mesh>
  )
}
