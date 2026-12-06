import { useEffect, useMemo, useRef } from 'react'
import { useFrame, useThree } from '@react-three/fiber'
import * as THREE from 'three'

// Damaged-CRT effects for the helix canvas (the still look is the CSS filter in
// components/fx/GlitchFx.astro). Takes over the render (useFrame priority 1). Each runs
// only when it can't compete with heavier work:
//
// - Glitch: the picture fails to lock for a moment (a few bands of rows jump sideways
//   across the helix axis in choppy steps, ~11 a second). It fires when a real turn comes
//   to rest, and now and then while the helix idles (auto-spin). Only once the helix is
//   upright (never in the hero pose or the transition) and while the page isn't
//   scrolling: a wheel / touch move or a scroll cuts it off at once.
//   window.__helixGlitch carries its strength (0 when none) so GlitchFx can widen the
//   helix's R / B split in step with it.
// - Trail: fast section turns leave a fading phosphor trail, only once the helix is
//   upright (the hero rotation has finished; never during it). It's kept cheap: half-res
//   memory laid over the drawn scene with a max ("lighten") blend, and it skips itself when
//   frames run slow.
//
// The scene always renders straight to the screen. Only when an effect shows is that
// finished frame copied into a texture and redrawn, values untouched, so nothing else
// changes. CanvasScene publishes the helix state on window (__helixMotion, __helixIdle,
// __helixUpright, __helixTransition).
// ?fx=0 (no effects), ?fx=still (the still look only), reduced motion and the mobile
// layout skip all of this.

// Rotation speeds (orbit angle, rad per second). Above TURN_SPEED counts as a real turn
// (idle auto-spin is ~0.18); below SETTLE_SPEED it has come to rest.
const TURN_SPEED = 1
const SETTLE_SPEED = 0.04
// One glitch: this long, in steps of STEP_MS (each step picks new bands).
const GLITCH_MS = 300
const STEP_MS = 90
// Idle glitches: the wait before the first once idling starts, then a random gap.
const IDLE_FIRST_MS = 1200
const IDLE_GAP_MS = [4000, 9000]
// The page counts as scrolling until this long after its last scroll / wheel / touch move.
const SCROLL_QUIET_MS = 180
// Trail: rotation speed that maxes it out, the share of that below which there's none, how
// bright it is next to the live picture, and the frame time above which it skips itself.
const TRAIL_FULL_SPEED = 6
const TRAIL_LEVEL = 0.3
const TRAIL_STRENGTH = 0.3
const TRAIL_MAX_FRAME = 1 / 45

const fxParam = typeof location !== 'undefined' ? new URLSearchParams(location.search).get('fx') : null
const calm = typeof matchMedia !== 'undefined' && matchMedia('(prefers-reduced-motion: reduce)').matches
const effectsOff = fxParam === '0' || fxParam === 'still' || calm
// Mobile (portrait) helix: no glitch, no trail; it keeps its still look (scanlines etc.).
const portrait = typeof matchMedia !== 'undefined' ? matchMedia('(orientation: portrait)') : null

const vertexShader = /* glsl */ `
  varying vec2 vUv;
  void main() {
    vUv = position.xy * 0.5 + 0.5;
    gl_Position = vec4(position.xy, 0.0, 1.0);
  }
`

const glitchShader = /* glsl */ `
  uniform sampler2D tFrame;
  uniform vec2 resolution;
  uniform float dpr;
  uniform float axisAngle;
  uniform float seed;
  uniform float strength;
  varying vec2 vUv;

  float hash(float n) { return fract(sin(n) * 43758.5453123); }

  void main() {
    vec2 px = vUv * resolution / dpr;
    vec2 axis = vec2(cos(axisAngle), sin(axisAngle));
    vec2 across = vec2(axis.y, -axis.x);
    // Rows run across the helix axis; "along" picks the row.
    float along = dot(px, axis);
    float shift = 0.0;
    // A few ~26 px bands jump sideways...
    float band = floor(along / 26.0);
    if (hash(band * 1.731 + seed) > 1.0 - 0.06 * strength) {
      shift += (hash(band * 3.17 + seed * 1.9) - 0.5) * 2.0 * (6.0 + 12.0 * strength);
    }
    // ...and the odd thin row jitters.
    float row = floor(along / 4.0);
    if (hash(row * 2.113 + seed * 0.7) > 1.0 - 0.012 * strength) {
      shift += (hash(row * 5.3 + seed) - 0.5) * 2.0 * 4.0;
    }
    gl_FragColor = texture2D(tFrame, (px + across * shift) * dpr / resolution);
  }
`

// Trail memory: this frame, or the faded memory where that's brighter.
const historyShader = /* glsl */ `
  uniform sampler2D tFrame;
  uniform sampler2D tPrev;
  uniform float decay;
  varying vec2 vUv;
  void main() {
    gl_FragColor = max(texture2D(tFrame, vUv), texture2D(tPrev, vUv) * decay);
  }
`

