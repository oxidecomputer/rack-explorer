/*
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, you can obtain one at https://mozilla.org/MPL/2.0/.
 *
 * Copyright Oxide Computer Company
 */

import type * as THREE from 'three'

/** `raycast` for a group that can be hidden. three raycasts hidden objects too;
 *  returning false stops it from descending into this group's children. Ancestors
 *  count, since R3F starts from every group with event handlers. */
export function skipWhenHidden(this: THREE.Object3D): void {
  // three's types leave out the boolean result.
  if (!isShown(this)) return false as unknown as void
}

const isShown = (object: THREE.Object3D): boolean =>
  object.visible && (!object.parent || isShown(object.parent))
