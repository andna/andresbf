import { useEffect, useMemo, useRef } from 'react'
import { useFrame, useThree } from '@react-three/fiber'
import * as THREE from 'three'

// Damaged-CRT post pass for the helix canvas (the rest of the look is the CSS filter in
// components/fx/GlitchFx.astro). Takes over the render (useFrame priority 1).
//
// Each frame it draws a small, soft "damage map" (never shown): blobs strongest at the
// rug corners and fading along each edge toward its middle. The screen pass then breaks
// the helix's own pixels where the map is strong: they smear out across the helix axis,
// break into blocks, shift by rows and split R / B further apart. All of it scales with
// how fast the helix moves (CanvasScene publishes that as window.__helixMotion); at rest
// a couple of corners keep a small damaged spot that moves on every few seconds.
// Also, while moving: bands of rows tear across the whole helix and it leaves a fading
// trail of its earlier frames (phosphor); at rest a couple of rows sit a pixel off.
// The scene is always drawn straight to the screen, exactly as without the effect. Only
// when something shows (a tear, a trail, damage) is that finished frame copied into a
// texture and redrawn with the changes, values untouched, so turning the effect on and off
// can't change any other pixel. (Drawing the scene into a linear target instead blended
// see-through rugs and wireframes differently, and they flickered as tears came and went.)
// Corners are the objects IndividualHelix tags with userData.bleedCorner.
// Like GlitchFx: ?fx=0 in the URL renders the helix plainly, and reduced motion keeps
// only the still damage.

// Helix rotation speed (orbit angle, rad per second) that maxes the effect out; same
// curve as GlitchFx so both settle together.
const FULL_SPEED = 6
// Points tried along each rug edge, between its two corners.
const EDGE_SAMPLES = 5
const MAX_BLOBS = 400
// The damage map is drawn at a quarter of the canvas resolution (it's blurry anyway).
const DAMAGE_SCALE = 0.25
// TEMP: false skips the corner / edge damage (smear, blocks, split) to compare without it.
const CORNER_DAMAGE = false
// The phosphor trail only shows for fast turns (a section change), not the slow idle spin.
const GHOST_LEVEL = 0.3
const fxOff = typeof location !== 'undefined' && new URLSearchParams(location.search).get('fx') === '0'
const calm = typeof matchMedia !== 'undefined' && matchMedia('(prefers-reduced-motion: reduce)').matches

const vertexShader = /* glsl */ `
  varying vec2 vUv;
  void main() {
    vUv = position.xy * 0.5 + 0.5;
    gl_Position = vec4(position.xy, 0.0, 1.0);
  }
`

