# Perf Harness

URL-flag-driven performance harness that runs scripted scenarios inside the R3F canvas and
emits a JSON report. Inert unless `?perf=` is set — no runtime cost in production.

The app renders with three's `WebGPURenderer`; most results below were measured on the
earlier WebGL renderer. See _WebGPU port_ for current numbers.

## Running

Append flags to any URL:

```
?perf=idle-rack             single scenario
?perf=all                   all five scenarios
?perf=all&download=1        auto-download JSON when finished
```

Results are logged via `console.table(...)` and stashed on `window.__perfReport` for
DevTools poking. `download=1` also saves `perf-<timestamp>.json`.

### Scenarios

| Name              | What it stresses                                                                       |
| ----------------- | -------------------------------------------------------------------------------------- |
| `idle-rack`       | Full rack, no interaction. Baseline.                                                   |
| `showcase-rack`   | Full rack + continuous rotation. Hits `CameraControls.rotate`.                         |
| `drilled-sled`    | Camera inside a compute sled. Many small meshes, close camera.                         |
| `rapid-selection` | Toggles selection between two sleds every 6 frames. Exercises the outline render path. |
| `orbit-stress`    | Full rack, camera rotating 0.02 rad/frame. CPU-light orbit baseline.                   |

### Ablation flags

| Flag                  | Purpose                                                                                                                      |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `frames=<n>`          | Measurement frames per scenario (default 300).                                                                               |
| `warmup=<n>`          | Discarded warmup frames (default 60).                                                                                        |
| `dpr=<n>`             | Override devicePixelRatio (e.g. `1`, `2`, `4`). Bypasses GPU-tier config.                                                    |
| `canvas=<px>`         | Pin canvas to a fixed square size.                                                                                           |
| `post=<mode>`         | `none`, `outline`, `ao`, `outline+ao`. Isolates post-processing passes.                                                      |
| `msaa=<n>`            | Force MSAA samples (`0` or `4`; WebGL2 also `2`, `8`), bypassing the probe. For sample-count ablation.                       |
| `instancing=<mode>`   | `instanced` (default) or `cloned` — unrolls instances into individual meshes.                                                |
| `perforations=<mode>` | `on` (default) or `off` — strips alpha-tested perforation GLBs (sled / switch / power-shelf) to isolate their fillrate cost. |
| `backend=webgl`       | Draw with the WebGL2 fallback even where WebGPU is available.                                                                |

## How it measures

- **GPU time:** three's `GPUTimer`: timestamp queries on WebGPU,
  `EXT_disjoint_timer_query_webgl2` on WebGL2. `gpuMs: null` where the browser has neither.
  The report's `backend` field says which one ran; don't compare GPU times across the two
  without a second method.
- **CPU time:** `performance.now()` delta between a `useFrame(-Infinity)` and a
  `useFrame(+Infinity)` (after `PostProcessing` at priority 1). Covers the whole frame.
- **Frame time:** Wall-clock delta between successive priority-`+Infinity` callbacks.
  V-syncs to 60Hz in most browsers — use `gpuMs`/`cpuMs` for real signal.
- **Memory:** `gl.info.memory` for geometry/texture/shader counts;
  `performance.memory.usedJSHeapSize` for JS heap (Chrome-only). Snapshots taken at start,
  end, and every 60 frames — flat lines mean no leak.
- **Draw calls / triangles:** `gl.info.render.{drawCalls,triangles}` with
  `gl.info.autoReset = false`.

### R3F gotchas baked into the harness

Any non-zero-priority frame subscriber disables R3F's auto-render. `PostProcessing` runs at
priority 1 and always draws the frame; `post=none` turns its effects off rather than
unmounting it.

The `FirstRenderMarker` is gated behind `perfFlags.enabled` — without it, the production
build pays zero per-frame cost for the harness.

## Production cost when disabled

- `parsePerfFlags()` runs once at module load (reads `location.search`).
- `markInit(...)` fires three times at startup (gpuTier start/end, canvas created). Each
  writes a single field.
- `PerfHarness`, `FirstRenderMarker` — none mounted.
- `frameloop` stays `demand`; no forced continuous rendering.
- `PerfHarness.tsx` code-splits into its own small chunk that never loads without `?perf=`.

Bundle footprint when `?perf=` is absent: ~3kB for `harness.ts` (flag parser + types +
metric scaffolding). The `PerfHarness` chunk does not load.

---

# Findings (April 2026, M4 Max / Chrome 147)

GPU vendor: `Google Inc. (Apple)` / renderer: `ANGLE Metal Renderer: Apple M4 Max`.

## TL;DR

The app is **GPU-bound**, specifically **fragment/fillrate-bound at high DPR**. CPU is
comfortable (<3ms p99 everywhere). Post-processing is the dominant GPU cost and the most
actionable lever. Instancing is earning its keep.

## Cost breakdown

Baseline scenarios at the default config (tier-3 GPU, `dpr=[1,2]`, outline+AO):

| Scenario        | gpuMs p50 | cpuMs p50 | calls | tris  | programs |
| --------------- | --------- | --------- | ----- | ----- | -------- |
| idle-rack       | ~3–5      | 2.5       | 239   | 1.69M | 24       |
| drilled-sled    | ~3–5      | 2.7       | 225   | 355k  | 30       |
| rapid-selection | ~4–5      | 2.1       | 179   | 882k  | 24       |

## Ablations run (historical — before halfRes AO)

### Post-processing cost