// The trail laid over the screen (max blend), dimmer than the live picture.
const trailShader = /* glsl */ `
  uniform sampler2D tTrail;
  uniform float amount;
  varying vec2 vUv;
  void main() {
    gl_FragColor = texture2D(tTrail, vUv) * amount;
  }
`

const randomGap = () => IDLE_GAP_MS[0] + Math.random() * (IDLE_GAP_MS[1] - IDLE_GAP_MS[0])

export default function CrtPass({ pivotRef }) {
  const { gl, scene, camera } = useThree()
  const run = useRef({
    size: new THREE.Vector2(-1, -1),
    frameTex: null,
    // Glitch
    turning: false,
    glitchStart: 0,
    nextIdleGlitch: 0,
    step: -1,
    // Trail
    trailLevel: 0,
    trailing: false,
    frameTime: 1 / 60,
    // Last scroll / wheel / touch move
    scrolledAt: 0,
  })
  const tmp = useMemo(() => ({
    camQuat: new THREE.Quaternion(),
    pivotQuat: new THREE.Quaternion(),
    axis: new THREE.Vector3(),
    right: new THREE.Vector3(),
    up: new THREE.Vector3(),
    size: new THREE.Vector2(),
  }), [])

  const pass = useMemo(() => {
    const geometry = new THREE.BufferGeometry()
    // One triangle that covers the screen.
    geometry.setAttribute('position', new THREE.Float32BufferAttribute([-1, -1, 0, 3, -1, 0, -1, 3, 0], 3))
    const quad = { vertexShader, depthTest: false, depthWrite: false }
    const glitch = new THREE.ShaderMaterial({
      ...quad,
      fragmentShader: glitchShader,
      blending: THREE.NoBlending,
      uniforms: {
        tFrame: { value: null },
        resolution: { value: new THREE.Vector2(1, 1) },
        dpr: { value: 1 },
        axisAngle: { value: Math.PI / 2 },
        seed: { value: 0 },
        strength: { value: 0 },
      },
    })
    const history = new THREE.ShaderMaterial({
      ...quad,
      fragmentShader: historyShader,
      blending: THREE.NoBlending,
      uniforms: { tFrame: { value: null }, tPrev: { value: null }, decay: { value: 0 } },
    })
    const trail = new THREE.ShaderMaterial({
      ...quad,
      fragmentShader: trailShader,
      transparent: true,
      blending: THREE.CustomBlending,
      blendEquation: THREE.MaxEquation,
      blendEquationAlpha: THREE.MaxEquation,
      uniforms: { tTrail: { value: null }, amount: { value: TRAIL_STRENGTH } },
    })
    const mesh = new THREE.Mesh(geometry, glitch)
    mesh.frustumCulled = false
    const quadScene = new THREE.Scene()
    quadScene.add(mesh)
    // Half-resolution trail memory (it's a soft smear anyway), ping-ponged.
    const targets = {
      read: new THREE.WebGLRenderTarget(1, 1, { depthBuffer: false }),
      write: new THREE.WebGLRenderTarget(1, 1, { depthBuffer: false }),
    }
    return { geometry, glitch, history, trail, mesh, quadScene, quadCamera: new THREE.Camera(), targets }
  }, [])

  // Any scroll input cuts a glitch off at once (wheel / touch arrive before the scroll).
  useEffect(() => {
    const mark = () => {
      run.current.scrolledAt = performance.now()
    }
    const opts = { passive: true }
    window.addEventListener('scroll', mark, opts)
    window.addEventListener('wheel', mark, opts)
    window.addEventListener('touchmove', mark, opts)
    return () => {
      window.removeEventListener('scroll', mark, opts)
      window.removeEventListener('wheel', mark, opts)
      window.removeEventListener('touchmove', mark, opts)
    }
  }, [])

  useEffect(() => () => {
    run.current.frameTex?.dispose()
    pass.geometry.dispose()
    pass.glitch.dispose()
    pass.history.dispose()
    pass.trail.dispose()
    pass.targets.read.dispose()
    pass.targets.write.dispose()
    window.__helixGlitch = 0
  }, [pass])

  // The finished frame as a texture, (re)made at the drawing buffer's size.
  const copyFrame = (r, size) => {
    if (!size.equals(r.size) || !r.frameTex) {
      r.size.copy(size)
      r.frameTex?.dispose()
      r.frameTex = new THREE.FramebufferTexture(size.x, size.y)
      const w = Math.max(1, Math.round(size.x / 2))
      const h = Math.max(1, Math.round(size.y / 2))
      pass.targets.read.setSize(w, h)
      pass.targets.write.setSize(w, h)
      r.trailing = false
    }
    gl.copyFramebufferToTexture(r.frameTex)
  }

  const drawQuad = (material, target) => {
    pass.mesh.material = material
    gl.setRenderTarget(target)
    gl.render(pass.quadScene, pass.quadCamera)
  }

  useFrame((_, delta) => {
    gl.setRenderTarget(null)
    gl.render(scene, camera)
    const r = run.current
    if (effectsOff || portrait?.matches) {
      window.__helixGlitch = 0
      return
    }

    const now = performance.now()
    const size = gl.getDrawingBufferSize(tmp.size)
    const fresh = now - (window.__helixMotionAt ?? 0) < 120
    const speed = fresh ? window.__helixMotion ?? 0 : 0
    r.frameTime += (Math.min(delta, 0.1) - r.frameTime) * 0.1

    // Trail: only upright (post hero rotation), on fast turns, when frames keep up.
    const trailTarget = window.__helixUpright ? Math.min(1, Math.sqrt(speed / TRAIL_FULL_SPEED)) : 0
    r.trailLevel += (trailTarget - r.trailLevel) * (trailTarget > r.trailLevel ? 0.5 : 0.12)
    if (!window.__helixUpright || r.frameTime > TRAIL_MAX_FRAME) r.trailLevel = 0
    const decay = r.trailLevel > TRAIL_LEVEL ? (0.55 + 0.33 * r.trailLevel) ** (delta * 60) : 0
    if (decay) {
      copyFrame(r, size)
      const { read, write } = pass.targets
      // A trail starting up must not pick up an old frame left in its memory.
      if (!r.trailing) {
        gl.setRenderTarget(read)
        gl.setClearColor(0x000000, 0)
        gl.clear()
      }
      r.trailing = true
      const h = pass.history.uniforms
      h.tFrame.value = r.frameTex
      h.tPrev.value = read.texture
      h.decay.value = decay
      drawQuad(pass.history, write)
      // Lay the trail (last frame's memory, faded) over the screen, which keeps the scene.
      pass.trail.uniforms.tTrail.value = read.texture
      pass.trail.uniforms.amount.value = TRAIL_STRENGTH * decay
      const autoClear = gl.autoClear
      gl.autoClear = false
      drawQuad(pass.trail, null)
      gl.autoClear = autoClear
      pass.targets.read = write
      pass.targets.write = read
    } else {
      r.trailing = false
    }

    // Glitch: only upright (the hero rotation has finished, never in the hero pose or the
    // transition either way), never while the page scrolls (cut off at once), and armed by
    // real turns.
    const scrolling = now - r.scrolledAt < SCROLL_QUIET_MS
    if (speed > TURN_SPEED || window.__helixTransition) r.turning = true
    if (scrolling || !window.__helixUpright) {
      r.glitchStart = 0
      r.nextIdleGlitch = 0
      window.__helixGlitch = 0
      return
    }
    if (!r.glitchStart) {
      if (r.turning && speed < SETTLE_SPEED) {
        // A turn came to rest: lock-in glitch.
        r.turning = false
        r.glitchStart = now
        r.step = -1
      } else if (window.__helixIdle) {
        // Idle looping: one now and then.
        if (!r.nextIdleGlitch) r.nextIdleGlitch = now + IDLE_FIRST_MS
        if (now >= r.nextIdleGlitch) {
          r.glitchStart = now
          r.step = -1
        }
      } else {
        r.nextIdleGlitch = 0
      }
    }
    const elapsed = now - r.glitchStart
    if (!r.glitchStart || elapsed > GLITCH_MS) {
      if (r.glitchStart) {
        r.glitchStart = 0
        r.nextIdleGlitch = now + randomGap()
      }
      window.__helixGlitch = 0
      return
    }

    const u = pass.glitch.uniforms
    const step = Math.floor(elapsed / STEP_MS)
    if (step !== r.step) {
      r.step = step
      u.seed.value = Math.random() * 1000
    }
    // Strongest at first, easing off as it locks in.
    const strength = 1 - 0.5 * (elapsed / GLITCH_MS)
    u.strength.value = strength
    window.__helixGlitch = strength

    // The helix axis as it currently appears on screen, so bands run across it.
    camera.getWorldQuaternion(tmp.camQuat)
    tmp.right.set(1, 0, 0).applyQuaternion(tmp.camQuat)
    tmp.up.set(0, 1, 0).applyQuaternion(tmp.camQuat)
    const pivot = pivotRef?.current
    if (pivot) {
      pivot.getWorldQuaternion(tmp.pivotQuat)
      tmp.axis.set(0, 1, 0).applyQuaternion(tmp.pivotQuat)
      const ax = tmp.axis.dot(tmp.right)
      const ay = tmp.axis.dot(tmp.up)
      if (Math.abs(ax) + Math.abs(ay) > 1e-4) u.axisAngle.value = Math.atan2(ay, ax)
    }

    copyFrame(r, size)
    u.tFrame.value = r.frameTex
    u.resolution.value.copy(size)
    u.dpr.value = gl.getPixelRatio()
    drawQuad(pass.glitch, null)
  }, 1)

  return null
}