const displayShader = /* glsl */ `
  uniform sampler2D tFrame;
  uniform sampler2D tPrev;
  uniform sampler2D tDamage;
  uniform vec2 resolution;
  uniform float dpr;
  uniform float level;
  uniform float axisAngle;
  uniform float seed;
  uniform float stillSeed;
  uniform float tearOn;
  uniform float decay;
  uniform float ghostStrength;
  varying vec2 vUv;

  float hash(float n) { return fract(sin(n) * 43758.5453123); }

  vec4 sampleAt(vec2 cssPx) { return texture2D(tFrame, cssPx * dpr / resolution); }

  void main() {
    vec2 px = vUv * resolution / dpr;
    vec2 axis = vec2(cos(axisAngle), sin(axisAngle));
    vec2 across = vec2(axis.y, -axis.x);
    // Rows run across the helix axis; "along" picks the row.
    float along = dot(px, axis);
    float row = floor(along / 2.0);
    float block = floor(along / 9.0);
    float damage = clamp(texture2D(tDamage, vUv).r, 0.0, 1.0);

    // Row shifts: a few bands tear across the whole helix while it rotates (never at rest),
    // and rows shift more where it's damaged.
    float shift = 0.0;
    // Tear bands: their own coarser rows (~26 px), so a tear reads as a band, not noise.
    float band = floor(along / 26.0);
    float hband = hash(band * 1.731 + seed);
    if (hband > 1.0 - level * 0.12 * tearOn) shift += (hash(band * 3.17 + seed * 1.9) - 0.5) * 2.0 * (6.0 + 22.0 * level);
    float hr = hash(row * 2.113 + seed * 0.7);
    if (hr > 1.0 - damage * 0.7) shift += (hash(row * 5.3 + seed) - 0.5) * 2.0 * 10.0 * damage;
    vec2 p = px + across * shift;

    vec4 current;
    if (damage < 0.03) {
      current = sampleAt(p);
    } else {
      // Corrupted blocks: snap to a coarse grid, bigger where it's more damaged.
      float cell = floor(1.0 + damage * 6.0 * step(0.3, hash(block * 9.1 + seed * 0.3)));
      vec2 q = (floor(p / cell) + 0.5) * cell;
      // R / B pull apart with the damage.
      float split = 1.0 + damage * 5.0;
      vec4 g = sampleAt(q);
      vec4 r = sampleAt(q - across * split);
      vec4 b = sampleAt(q + across * split);
      current = vec4(r.r, g.g, b.b, max(g.a, max(r.a, b.a)));
      // Smear: the helix's own pixels stretched across its axis, each row one way,
      // fading with distance and tinted magenta / blue like a misconverged beam.
      float dir = hash(row * 4.7 + seed * 0.11) < 0.5 ? -1.0 : 1.0;
      vec3 tint = dir < 0.0 ? vec3(0.85, 0.3, 1.0) : vec3(0.35, 0.5, 1.0);
      float reach = damage * (6.0 + 26.0 * level);
      for (int k = 1; k <= 10; k++) {
        float f = float(k) / 10.0;
        vec4 s = sampleAt(q - across * dir * reach * f);
        float keep = (1.0 - f) * damage;
        vec4 smeared = vec4(mix(s.rgb, tint * s.a, 0.4), s.a) * keep;
        current = max(current, smeared);
      }
    }

    // Phosphor: the clean trail of earlier frames, dimmer, under the current one
    // (premultiplied, so max is fine).
    vec4 ghost = texture2D(tPrev, vUv) * decay * ghostStrength;
    gl_FragColor = max(current, ghost);
  }
`

// The phosphor history: the clean frame, or the faded history where that's brighter.
const historyShader = /* glsl */ `
  uniform sampler2D tFrame;
  uniform sampler2D tPrev;
  uniform float decay;
  varying vec2 vUv;
  void main() {
    gl_FragColor = max(texture2D(tFrame, vUv), texture2D(tPrev, vUv) * decay);
  }
`

const visibleInTree = (object) => {
  for (let o = object; o; o = o.parent) if (!o.visible) return false
  return true
}

// Soft round blob for the damage map: full in the middle, gone at the rim.
const blobTexture = () => {
  const size = 64
  const canvas = document.createElement('canvas')
  canvas.width = size
  canvas.height = size
  const ctx = canvas.getContext('2d')
  const grad = ctx.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2)
  grad.addColorStop(0, 'rgba(255, 255, 255, 1)')
  grad.addColorStop(0.45, 'rgba(255, 255, 255, 0.55)')
  grad.addColorStop(1, 'rgba(255, 255, 255, 0)')
  ctx.fillStyle = grad
  ctx.fillRect(0, 0, size, size)
  return new THREE.CanvasTexture(canvas)
}