`post=none` vs default, at `dpr=1`:

|                  | post=none | post=default                   |
| ---------------- | --------- | ------------------------------ |
| calls            | 93        | 239 (+146)                     |
| tris             | 717k      | 1.69M (+977k fullscreen quads) |
| programs         | 9         | 24 (+15)                       |
| gpuMs p50 (idle) | 1.66      | 4.54 (+2.9ms)                  |

Post-processing adds **~3ms GPU at dpr=1** and 15 extra shader programs.

### DPR / fillrate scaling

Going from `dpr=1` to `dpr=4` (16× pixels):

| Scenario        | gpuMs @ dpr=1 | gpuMs @ dpr=4 | ratio     |
| --------------- | ------------- | ------------- | --------- |
| idle-rack       | 4.54          | 42.76         | 9.4×      |
| drilled-sled    | 4.05          | 52.35         | **12.9×** |
| rapid-selection | 5.34          | 66.99         | **12.5×** |

Modeling: ~2ms fixed cost (vertex/program/draw-call) + fillrate. Most scenarios show ~10×
scaling for 16× pixels — sub-linear, fillrate dominates the delta. Drilled-sled and
rapid-selection scale _faster_ than linear on pixels, meaning they pick up per-pixel cost on
top of normal fillrate.

### rapid-selection @ dpr=4 is the danger zone

frameMs p95 = 83ms, p99 = 87ms — drops to ~12fps. Outline pass re-rendering the selected
object's silhouette + blur is the prime suspect.

### instancing=cloned

Unrolling 32 compute-sled instances into individual meshes costs **+868 draw calls**,
**+1.8ms CPU**, **+1.5ms GPU** on M4 Max. Invisible to a desktop user. On a low-tier GPU
where per-draw-call overhead is 10–50µs, those extra 868 calls would cost 9–43ms — so
`InstancedMesh2` is explicitly protecting the low-tier path. Don't remove it.

### No memory leak

Rapid-selection run over 1800 frames: geometries=120, textures=67, programs=24 completely
flat. JS heap sawtoothed 29–56MB with normal GC drops. The manual disposal logic in
`InstancedGLBModel.tsx` and `SelectableGLBModel.tsx` works.

## Open diagnostic

Drilled-sled at `dpr=4` with post costs **+10ms vs idle-rack** despite fewer triangles and
fewer draw calls. Root cause hypotheses:

1. **Outline blur:** silhouette of `compute-inner` covers a larger screen fraction than the
   full rack, so the Gaussian blur kernel hits more pixels.
2. **N8AO depth complexity:** stacked PCB + heatsink + shroud geometry means more occlusion
   samples hit real geometry per fragment.

The `post=ao` flag (added to isolate AO-only) lets us disambiguate: compare
`post=outline&dpr=4` vs `post=ao&dpr=4` for drilled-sled and read off each pass's fillrate.

---

# Interventions shipped

## `halfRes` on N8AO

`src/components/PostProcessing.tsx` — AO now samples at half resolution and upsamples.
Typical savings: 3–4× on the AO-specific GPU portion with slight edge softening. Safe
default because AO is already a blurred, low-frequency effect.

## Tier-2 DPR cap lowered 2.0 → 1.75

`src/Scene.tsx` `getGPUConfig`:

| Tier      | Old      | New                  |
| --------- | -------- | -------------------- |
| 3 (high)  | `[1, 2]` | `[1, 2]` (unchanged) |
| 2 (mid)   | `[1, 2]` | `[1, 1.75]`          |
| 0–1 (low) | `1`      | `1` (unchanged)      |

Tier-2 devices (mid-range integrated / older discrete) now render ~23% fewer fragments.
Visually nearly imperceptible, materially cheaper.

## `enableOutline` / `post=ao` for diagnostics

`PostProcessing` gained an `enableOutline` prop so we can mount AO without the outline pass.
The harness exposes it via `post=ao`, completing the 2×2 matrix of post-processing
ablations.

## Reverted: temporal AO amortization

A patch monkey-patched N8AO's `effectShaderQuad` / `poissonBlurQuad` / `accumulationQuad` to
noop on alternate frames, leaving the composite running every frame against the cached
accumulation target. Theory: halve the AO compute cost; only the AO mask is one frame stale.

Measured at dpr=4 on M4 Max (post=ao, 300 frames, mean gpuMs):

| Scenario        | temporal on | temporal off | Δ     |
| --------------- | ----------- | ------------ | ----- |
| idle-rack       | 17.94       | 17.62        | −0.32 |
| showcase-rack   | 16.25       | 17.10        | +0.85 |
| drilled-sled    | 16.17       | 16.99        | +0.81 |
| rapid-selection | 22.10       | 22.07        | −0.03 |
| orbit-stress    | 15.86       | 14.57        | −1.30 |

Deltas are within noise floor and split in sign — no real signal. The reason:
post-`halfRes`, the AO compute is small relative to the **normal pass** (full- res geometry
repass, owned by `EffectComposer` via `enableNormalPass`) and the **composite quad** —
neither of which the temporal patch touches. Halving an already-small slice yielded
~nothing. AO is also disabled on tier 0–1 (`enableAO: tierLevel >= 2`), so the only
candidate tiers are 2 and 3, both of which carry the same shape of cost breakdown.

Lesson: stack ablations carefully. `halfRes` collapsed the budget that temporal was sized to
amortize. Once `halfRes` shipped, temporal's premise no longer held, but we hadn't
re-measured.

