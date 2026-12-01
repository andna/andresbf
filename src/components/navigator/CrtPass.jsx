import { useEffect, useMemo, useRef } from 'react'
import { useFrame, useThree } from '@react-three/fiber'
import * as THREE from 'three'

// Damaged-CRT "lock-in" glitch for the helix canvas (the still look is the CSS filter in
// components/fx/GlitchFx.astro). Takes over the render (useFrame priority 1).
//
// Nothing runs while the helix turns or idles. Once it finishes a real turn (a section
// change, a click, a drag or the hero transition; the slow idle spin doesn't count) and
// has come to rest, the picture fails to lock for a moment: a few bands of rows jump
// sideways across the helix axis in choppy steps (~11 a second), then it settles.
// window.__helixGlitch carries the glitch strength (0 when none) so GlitchFx can widen the
// R / B split and glitch the section titles in step with it.
//
// Fast section turns (a scroll, a click or a drag; never the hero transition, the idle
// spin or on mobile) also leave a fading phosphor trail. It's kept cheap: the trail's memory is half
// resolution, laid over the already-drawn scene with a max ("lighten") blend, and it skips
// itself when frames run slow.
//
// The scene always renders straight to the screen. Only during a glitch is that finished
// frame copied into a texture and redrawn with the bands shifted, values untouched, so
// nothing outside a shifted band changes.
// ?fx=0 (no effects) and ?fx=still (the still look only) skip the glitch, as does reduced
// motion.

// Rotation speeds (orbit angle, rad per second; CanvasScene publishes window.__helixMotion).
// Above TURN_SPEED counts as a real turn (idle auto-spin is ~0.18); below SETTLE_SPEED it
// has come to rest.
const TURN_SPEED = 1
const SETTLE_SPEED = 0.04
// One glitch: this long, in steps of STEP_MS (each step picks new bands).
const GLITCH_MS = 380
const STEP_MS = 90
// Trail: rotation speed that maxes it out, the share of that below which there's none, and
// how bright the trail is next to the live picture.
const TRAIL_FULL_SPEED = 6
const TRAIL_LEVEL = 0.3
const TRAIL_STRENGTH = 0.55
// Skip the trail when frames average slower than this (~45 fps).
const TRAIL_MAX_FRAME = 1 / 45

const fxParam = typeof location !== 'undefined' ? new URLSearchParams(location.search).get('fx') : null
const calm = typeof matchMedia !== 'undefined' && matchMedia('(prefers-reduced-motion: reduce)').matches
const glitchOff = fxParam === '0' || fxParam === 'still' || calm
// Mobile (portrait) helix: no trail and no lock-in glitch; it keeps its still look
// (scanlines etc.).
const portrait = typeof matchMedia !== 'undefined' ? matchMedia('(orientation: portrait)') : null

const vertexShader = /* glsl */ `
  varying vec2 vUv;
  void main() {
    vUv = position.xy * 0.5 + 0.5;
    gl_Position = vec4(position.xy, 0.0, 1.0);
  }
`