export default function CrtPass({ pivotRef }) {
  const { gl, scene, camera } = useThree()
  const run = useRef({
    size: new THREE.Vector2(-1, -1),
    stillSeed: 1,
    stillUntil: 0,
    // The tear pattern holds this long before it jumps (it read as flicker per frame).
    tearUntil: 0,
    level: 0,
    axisAngle: Math.PI / 2,
    frame: 0,
    corners: [],
    blobs: [],
  })
  const tmp = useMemo(() => ({
    camQuat: new THREE.Quaternion(),
    pivotQuat: new THREE.Quaternion(),
    pos: new THREE.Vector3(),
    other: new THREE.Vector3(),
    axis: new THREE.Vector3(),
    right: new THREE.Vector3(),
    up: new THREE.Vector3(),
    scale: new THREE.Vector3(),
    matrix: new THREE.Matrix4(),
    color: new THREE.Color(),
    size: new THREE.Vector2(),
  }), [])

  const targets = useMemo(() => {
    // Same 8-bit, screen-encoded values as the frame they copy.
    const history = { depthBuffer: false }
    return {
      read: new THREE.WebGLRenderTarget(1, 1, history),
      write: new THREE.WebGLRenderTarget(1, 1, history),
      damage: new THREE.WebGLRenderTarget(1, 1, { depthBuffer: false }),
    }
  }, [gl])

  const pass = useMemo(() => {
    const geometry = new THREE.BufferGeometry()
    // One triangle that covers the screen.
    geometry.setAttribute('position', new THREE.Float32BufferAttribute([-1, -1, 0, 3, -1, 0, -1, 3, 0], 3))
    const shared = { vertexShader, depthTest: false, depthWrite: false, blending: THREE.NoBlending }
    const display = new THREE.ShaderMaterial({
      ...shared,
      fragmentShader: displayShader,
      uniforms: {
        tFrame: { value: null },
        tPrev: { value: null },
        tDamage: { value: null },
        resolution: { value: new THREE.Vector2(1, 1) },
        dpr: { value: 1 },
        level: { value: 0 },
        axisAngle: { value: Math.PI / 2 },
        seed: { value: 0 },
        stillSeed: { value: 1 },
        tearOn: { value: 0 },
        decay: { value: 0 },
        ghostStrength: { value: 0.55 },
      },
    })
    const history = new THREE.ShaderMaterial({
      ...shared,
      fragmentShader: historyShader,
      uniforms: { tFrame: { value: null }, tPrev: { value: null }, decay: { value: 0 } },
    })
    const mesh = new THREE.Mesh(geometry, display)
    mesh.frustumCulled = false
    const quadScene = new THREE.Scene()
    quadScene.add(mesh)

    // Damage blobs, drawn with the helix camera into their own scene.
    const blobGeometry = new THREE.PlaneGeometry(1, 1)
    const blobMaterial = new THREE.MeshBasicMaterial({
      map: blobTexture(),
      transparent: true,
      blending: THREE.AdditiveBlending,
      depthTest: false,
      depthWrite: false,
      toneMapped: false,
    })
    const blobs = new THREE.InstancedMesh(blobGeometry, blobMaterial, MAX_BLOBS)
    blobs.frustumCulled = false
    // Create the per-instance color attribute up front so the shader is built with it.
    for (let i = 0; i < MAX_BLOBS; i += 1) blobs.setColorAt(i, new THREE.Color(1, 1, 1))
    blobs.count = 0
    const damageScene = new THREE.Scene()
    damageScene.add(blobs)

    return { geometry, display, history, mesh, quadScene, quadCamera: new THREE.Camera(), blobGeometry, blobMaterial, blobs, damageScene }
  }, [])

  useEffect(() => () => {
    for (const t of Object.values(targets)) t.dispose()
    run.current.frameTex?.dispose()
    pass.geometry.dispose()
    pass.display.dispose()
    pass.history.dispose()
    pass.blobGeometry.dispose()
    pass.blobMaterial.map?.dispose()
    pass.blobMaterial.dispose()
    pass.blobs.dispose()
  }, [targets, pass])

  useFrame((_, delta) => {
    if (fxOff) {
      gl.setRenderTarget(null)
      gl.render(scene, camera)
      return
    }
    const r = run.current
    const now = performance.now()
    const size = gl.getDrawingBufferSize(tmp.size)
    if (!size.equals(r.size)) {
      r.size.copy(size)
      // The finished frame is copied here when something needs to redraw it.
      r.frameTex?.dispose()
      r.frameTex = new THREE.FramebufferTexture(size.x, size.y)
      targets.read.setSize(size.x, size.y)
      targets.write.setSize(size.x, size.y)
      targets.damage.setSize(Math.max(1, Math.round(size.x * DAMAGE_SCALE)), Math.max(1, Math.round(size.y * DAMAGE_SCALE)))
      // Fresh history (nothing to ghost from yet) and an empty damage map.
      for (const t of [targets.read, targets.write, targets.damage]) {
        gl.setRenderTarget(t)
        gl.setClearColor(0x000000, 0)
        gl.clear()
      }
    }

    // How fast the helix moves: quick to react, slower to settle (like phosphor that takes
    // a moment to recover).
    const fresh = now - (window.__helixMotionAt ?? 0) < 120
    const speed = fresh ? window.__helixMotion ?? 0 : 0
    const target = calm ? 0 : Math.min(1, Math.sqrt(speed / FULL_SPEED))
    r.level += (target - r.level) * (target > r.level ? 0.5 : 0.12)
    if (r.level < 0.03) r.level = 0
    const level = r.level

    // Screen axes from the camera (orthographic, so 1 px = 1 / zoom), and the helix axis
    // as it currently appears on screen.
    const px = 1 / (camera.zoom || 1)
    camera.getWorldQuaternion(tmp.camQuat)
    tmp.right.set(1, 0, 0).applyQuaternion(tmp.camQuat)
    tmp.up.set(0, 1, 0).applyQuaternion(tmp.camQuat)
    const pivot = pivotRef?.current
    if (pivot) {
      pivot.getWorldQuaternion(tmp.pivotQuat)
      tmp.axis.set(0, 1, 0).applyQuaternion(tmp.pivotQuat)
      const ax = tmp.axis.dot(tmp.right)
      const ay = tmp.axis.dot(tmp.up)
      if (Math.abs(ax) + Math.abs(ay) > 1e-4) r.axisAngle = Math.atan2(ay, ax)
    }

    r.frame += 1
    let count = 0
    if (CORNER_DAMAGE) {
      if (r.frame % 30 === 1 || !r.corners.length) {
        r.corners = []
        scene.traverse((o) => {
          if (o.userData.bleedCorner && visibleInTree(o)) r.corners.push(o)
        })
      }

      // Damage blobs: re-rolled every few frames while moving (it keeps failing differently),
      // every few seconds at rest.
      const reroll = level > 0 ? r.frame % 3 === 1 : now > r.stillUntil
      if (reroll && r.corners.length) {
        r.blobs = []
        if (level > 0) {
          r.stillUntil = 0
          // Each rug's corners, ordered around its center on screen, to walk its edges.
          const rugs = new Map()
          for (const corner of r.corners) {
            const rug = corner.parent
            if (!rug) continue
            if (!rugs.has(rug)) rugs.set(rug, [])
            corner.getWorldPosition(tmp.pos)
            rugs.get(rug).push({ corner, x: tmp.pos.dot(tmp.right), y: tmp.pos.dot(tmp.up) })
          }
          const chance = 0.1 + 0.35 * level
          const radius = 9 + 24 * level
          // weight: 1 at a corner, fading to 0 at the middle of an edge.
          const add = (a, b, t, weight) => {
            if (r.blobs.length >= MAX_BLOBS || Math.random() > chance * weight) return
            r.blobs.push({ a, b, t, radius: radius * (0.45 + 0.55 * weight) * (0.7 + 0.6 * Math.random()), strength: weight * (0.6 + 0.4 * Math.random()) })
          }
          for (const ring of rugs.values()) {
            const cx = ring.reduce((sum, c) => sum + c.x, 0) / ring.length
            const cy = ring.reduce((sum, c) => sum + c.y, 0) / ring.length
            ring.sort((p, q) => Math.atan2(p.y - cy, p.x - cx) - Math.atan2(q.y - cy, q.x - cx))
            for (let c = 0; c < ring.length; c += 1) {
              const a = ring[c].corner
              const b = ring[(c + 1) % ring.length].corner
              add(a, a, 0, 1)
              if (a === b) continue
              for (let k = 0; k < EDGE_SAMPLES; k += 1) {
                const t = (k + Math.random()) / EDGE_SAMPLES
                add(a, b, t, Math.abs(2 * t - 1) ** 3)
              }
            }
          }
        } else {
          // At rest: one to three small damaged spots on random corners.
          r.stillSeed = Math.random() * 1000
          r.stillUntil = now + 1800 + Math.random() * 3200
          const picks = 1 + Math.floor(Math.random() * 3)
          for (let n = 0; n < picks; n += 1) {
            const corner = r.corners[Math.floor(Math.random() * r.corners.length)]
            r.blobs.push({ a: corner, b: corner, t: 0, radius: 10 + Math.random() * 8, strength: 0.7 })
          }
        }
      }

      // Place the blobs (corners move every frame), facing the camera, sized in px.
      const blobs = pass.blobs
      for (const blob of r.blobs) {
        blob.a.getWorldPosition(tmp.pos)
        if (blob.b !== blob.a) tmp.pos.lerp(blob.b.getWorldPosition(tmp.other), blob.t)
        const d = blob.radius * 2 * px
        tmp.scale.set(d, d, 1)
        tmp.matrix.compose(tmp.pos, tmp.camQuat, tmp.scale)
        blobs.setMatrixAt(count, tmp.matrix)
        blobs.setColorAt(count, tmp.color.setScalar(blob.strength))
        count += 1
      }
      blobs.count = count
      blobs.instanceMatrix.needsUpdate = true
      if (blobs.instanceColor) blobs.instanceColor.needsUpdate = true

      gl.setClearColor(0x000000, 0)
      gl.setRenderTarget(targets.damage)
      gl.clear()
      if (count) gl.render(pass.damageScene, camera)
    }

    const u = pass.display.uniforms
    // Tears come and go: each pattern (or clean gap, about half the time) holds a moment.
    if (level === 0) {
      u.tearOn.value = 0
    } else if (now > r.tearUntil) {
      u.seed.value = Math.random() * 1000
      u.tearOn.value = Math.random() < 0.45 ? 1 : 0
      r.tearUntil = now + 250 + Math.random() * 450
    }
    // Ghost only for fast turns; per-frame decay scaled to the frame time.
    const decay = level > GHOST_LEVEL ? (0.55 + 0.33 * level) ** (delta * 60) : 0

    // The scene always goes straight to the screen. Nothing to show (no tear, no trail, no
    // damage, most frames, idle spin included): that's it.
    gl.setClearColor(0x000000, 0)
    gl.setRenderTarget(null)
    gl.render(scene, camera)
    if (!count && !decay && !(level > 0 && u.tearOn.value)) {
      r.ghosting = false
      return
    }
    if (!r.frameTex) r.frameTex = new THREE.FramebufferTexture(size.x, size.y)
    gl.copyFramebufferToTexture(r.frameTex)
    // A trail starting up must not pick up an old frame left in the history.
    if (decay && !r.ghosting) {
      gl.setRenderTarget(targets.read)
      gl.clear()
    }
    r.ghosting = !!decay

    // History (clean frame over the faded history): only needed while there's a trail.
    if (decay) {
      const h = pass.history.uniforms
      h.tFrame.value = r.frameTex
      h.tPrev.value = targets.read.texture
      h.decay.value = decay
      pass.mesh.material = pass.history
      gl.setRenderTarget(targets.write)
      gl.render(pass.quadScene, pass.quadCamera)
    }

    // Screen: the damaged current frame over the dimmer trail.
    u.tFrame.value = r.frameTex
    u.tPrev.value = targets.read.texture
    u.tDamage.value = targets.damage.texture
    u.resolution.value.copy(size)
    u.dpr.value = gl.getPixelRatio()
    u.level.value = level
    u.axisAngle.value = r.axisAngle
    u.stillSeed.value = r.stillSeed
    u.decay.value = decay
    pass.mesh.material = pass.display
    gl.setRenderTarget(null)
    gl.render(pass.quadScene, pass.quadCamera)

    if (decay) {
      const swap = targets.read
      targets.read = targets.write
      targets.write = swap
    }
  }, 1)

  return null
}