**Correction (Nov 2026):** the normal pass named above as the dominant AO cost was never
used by N8AO at all — it has been removed. See _Unused normal pass and N8AO transparency
mode_ below.

## Perforation ablation (May 2026)

Question: do the alpha-tested perforation GLBs (sled / switch / power-shelf, `Perforations`
material with `alphaMap` + `alphaTest=0.5` + `DoubleSide`) cost meaningful GPU time, given
they're essentially everywhere in the rack views?

Added `?perforations=off` to strip them at render time, ran `?perf=all` and
`?perf=drilled-sled&dpr=4` both ways on M4 Max / Chrome 147.

### Median: free.

Default tier-3 config (DPR `[1,2]`, post=`outline+ao`):

| Scenario        | gpu p50 on | gpu p50 off | Δ     |
| --------------- | ---------- | ----------- | ----- |
| idle-rack       | 9.19       | 9.11        | -0.08 |
| showcase-rack   | 9.18       | 9.13        | -0.05 |
| drilled-sled    | 8.91       | 8.88        | -0.03 |
| rapid-selection | 10.07      | 9.66        | -0.41 |
| orbit-stress    | 9.10       | 9.11        | +0.01 |

Confirmed at `dpr=4` for drilled-sled across two independent runs: medians clustered 41–42ms
regardless of perforations. The perforation pass adds no measurable median GPU cost on this
GPU.

### Tail: ~40ms p99 spikes, reproducible.

| Scenario                      | gpu p99 on | gpu p99 off | Δ      |
| ----------------------------- | ---------- | ----------- | ------ |
| idle-rack (dpr default)       | 17.60      | 10.85       | -6.75  |
| drilled-sled (dpr default)    | 17.51      | 10.36       | -7.15  |
| rapid-selection (dpr default) | 21.33      | 18.49       | -2.84  |
| drilled-sled (dpr=4, run 1)   | 90.20      | 49.96       | -40.24 |
| drilled-sled (dpr=4, run 2)   | 90.28      | 49.81       | -40.47 |

The two `dpr=4` p99 measurements landing at `90.20` / `90.28` confirm this is a
deterministic stall, not measurement noise. Likely cause: Metal pipeline state change for
the alpha-test pass, or a composite swap that re-touches alpha-test fragments. Manifests as
occasional dropped frames during interaction — invisible at p50 dashboards, visible to a
user.

### Resource diff (rack-level scenarios, perforations on → off)

- draw calls: 257 → 217 (**-40, -16%**)
- programs: 27 → 23 (-4)
- geometries: 107 → 99 (-8)
- textures: 76 → 67 (-9; ~3 baked PBR maps per perforation GLB plus the shared
  `perforations.jpg` from the texture cache)
- triangles: 1.32M → 1.29M (-25k, -1.9%)

The 40-draw-call delta is invisible on M4 Max but would matter on a tier-1 mobile/integrated
GPU at 10–50µs per call (0.4–2ms total).

### Verdict: keep them on by default, watch the tail.

Perforations are visually load-bearing for hardware fidelity and cost nothing at the median.
The p99 spike is the only real cost, and it's worth attention only if low-tier hardware
reports stutter. Mitigations in priority order if it ever bites:

1. Bake the perforation pattern into the cosmo-ext shell as a single alphaMap'd material —
   eliminates the separate mesh + draw call + pipeline state change without changing the
   visual.
2. On detected tier 0–1 GPUs, swap the perforation mesh for a darker non-perforated panel
   (visual fidelity loss, eliminates the alpha-test path entirely).
3. Move perforations to a dedicated render pass with explicit depth pre-pass to stabilize
   alpha-test fragment cost. Most invasive; only warranted if 1–2 don't suffice.

**Update (May 2026):** the p99 stall was closed by a much simpler fix — switching
`SHARED_PERF_MATERIAL` to Lambert. See _Perforation material → Lambert_ below. None of the
three mitigations above were needed.

## Perforation material → Lambert (May 2026)

`SHARED_PERF_MATERIAL` switched from `MeshStandardMaterial` to `MeshLambertMaterial`. The
surface is fully diffuse black (`color=0x000000, metalness=0, roughness=1`), so PBR's
IBL/specular contribution to it is negligible — Lambert just skips the GGX path on every
alpha-test fragment and renders identically.

Re-ran `?perf=drilled-sled&dpr=4` on M4 Max, perforations on:

|             | Standard  | Lambert   | Δ                 |
| ----------- | --------- | --------- | ----------------- |
| gpuMs p50   | 42.12     | 35.77     | **-6.35 (-15%)**  |
| gpuMs p95   | 48.60     | 37.76     | -10.83 (-22%)     |
| gpuMs p99   | **90.28** | **38.08** | **-52.20 (-58%)** |
| frameMs p99 | 55.90     | 24.40     | -31.50 (-56%)     |
| draw calls  | 234       | 222       | -12               |
| programs    | 28        | 26        | -2                |

The 90ms p99 spike documented in the perforation ablation section is gone — p99 now sits
~0.3ms above p95, indistinguishable from frame noise. The original hypothesis was a Metal
pipeline state change for the alpha-test pass; removing PBR's uniform set, env-map binding,
and unused texture slots apparently collapsed enough of that state diff to eliminate the
stall. Median GPU also down ~15%, which suggests the StandardMaterial GGX evaluation was
non-trivial even on a tier-3 GPU once you multiply it by the alpha-test fragment count.

