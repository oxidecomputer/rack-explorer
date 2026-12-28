/*
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, you can obtain one at https://mozilla.org/MPL/2.0/.
 *
 * Copyright Oxide Computer Company
 */

import { Suspense, useEffect, useMemo, useState } from 'react'

import {
  getDescendantHitboxes,
  getDescendantModels,
  getInstanceContext,
  getNodeModels,
  type ComponentNode,
  type ModelConfig,
} from '../data/componentTree'
import { Hitbox } from './Hitbox'
import { SelectableGLBModel } from './SelectableGLBModel'
import { skipWhenHidden } from './visibility'

/** The inside of a top-level component (sled, switch). Mounted hidden by the idle
 *  warm-up, or on the first visit if that comes sooner, and kept from then on. */
export function DrillInView({
  node,
  selection,
  visible,
  warm,
  include,
  onMount,
}: {
  node: ComponentNode
  selection: string
  visible: boolean
  /** Mount even though it isn't showing yet. */
  warm: boolean
  include: (model: ModelConfig) => boolean
  /** Called once its models have loaded and mounted. */
  onMount: () => void
}) {
  const [visited, setVisited] = useState(visible)
  if (visible && !visited) setVisited(true)

  const models = useMemo(() => {
    const shell = getNodeModels(node).filter((m) => m.showModelInChildView && include(m))
    const inner = getDescendantModels(node.id).filter(({ model }) => include(model))
    return { shell, inner, hitboxes: getDescendantHitboxes(node.id) }
  }, [node, include])

  if (!visible && !visited && !warm) return null

  const context = getInstanceContext(selection)
  const position =
    context?.instanceAncestor.id === node.id
      ? context.instancePosition
      : node.instances?.[0]
  const baseId = selection.split(':')[0]

  return (
    <group position={position} visible={visible} raycast={skipWhenHidden}>
      <Suspense fallback={null}>
        {models.shell.map((model, i) => (
          <SelectableGLBModel
            key={`${node.id}-parent-${i}`}
            id={node.id}
            path={model.path}
            clickable={false}
            textures={model.textures}
            visible={visible}
          />
        ))}
        {models.inner.map(({ node: d, model }, i) => (
          <SelectableGLBModel
            key={`${d.id}-${i}`}
            id={d.id}
            path={model.path}
            clickable={model.clickable ?? true}
            textures={model.textures}
            visible={visible && !d.hiddenWhenSelected?.includes(baseId)}
            selectionOffset={d.selectionOffset}
          />
        ))}
        <Mounted onMount={onMount} />
      </Suspense>
      {models.hitboxes.map((d) => (
        <Hitbox
          key={`${d.id}-hitbox`}
          id={d.id}
          target={d.waypoint!.target}
          scale={d.waypoint!.scale!}
        />
      ))}
    </group>
  )
}

/** Its effect runs when the surrounding Suspense boundary has resolved. */
function Mounted({ onMount }: { onMount: () => void }) {
  useEffect(() => {
    onMount()
  }, [onMount])
  return null
}