const fragmentShader = /* glsl */ `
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
    if (hash(band * 1.731 + seed) > 1.0 - 0.14 * strength) {
      shift += (hash(band * 3.17 + seed * 1.9) - 0.5) * 2.0 * (8.0 + 18.0 * strength);
    }
    // ...and the odd thin row jitters.
    float row = floor(along / 4.0);
    if (hash(row * 2.113 + seed * 0.7) > 1.0 - 0.03 * strength) {
      shift += (hash(row * 5.3 + seed) - 0.5) * 2.0 * 6.0;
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

export default function CrtPass({ pivotRef }) {
  const { gl, scene, camera } = useThree()
  const run = useRef({
    size: new THREE.Vector2(-1, -1),
    turning: false,
    glitchStart: 0,
    step: -1,
    frameTex: null,
    trailLevel: 0,
    trailing: false,
    frameTime: 1 / 60,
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
    const material = new THREE.ShaderMaterial({
      vertexShader,
      fragmentShader,
      depthTest: false,
      depthWrite: false,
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
      vertexShader,
      fragmentShader: historyShader,
      depthTest: false,
      depthWrite: false,
      blending: THREE.NoBlending,
      uniforms: { tFrame: { value: null }, tPrev: { value: null }, decay: { value: 0 } },
    })
    const trail = new THREE.ShaderMaterial({
      vertexShader,
      fragmentShader: trailShader,
      depthTest: false,
      depthWrite: false,
      transparent: true,
      blending: THREE.CustomBlending,
      blendEquation: THREE.MaxEquation,
      blendEquationAlpha: THREE.MaxEquation,
      uniforms: { tTrail: { value: null }, amount: { value: TRAIL_STRENGTH } },
    })
    const mesh = new THREE.Mesh(geometry, material)
    mesh.frustumCulled = false
    const quadScene = new THREE.Scene()
    quadScene.add(mesh)
    // Half-resolution trail memory (it's a soft smear anyway), ping-ponged.
    const targets = {
      read: new THREE.WebGLRenderTarget(1, 1, { depthBuffer: false }),
      write: new THREE.WebGLRenderTarget(1, 1, { depthBuffer: false }),
    }
    return { geometry, material, history, trail, mesh, quadScene, quadCamera: new THREE.Camera(), targets }
  }, [])

  useEffect(() => () => {
    run.current.frameTex?.dispose()
    pass.geometry.dispose()
    pass.material.dispose()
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

  useFrame((_, delta) => {
    gl.setRenderTarget(null)
    gl.render(scene, camera)
    if (glitchOff || portrait?.matches) {
      window.__helixGlitch = 0
      return
    }

    const r = run.current
    const now = performance.now()
    const fresh = now - (window.__helixMotionAt ?? 0) < 120
    const speed = fresh ? window.__helixMotion ?? 0 : 0
    const size = gl.getDrawingBufferSize(tmp.size)
    r.frameTime += (Math.min(delta, 0.1) - r.frameTime) * 0.1

    // Trail: follows the turn speed (quick to rise, slower to fade), off for the hero
    // transition, the idle spin and slow frames.
    const target = window.__helixTransition ? 0 : Math.min(1, Math.sqrt(speed / TRAIL_FULL_SPEED))
    r.trailLevel += (target - r.trailLevel) * (target > r.trailLevel ? 0.5 : 0.12)
    if (window.__helixTransition || r.frameTime > TRAIL_MAX_FRAME) r.trailLevel = 0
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
      pass.mesh.material = pass.history
      gl.setRenderTarget(write)
      gl.render(pass.quadScene, pass.quadCamera)
      // Lay the trail (last frame's memory, faded) over the screen, which keeps the scene.
      pass.trail.uniforms.tTrail.value = read.texture
      pass.trail.uniforms.amount.value = TRAIL_STRENGTH * decay
      pass.mesh.material = pass.trail
      gl.setRenderTarget(null)
      const autoClear = gl.autoClear
      gl.autoClear = false
      gl.render(pass.quadScene, pass.quadCamera)
      gl.autoClear = autoClear
      pass.targets.read = write
      pass.targets.write = read
    } else {
      r.trailing = false
    }
    // A real turn (or the hero transition) arms the glitch; coming to rest fires it.
    if (speed > TURN_SPEED || window.__helixTransition) r.turning = true
    else if (r.turning && speed < SETTLE_SPEED) {
      r.turning = false
      r.glitchStart = now
      r.step = -1
    }

    const elapsed = now - r.glitchStart
    if (!r.glitchStart || elapsed > GLITCH_MS) {
      window.__helixGlitch = 0
      return
    }

    const u = pass.material.uniforms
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
    pass.mesh.material = pass.material
    gl.setRenderTarget(null)
    gl.render(pass.quadScene, pass.quadCamera)
  }, 1)

  return null
}