Net: closes the _watch the tail_ item from the perforation ablation.

## Per-instance frustum culling re-enabled (May 2026)

`InstancedMesh2.perObjectFrustumCulled` flipped from `false` to `true` in
`src/components/InstancedGLBModel.tsx`. The original `false` setting short-circuited
per-instance BVH culling entirely; the bet was that at rack-overview the whole batch is in
frustum so culling never engages and would only add traversal cost. Worth re-testing because
during close camera work (drilled-sled, rapid-selection) 31 of 32 sleds are outside the
frustum and could be skipped.

Re-ran `?perf=all` on M4 Max / Chrome 148, default tier-3 config (DPR `[1,2]`,
post=`outline+ao`):

| Scenario        | gpu p50 off→on | gpu p95           | gpu p99           | mean              |
| --------------- | -------------- | ----------------- | ----------------- | ----------------- |
| idle-rack       | 9.11 → 9.13    | 10.08 → 9.53      | 12.78 → 15.21     | 9.31 → 9.31       |
| showcase-rack   | 9.06 → 9.01    | 9.55 → 9.54       | 9.84 → 9.70       | 9.10 → 8.96       |
| drilled-sled    | 8.93 → 8.94    | 9.28 → 9.30       | 13.98 → **10.29** | 8.86 → 8.84       |
| rapid-selection | 9.70 → 9.53    | 18.34 → **16.64** | 19.38 → **17.10** | 11.49 → **10.38** |
| orbit-stress    | 9.05 → 9.01    | 9.63 → 9.64       | 10.27 → 10.02     | 9.00 → 8.95       |

Median is a wash on M4 Max, as expected: whole-rack scenarios have everything in frustum so
there's nothing to cull, and M4 Max has fillrate to spare for close-up scenarios. Tail
improves where it should: drilled-sled p99 −3.7ms, rapid-selection p95 −1.7ms / p99 −2.3ms /
mean −1.1ms. Triangle count during rapid-selection drops 28% (1.08M → 771k) — that's the
actual signal. The lone p99 regression (idle-rack +2.4ms) is one frame in 300 with p50 and
p95 flat; tail noise, not real cost.

CPU unchanged across all scenarios (BVH-traversal overhead invisible). Draw calls unchanged
(still one per InstancedMesh2 batch) — the saving is in skipped vertex shading on culled
instances, not in fewer calls.

Net: free win on M4 Max, more meaningful on tier-1 GPUs where vertex shading isn't free. The
28% triangle reduction during selection should translate proportionally on weaker hardware.

## Rejected: adaptive AO during user interaction

Prototype that toggled AO off during `controlstart` and back on 200ms after `controlend` was
visually distracting — the AO popping in on release was too noticeable to justify the
fillrate savings. Reverted.

Lesson: for a static hardware visualizer, the eye tracks the shading continuity even during
motion. Adaptive DPR is the same shape of idea and would likely have the same problem. If we
revisit, cross-fade via tweened `N8AO.intensity` rather than a hard toggle.

## MSAA sample-count cap: 8× → 4× (probed, never hardcoded)

EffectComposer defaulted to 8× MSAA. On large displays the 8× multisampled renderbuffer
(`w×h×samples×bytesPerPixel`) overflowed ANGLE/Metal's per-resource allocation limit →
zero-size incomplete framebuffer → black scene. Fix: `probeMaxSamples()` (src/gpuProbe.ts)
empirically picks the highest count that allocates (4→2→0), and we capped the ceiling at 4×.
`?msaa=<n>` forces a count for ablation.

Ran `?perf=all&msaa={8,4,2}` on M4 Max / Chrome 149, default tier-3 config (DPR `[1,2]`,
post=auto). Frame time is v-sync-locked at 16.6ms — median gpuMs is the signal:

| Scenario        | gpu p50 @8× | @4×   | @2×   | 8→4   | 4→2  |
| --------------- | ----------- | ----- | ----- | ----- | ---- |
| idle-rack       | 10.43       | 10.29 | 8.65  | −1.3% | −16% |
| showcase-rack   | 10.49       | 9.98  | 8.14  | −4.9% | −18% |
| drilled-sled    | 10.20       | 10.05 | 8.23  | −1.5% | −18% |
| rapid-selection | 10.98       | 10.85 | 10.05 | −1.2% | −7%  |
| orbit-stress    | 10.10       | 10.27 | 8.86  | noise | −14% |

p99 mirrors it; rapid-selection p99 is the extreme: 20.2 → 20.4 → **13.4**.

- **8→4 is free** (within ±2% noise everywhere) and visually indistinguishable on edges. The
  8× default was pure waste — hence the cap.
- **4→2 is a real ~15–18% GPU win** (~2ms p50) but a genuine quality regression: 2×
  under-resolves the near-axis-aligned edges this app is full of. Not taken — GPU budget is
  comfortable (~10ms p50 vs 16.6ms at the shipping max DPR of 2), so there's no frame-rate
  to buy at this resolution. Weaker-GPU / huge-display cases are already covered by adaptive
  DPR and the probe's own 4→2→0 fallback.

Caveat: default-DPR runs (not the `dpr=4` danger zone), and M4 Max is best-case — the
relative MSAA cost grows with pixel count, but production caps DPR at 2.

---

# November 2026 pass (M4 Max / Chrome 157)

