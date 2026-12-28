/*
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, you can obtain one at https://mozilla.org/MPL/2.0/.
 *
 * Copyright Oxide Computer Company
 */
import { useFrame, useThree } from '@react-three/fiber'
import { useContext, useEffect, useMemo } from 'react'
import type * as THREE from 'three/webgpu'

import { panelBlurActive } from '../atoms'
import { FramePipeline, pipelineReady, type AOQuality } from '../render/pipeline'
import { useRenderer } from '../render/renderer'
import { onBlurRegionsChange, setBlurCanvas } from './canvasBlur'
import { SelectedObjectsContext } from './selectedObjects'

/** CSS px per texel of the frosted-panel blur; 0 turns it off. */
const BLUR_TEXEL = { high: 2, low: 4, off: 0 }

/** Draws every frame: the scene, ambient occlusion, selection outline and frosted
 *  panels. Its useFrame priority turns off R3F's own rendering. */
export function PostProcessing({
  aoQuality,
  enableOutline = true,
  panelBlurQuality = 'high',
  multisampling = 0,
  pipelineRef,
}: {
  aoQuality: AOQuality
  enableOutline?: boolean
  /** Resolution of the frosted-panel blur (see canvasBlur.ts). */
  panelBlurQuality?: 'high' | 'low' | 'off'
  multisampling?: number
  pipelineRef?: React.RefObject<FramePipeline | null>
}) {
  const renderer = useRenderer()
  const invalidate = useThree((s) => s.invalidate)
  const selected = useContext(SelectedObjectsContext)

  const pipeline = useMemo(
    () =>
      new FramePipeline(renderer, {
        ao: aoQuality,
        outline: enableOutline,
        samples: multisampling,
        blurTexel: BLUR_TEXEL[panelBlurQuality],
      }),
    [renderer, aoQuality, enableOutline, multisampling, panelBlurQuality],
  )

  useEffect(() => {
    if (pipelineRef) pipelineRef.current = pipeline
    setBlurCanvas(renderer.domElement)
    pipeline.setBackground(getComputedStyle(document.body).backgroundColor)
    panelBlurActive.set(panelBlurQuality !== 'off')
    const unsubscribe = onBlurRegionsChange(invalidate)
    invalidate()
    void pipelineReady.then(() => invalidate())
    return () => {
      unsubscribe()
      panelBlurActive.set(false)
      setBlurCanvas(null)
      if (pipelineRef) pipelineRef.current = null
      pipeline.dispose()
    }
  }, [pipeline, renderer, invalidate, panelBlurQuality, pipelineRef])

  useFrame(({ scene, camera, size }) => {
    pipeline.render(
      scene as THREE.Scene,
      camera as THREE.PerspectiveCamera,
      selected,
      size.width,
      size.height,
    )
  }, 1)

  return null
}