Method for everything in this section: production builds served with `vite preview`, driven
by headless Chrome via puppeteer (it reports `ANGLE Metal Renderer: Apple M4 Max`, i.e. the
real GPU, not SwiftShader), 1440×900 viewport. Render numbers are `?perf=all` with `dpr`
pinned, averaged over 3 runs (`dpr=2`) or 2 runs (`dpr=4`). Before = `main` at `22057ae`.

## Unused normal pass and N8AO transparency mode

Two post-processing passes were rendering the scene again every frame for no visual benefit:

1. **`enableNormalPass` on `EffectComposer`.** Adds a `NormalPass` that re-renders the whole
   scene with a normal override material. Only `SSAO` reads it.
   `@react-three/postprocessing`'s `N8AO` builds `new N8AOPostPass(scene, camera)` and takes
   depth from the composer's depth texture (`needsDepthTexture`), reconstructing normals
   itself. Removed.
2. **N8AO "transparency aware" mode.** `N8AOPostPass.detectTransparency()` walks the scene
   every frame and, if any material is `transparent`, sets `transparencyAware = true`
   permanently. The floor `Grid`, `RackShadow` and `Hitbox` all are. That mode costs two
   extra scene renders into full-res half-float targets, two depth-copy quads, four scene
   traversals and a `Map` of every object, per frame. Turned off via
   `pass.autoDetectTransparency = false` (setting `configuration.transparencyAware = false`
   is a no-op: it already starts false and the setter only reacts to changes).

GPU p50 (ms), before → after:

| Scenario        | dpr=2              | dpr=4                |
| --------------- | ------------------ | -------------------- |
| idle-rack       | 4.53 → 2.20 (−51%) | 28.79 → 12.80 (−56%) |
| showcase-rack   | 4.70 → 2.18 (−54%) | 29.09 → 13.07 (−55%) |
| drilled-sled    | 4.29 → 1.81 (−58%) | 28.14 → 12.15 (−57%) |
| rapid-selection | 4.78 → 2.46 (−49%) | 29.56 → 13.71 (−54%) |
| orbit-stress    | 4.77 → 2.52 (−47%) | 29.01 → 12.64 (−56%) |

- Draw calls (rack level) 235 → 137; triangles 1,279k → 738k — the normal pass was a full
  second copy of the scene.
- GPU p95 at `dpr=2`: ~7.9 → ~3.7ms. At `dpr=4`: 31–34 → 13–15ms.
- CPU p50 at `dpr=4`: ~9.2 → ~7.2ms (fewer scene traversals). `dpr=2` CPU is too noisy to
  call.

Visual check: canvas-only screenshots at identical harness poses are pixel-identical for
`idle-rack` (max channel delta 7/255). The only diff in `rapid-selection` is the sled
slide-out animation captured at a different phase. Outline and the AO contact shadow under
the rack are unchanged.

## Bundle split

The `PostProcessing` lazy chunk was 0.77kB because `Selection.tsx` imported
`selectionContext` from `@react-three/postprocessing` — a single-module package that also
imports `postprocessing` and `n8ao` — and `composerRef.ts` value-imported `postprocessing`.
Selection now uses its own context (`selectedObjects.ts`) and `PostProcessing` passes the
list to `<Outline selection>`. `DebugPanel` (tweakpane) is lazy and only mounts in debug
mode.

|                        | before                 | after                  |
| ---------------------- | ---------------------- | ---------------------- |
| main chunk             | 2,009 kB (599 kB gzip) | 1,648 kB (475 kB gzip) |
| `PostProcessing` chunk | 0.77 kB                | 212 kB                 |
| `DebugPanel` chunk     | —                      | 150 kB (debug only)    |

## Adaptive quality: evidence-based monitor for `frameloop="demand"`

drei's `<PerformanceMonitor>` assumes continuous rendering. Its sample window stays open
across idle gaps, so in demand mode a burst of frames followed by idle reads as a very low
fps. Two consequences:

- **Spurious degradation** when render bursts are shorter than the 500ms sample window. Real
  bursts are mostly longer than that — a drag renders for ~1.2s because camera-controls
  keeps easing after release — so in practice this rarely triggered. Simulated with drei's
  algorithm on synthetic timelines (fast GPU, moves 2.5s apart, 5 min):

  | Burst length | drei factor | new factor |
  | ------------ | ----------- | ---------- |
  | 1.2s         | 1.0         | 1.0        |
  | 0.6s         | 1.0         | 1.0        |
  | 0.5s         | 0.1         | 1.0        |
  | 0.4s         | 0.2         | 1.0        |

- **Tier promotion without evidence.** `perfFactor` starts at 1 and only changes on a
  monitor decision, and an idle page produces no samples. The 10s promotion timer therefore
  promoted every tier-0/1 device to tier 2 after 10s and tier 3 after 20s, idle or not. The
  demotion check (factor < 0.5 within 5s of promotion) was unreachable: the monitor moves at
  most 0.1 per ≥5s of samples. Reproduced in the browser by spoofing the GPU renderer string
  to `Intel(R) HD Graphics 4000`:

  |                                   | old                      | new                     |
  | --------------------------------- | ------------------------ | ----------------------- |
  | after load                        | tier 1, dpr 1, AO off    | tier 1, dpr 1, AO off   |
  | after 25s idle                    | **tier 3, dpr 2, AO on** | tier 1, dpr 1, AO off   |
  | after ~20s of continuous dragging | tier 3                   | tier 2, dpr 1.75, AO on |

  (Old: `tierBump` also never reset `detectedTier` on demotion.)

`FrameRateMonitor` (`frameRateMonitor.ts`) keeps drei's decision rule (10 samples × 500ms,
75% threshold, ±0.1 steps, refresh-rate-derived bounds) but is fed only real frame
intervals: `AdaptivePerformanceMonitor` records after every loop tick whether R3F already
has the next frame queued (`frameloop === 'always'` or `internal.frames > 0`), and only then
counts the gap to the next frame. Short bursts accumulate into one sample; idle time never
counts. Promotion now needs `PROMOTION_RENDER_MS` (10s) of measured full-rate rendering, and
a decline within `DEMOTION_WINDOW_MS` (10s) of measured rendering after a promotion demotes
and locks. The monitor resets its samples on tier change.

## Preloading and deferred BVH builds

- Rack-level GLBs, the Draco decoder and the `PostProcessing` chunk start loading when
  `Scene.tsx` evaluates, overlapping GPU tier detection instead of waiting for the Canvas to
  mount and suspend (`preload.ts`). `useLoader.preload` shares the `[GLTFLoader, path]`
  cache key with the components' `useLoader`, so nothing is fetched or decoded twice.
- Once the rack scene has committed, drill-in models (sled and switch internals) are
  prefetched in an idle callback, so the first drill-in no longer suspends the scene on a
  network fetch + decode.
- `ensureBoundsTree` now schedules the BVH build in idle time instead of running it during
  render. Raycasts only happen on click, and `acceleratedRaycast` falls back to the standard
  path for geometry without a BVH.

Cold load (fresh browser context each run), median of 5:

| Profile                                     | tier detected | first frame with models  |
| ------------------------------------------- | ------------- | ------------------------ |
| unthrottled (localhost), before → after     | 225 → 232ms   | 630 → 638ms (no change)  |
| 10 Mbps / 60ms RTT / 4× CPU, before → after | 806 → 1188ms  | **1845 → 1666ms (−10%)** |

Tier detection itself gets slower (it shares bandwidth and main thread with the preloads),
but nothing is visible until the models arrive, so first model frame is the metric that
matters. Variant tried and rejected: starting preloads only after tier detection requested
its benchmark chunk — tier detection was still slower (1271ms) and the first model frame
improved less (1755ms).

Drill-in: both `cosmo/lod1/interior.glb` and `sidecar/lod1/interior.glb` are fetched before
any interaction on every run of the new build, and on none of the old. Drill-in latency
itself was not timed.

## Canvas MSAA and depth buffer off when the composer owns the frame

With post-processing on, the scene renders into `EffectComposer`'s own multisampled target
and the canvas only receives one fullscreen triangle. The canvas was still created with
`antialias: true` (tier ≥ 2) and the default depth buffer, so the browser allocated a
full-resolution multisampled backbuffer plus depth and resolved it every frame for nothing.
Now `antialias` and `depth` are off unless `?post=none` (which renders straight to the
canvas). `?canvasaa=on` restores them for ablation.

GPU p50 (ms), before → after (baseline: `307042f`):

| Scenario        | dpr=2              | dpr=4                |
| --------------- | ------------------ | -------------------- |
| idle-rack       | 2.17 → 1.81 (−17%) | 12.24 → 9.23 (−25%)  |
| showcase-rack   | 2.17 → 1.81 (−17%) | 12.40 → 9.23 (−26%)  |
| drilled-sled    | 1.71 → 1.59 (−7%)  | 11.83 → 8.61 (−27%)  |
| rapid-selection | 2.54 → 2.14 (−16%) | 13.15 → 10.15 (−23%) |
| orbit-stress    | 2.40 → 1.93 (−20%) | 12.87 → 9.59 (−25%)  |

p95 follows (`dpr=4`: 12.9–15.4 → 9.8–11.9ms). The same build with `?canvasaa=on` lands
within 2–6% of baseline, so the gain is this change. Canvas-only screenshots across 34 poses
(rack, sled, switch, shelf, patch panel, several orbits each) match within the run noise
floor. Antialiasing is now the composer's MSAA on every tier; tier 0–1 previously had none
on the canvas either, so they only lose the unused depth buffer.

## Rejected: backface culling and draw-order tiers

Measured with the same harness, behind temporary flags:

- **Backface culling.** Every material in the GLBs is exported double-sided. Switching
  opaque materials to `FrontSide` saved only 3–5% GPU at `dpr=4` and was within noise at
  `dpr=2`. Winding is consistent in every GLB (no flipped neighbours), but several meshes
  are single-walled sheet (a rack column return, a switch heatsink cover, a switch front
  bracket, some sled/shelf parts) and open visible holes when culled.
- **Draw-order tiers** (`renderOrder` so rack skin and enclosures draw before internals, for
  early-z): no measurable change.

Both likely read as small here because Apple GPUs are tile-based with hidden-surface
removal: hidden fragments are rejected regardless of draw order. Immediate-mode desktop GPUs
(NVIDIA/AMD/Intel) may gain more from either; not measured.

## Backdrop blur off the panels over the canvas

The sidebar cards, Contact Sales, cookie popup, mobile specs drawer, video timeline and
captions, tour step pips and tour arrow hover all used `backdrop-filter: blur(…)` over the
WebGL canvas. A backdrop filter stops the browser handing the canvas straight to the
display: every frame the scene redraws, the compositor re-renders and re-blurs everything
behind each panel. **The harness can't see this** — it times WebGL work, and this cost lands
in the browser's compositor afterwards.

Method: Chrome trace (`viz`, `gpu`, `toplevel` categories) while dragging the camera in an
orbit for 3s (181 frames), 1440×900 at `deviceScaleFactor` 2, mean of 3 runs. GPU time is
`SkiaOutputSurfaceImplOnGpu::SwapBuffers`, CPU time is `Display::DrawAndSwap`, both per
frame. Before = `main` at `884c7e3`; after = `52e741d`.

| Mode                     | Blurred elements | Compositor GPU / frame | Compositor CPU / frame |
| ------------------------ | ---------------- | ---------------------- | ---------------------- |
| Free explore (rack)      | 3 → 0            | 3.54 → 0.65ms (−82%)   | 0.29 → 0.08ms          |
| Guided tour (first step) | 17 → 0           | 3.23 → 0.65ms (−80%)   | 0.30 → 0.07ms          |

- For scale, the whole WebGL frame is ~2.2ms (harness GPU p50 at `dpr=2`). The blur was
  costing more than the scene.
- **Blur radius doesn't matter.** In an ablation, 2px and 4px blurs cost the same as 12px
  (~3.0ms). The cost comes from having any backdrop filter over the canvas, not from the
  size of the blur kernel. Hiding the whole UI measured 0.6ms, the same as panels without
  blur.
- WebGL is unchanged: `?perf=all&dpr=2` GPU p50 matches within run-to-run noise (2 runs
  each, ±0.3ms either way), with identical draw calls and triangles.
- It only costs while the canvas is redrawing (orbit, zoom, camera fits, tour step
  transitions, showcase rotation, the kiosk idle tour). With `frameloop="demand"` a still
  scene composites nothing.

Panels now use the backgrounds the low-tier path already used (`bg-default/60`–`/95`), so
the per-tier class branches are gone. The landing modal's full-screen `backdrop-blur-xl`
stays: the scene is mostly still while the modal is open.

The frosted look came back in WebGL instead; see the next section.

## Frosted panels in WebGL (`PanelBlurEffect`)

The panels are frosted again, by the post-processing chain rather than the browser:

- Panels register with `canvasBlur.ts` (`useFrostedPanel`), which measures each one's rect,
  corner radius and effective opacity relative to the canvas, clipped by `overflow`
  ancestors. It re-measures only on DOM mutations (style/class/childList under `body`) and
  resizes, and asks the canvas to redraw when a rect changes, so `frameloop="demand"` still
  works.
- `PanelBlurEffect` runs last in the composer: a 4-tap box downsample to one texel per 2 CSS
  px (4 on low tier), then a separable Gaussian with σ = 12 CSS px, matching CSS
  `blur(12px)` at any DPR. A rounded-rect mask swaps the blurred frame in under each panel,
  composited over the page background colour (the canvas is transparent) and blended with
  `SRC` so the selection outline can't show through.
- Panels keep their original translucent tints while the effect runs, and fall back to
  near-opaque ones when it doesn't (`?post=none`, or before the post-processing chunk
  loads).

Measured as in the previous section (compositor: orbit trace, 1440×900 at 2× DPR, mean of 3
runs; WebGL: `?perf=idle-rack`, mean of 3 runs). CSS blur = `884c7e3`, no blur = `52e741d`.

| Compositor per frame, orbiting | CSS blur | No blur | WebGL blur |
| ------------------------------ | -------- | ------- | ---------- |
| GPU, free explore              | 3.13ms   | 0.67ms  | 0.63ms     |
| GPU, guided tour               | 3.03ms   | 0.68ms  | 0.71ms     |
| CPU, free explore              | 0.27ms   | 0.10ms  | 0.08ms     |

| WebGL GPU p50 (`idle-rack`) | No blur | WebGL blur          |
| --------------------------- | ------- | ------------------- |
| `dpr=1`                     | 0.87ms  | 1.16ms (+0.29)      |
| `dpr=2`                     | 2.19ms  | 2.35ms (noise)      |
| `dpr=4`                     | 6.55ms  | 5.94ms (noise)      |
| Draw calls                  | 137     | 140 (3 blur passes) |

- Compositor cost is the same as having no blur at all; the blur's own cost is within run
  noise at `dpr` 2 and 4, and ~0.3ms at `dpr=1` (fixed per-pass overhead, not fill: the
  low-tier resolution measured the same).
- With the scene still, nothing renders (0 draw calls over 1s). Hiding a panel while idle
  triggers exactly one redraw, and the frosted patch goes with it.
- Visually matched against the real CSS `blur(12px)` with panel backgrounds made
  transparent: same strength and falloff, rounded corners intact.
- Limits: up to 8 panels (`MAX_BLUR_REGIONS`); a layout change caused only by inserting a
  stylesheet won't trigger a re-measure. Tour step pips and tour-arrow hover aren't frosted.

## Not done yet (found in this pass)

- **Kiosk precache carries ~4.8MB of unused files:** every `lod0` model (~3MB,
  unreferenced), `images/og.png` (1MB; only the `.webp` is referenced) and
  `draco/draco_decoder.js` (0.7MB; only the fallback for browsers without WebAssembly).
- `DebugStats` is always mounted: a `getElementById` and `gl.info.reset()` every frame, and
  `gl.info.autoReset = false` permanently, even with debug off.
- `App` re-renders on every selection and tour-step change, and `Scene` isn't memoized, so
  each re-render reaches the R3F root.
- Meshopt (`EXT_meshopt_compression`) instead of Draco would mean a much smaller decoder and
  faster decode, at the cost of a pipeline change.

---

## WebGPU port (three r188 `WebGPURenderer`)

The app moved from `WebGLRenderer` + `@react-three/postprocessing` (N8AO, `Outline`,
`PanelBlurEffect`) + `@three.ez/instanced-mesh` to three's `WebGPURenderer` and our own
`FramePipeline`. **Sections above this one describe the WebGL app**; their findings about
the models still hold, but the file and flag names may be gone.

Method: the rAF loop is replaced so 30 frames run back to back, then wait for the GPU.
Milliseconds per completed frame, headless Chrome, M4 Max, `dpr=2`. Before = `d355066`.

| Scenario        | WebGL, no MSAA (shipped) | WebGL, 4× MSAA | WebGPU, 4× MSAA |
| --------------- | ------------------------ | -------------- | --------------- |
| orbit-stress    | 1.47                     | 3.03           | 0.83–0.88       |
| drilled-sled    | 1.33                     | 2.89           | 0.76            |
| rapid-selection | 1.64                     | 3.49           | 0.91            |

The WebGL2 fallback, orbit-stress: 1.70 with 4× MSAA, 0.89 with none.

- **MSAA was never on.** `probeMaxSamples` checked a half-float buffer without enabling
  `EXT_color_buffer_float`, so it always returned 0. Fixed, so the WebGL2 fallback now gets
  4× too. That costs it slightly more than the shipped no-MSAA frame (1.70 vs 1.47).
- **Per-instance frustum culling** is ours now (`updateBatch` in `InstancedGLBModel.tsx`):
  visible instances are packed to the front of each `InstancedMesh`. rapid-selection draws
  ~400k triangles against 737k for the whole rack.
- **Brightness.** r188 changed indirect lighting; metals render slightly brighter than r184
  (mean +0.7 to +2 out of 255).
- **TSL trap.** An `If()` inside the `Fn` that feeds `outputStruct` is dropped without an
  error. Compute those values with `select` or plain expressions.
- JS download (brotli) 450kB → 437kB, plus a separate 64kB blue-noise texture.
- Measured on one Apple GPU in Chrome only.

## Dropped frames when switching views

Jumping between the rack, a sled and its interior used to unmount one view and mount the
other, rebuilding GPU buffers, materials and textures inside one or two frames.

Longest frame per jump (ms), 4× CPU throttling, 60Hz headless Chrome, M4 Max, two runs.
Before = `b5c28e7`:

| Jump                         | Before | After |
| ---------------------------- | ------ | ----- |
| Rack → sled (first / repeat) | 26–31  | 25    |
| Sled → inside (first)        | 48–60  | 24–25 |
| Sled → inside (repeat)       | 57–58  | 24–26 |
| Inside → rack                | 38–43  | 25    |
| Switch → inside              | 75–77  | 25    |
| Buffers created per jump     | 41–366 | 0     |
| Pipelines created per jump   | 0–5    | 0     |

Values around 25 are timer jitter, not dropped frames. Steady-state frame time is unchanged.

- **Views are hidden, not unmounted.** Hidden models skip culling, outlines and raycasts.
- **Interiors are warmed up in idle time**: mounted hidden one at a time, then
  `FramePipeline.prepare` uploads and compiles them in slices. No long frames added during
  load at 4× throttling. If a visitor drills in first, it works as before.
- **Two `compileAsync` traps (r188).** It takes `depth` from the renderer rather than the
  render target, so its pipelines never matched ours until we set it for the call. And it
  breaks with an override material, so the outline mask is warmed with small real draws.
- **Textures** load with `ImageBitmapLoader`, which decodes off the main thread, and stay on
  the GPU. The 2048×1024 board texture cost ~9ms on every visit. Files are now lossless WebP
  (pixel-identical): 201kB → 74kB. The perforation mask uses one channel instead of four.
  Skipped: GPU compression (KTX2), which would blur the board's hard-edged artwork and need
  a transcoder download to save ~8MB.
- **Clicks.** Instanced meshes cloned their geometry before its BVH was built, so every
  click tested every triangle of each instance hit. They share the original now. BVHs are
  built one geometry at a time.
- **Camera moves start one frame late**, so a slow first frame happens with the camera still
  instead of making it skip ahead.
- **Cost:** ~10MB more GPU texture memory before the first sled visit. Peak buffer memory
  went down (6.6 → 4.9MB) because geometry is no longer duplicated.

# Priority of follow-ups

1. ~~**Confirm outline-blur hypothesis**~~ — no longer reproduces. In the Nov 2026 runs
   drilled-sled at `dpr=4` costs the same as idle-rack (before: 28.1 vs 28.8ms; after: 12.2
   vs 12.8ms). Outline `blur` is off by default anyway.
2. **Tier-3 DPR cap at 1.75** — much less pressing now GPU time has halved (~2.2ms p50 at
   `dpr=2` on M4 Max).
3. **Do not** spend time on draw-call count or scene graph traversal — CPU is not the
   bottleneck on any measured configuration.
4. **Do not** merge instanced geometry back into monolithic meshes — the cloned ablation
   proves instancing saves ~3ms on the low-tier path.
5. **Clean the kiosk precache** (see _Not done yet_ above).
6. **Test the WebGPU port beyond Chrome on Apple Silicon:** Safari, Firefox, phones, the
   kiosk iPad and slower GPUs. If the WebGL2 fallback struggles anywhere, lower its MSAA
   first: it is about half the frame.
