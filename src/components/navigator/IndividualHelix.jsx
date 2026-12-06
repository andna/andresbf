import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import * as THREE from 'three'
import { readThemeColors } from '../../theme.js'
import { useFrame } from '@react-three/fiber'
import { Billboard, Html, Line } from '@react-three/drei'
import { gpuDevices } from './gpu.js'

const labelMapSize = 1024
const capIconScale = 0.6
const capIconNudge = 0.05
// Trial: false draws the icons without the face's skew / rotation, on both faces.
const skewIcons = false
const rotateIcons = false
// Icon size as a share of the label texture width (was 0.36).
const iconSize = 0.43
// Glow blur around the selected panel's mark, as a fraction of the texture width.
const iconGlow = 0.025
// The glow is blurry anyway, so its texture can be small.
const glowMapSize = 256

const loadLogo = (url) => new Promise((resolve, reject) => {
  const image = new Image()
  image.onload = () => resolve(image)
  image.onerror = reject
  image.src = url
})

// One load per icon URL, shared by every plane that uses it. No URL → no mark.
// [lineWidth px, opacity] of the selected rug's border glow, widest first.
const outlineGlow = [[11, 0.12], [7, 0.18], [4, 0.28]]

const logoPromises = new Map()
const getLogo = (url) => {
  if (!url) return Promise.resolve(null)
  if (!logoPromises.has(url)) logoPromises.set(url, loadLogo(url))
  return logoPromises.get(url)
}

// The mark is drawn in white and tinted by the material color, so changing the
// selection only swaps a color instead of repainting and re-uploading textures.
const drawMark = (canvas, logo, isBack, showLabel, skew, markScale = 1, glow = false) => {
  const face = skew.front
  const ctx = canvas.getContext('2d')
  const w = canvas.width
  const h = canvas.height
  ctx.clearRect(0, 0, w, h)

  if (!showLabel || !logo) return

  const size = Math.floor(w * iconSize * markScale)
  const stamp = document.createElement('canvas')
  stamp.width = size
  stamp.height = size
  const stampCtx = stamp.getContext('2d')
  stampCtx.drawImage(logo, 0, 0, size, size)
  stampCtx.globalCompositeOperation = 'source-in'
  stampCtx.fillStyle = '#ffffff'
  stampCtx.fillRect(0, 0, size, size)

  ctx.save()
  ctx.translate(w / 2, h / 2)
  if (!isBack) {
    if (rotateIcons) ctx.rotate(face.rot)
    if (skewIcons) ctx.transform(1, face.skewY, face.skewX, 1, 0, 0)
  }
  if (glow) {
    // Halo only: draw the mark far off-canvas and shift its blurred shadow back on.
    // The shadow offset ignores the transform, so it's in canvas pixels.
    const away = w * 4
    ctx.shadowColor = 'rgba(255, 255, 255, 0.85)'
    ctx.shadowBlur = w * iconGlow
    ctx.shadowOffsetX = isBack ? -away : away
    ctx.drawImage(stamp, -size / 2 - away, -size / 2)
  } else {
    ctx.drawImage(stamp, -size / 2, -size / 2)
  }
  ctx.restore()
}

const uniqueCorners = (geometry) => {
  const pos = geometry.attributes.position
  const pts = []
  for (let i = 0; i < pos.count; i += 1) {
    const next = [pos.getX(i), pos.getY(i), pos.getZ(i)]
    if (!pts.some((pt) => Math.hypot(pt[0] - next[0], pt[1] - next[1], pt[2] - next[2]) < 1e-5)) {
      pts.push(next)
    }
  }
  return pts
}

const omitCapCorner = (pts, cap) => {
  if (!cap || pts.length < 4) return pts
  let omit = 0
  for (let i = 1; i < pts.length; i += 1) {
    if (cap === 'start') {
      if (pts[i][0] < pts[omit][0] || (pts[i][0] === pts[omit][0] && pts[i][1] < pts[omit][1])) omit = i
    } else if (pts[i][0] > pts[omit][0] || (pts[i][0] === pts[omit][0] && pts[i][1] > pts[omit][1])) {
      omit = i
    }
  }
  return pts.filter((_, i) => i !== omit)
}

const uvScratch = new THREE.Matrix3()

const setBackTextUv = (matrix, rot, skewX, skewY) => {
  const cx = 0.5
  const cy = 0.5
  const cos = Math.cos(-rot)
  const sin = Math.sin(-rot)
  matrix.set(
    cos,
    -sin,
    cx - cos * cx + sin * cy,
    sin,
    cos,
    cy - sin * cx - cos * cy,
    0,
    0,
    1
  )
  const a = 1
  const b = -skewY
  const c = skewX
  const d = 1
  uvScratch.set(
    a,
    c,
    cx - a * cx - c * cy,
    b,
    d,
    cy - b * cx - d * cy,
    0,
    0,
    1
  )
  matrix.multiply(uvScratch)
}

const textLift = 0.00

const desktopTipY = [
  -0.53, // C1
  -0.31, // C3
  -0.07, // F3
  0.21, // F1
  0.18, // F2
  -0.75, // C2
]

function tipFor(index, angle, baseRotation, radius) {
  const cycle = Math.max(1, Math.round((Math.PI * 2) / baseRotation))
  let along = index - angle / baseRotation
  along = ((along % cycle) + cycle) % cycle
  const slot = Math.floor(along) % cycle
  const next = (slot + 1) % cycle
  const frac = along - Math.floor(along)
  const at = (n) => {
    const steps = Math.min(n, cycle - n)
    const tipY = cycle === 6 ? desktopTipY[n] : (steps === 2 ? 0 : 0.45) + 0.08
    const tipZ = cycle === 6 && n === 5 ? -radius + 0.28 : -radius
    return { tipY, tipZ }
  }
  const a = at(slot)
  const b = at(next)
  return {
    slot: Math.round(along) % cycle,
    tipY: a.tipY + (b.tipY - a.tipY) * frac,
    tipZ: a.tipZ + (b.tipZ - a.tipZ) * frac,
  }
}

// The helix is turning on its own (into or out of the hero pose, or a section turn; not
// the slow idle spin). A tooltip that opens then shows at once, without its animations,
// so they don't pile onto the turn's own per-frame work.
const TURNING_SPEED = 1
const helixTurning = () => !!window.__helixTransition
  || (performance.now() - (window.__helixMotionAt ?? 0) < 120 && (window.__helixMotion ?? 0) > TURNING_SPEED)

// How long a fresh tooltip's leader line takes to grow out to it, and a carried-over one
// takes to slide to its new rug (s).
const TIP_GROW_S = 0.2
const TIP_SLIDE_S = 0.14

// Moves the leader line's two ends in place. drei / three's setPositions and
// computeLineDistances made new GPU buffers on every call, i.e. every frame a tooltip shows.
const setLineEnds = (line, ax, ay, az, bx, by, bz) => {
  const geo = line.geometry
  const start = geo.attributes.instanceStart
  const dist = geo.attributes.instanceDistanceStart
  if (!start || start.data.array.length !== 6 || !dist) {
    geo.setPositions([ax, ay, az, bx, by, bz])
    line.computeLineDistances()
    return
  }
  const p = start.data.array
  p[0] = ax
  p[1] = ay
  p[2] = az
  p[3] = bx
  p[4] = by
  p[5] = bz
  start.data.needsUpdate = true
  const d = dist.data.array
  d[0] = 0
  d[1] = Math.hypot(bx - ax, by - ay, bz - az)
  dist.data.needsUpdate = true
}

// The one tooltip. It stays mounted (one HTML root, one leader line and dot, made once)
// and follows whichever rug is hovered: mounting one per hover cost a new React root and
// new GPU buffers every time, often mid-turn. `rugsRef` holds each rug's group and leader
// line anchor (IndividualHelix fills it in); `idx` is the rug to show it on, or -1.
const tipLinePoints = [[0, 0, 0], [0, 0, 0]]
const tipHtmlStyle = { pointerEvents: 'none' }
// A fixed z-index: a range made drei rewrite it every frame as the rug turned.
const tipZRange = [10, 10]
// Where the (empty) HTML box sits while hidden. Constant, so drei writes it once, not
// every frame the helix turns.
const tipHiddenAt = [-1e5, -1e5]
const tipScreen = new THREE.Vector3()
let tipSessions = 0

export function RugTip({ idx, title, kicker, color, bg, rugsRef, baseRotation, radius, poseRef }) {
  const groupRef = useRef()
  const lineRef = useRef()
  // The box is HTML over the canvas (crisp text, its own light CRT styling in global.css);
  // its size in this group's units is worked out each frame so the leader line meets its
  // edge. Its CSS px size comes from a ResizeObserver: reading offsetWidth here forced a
  // full page layout every frame (the hero transition resizes the content every frame).
  const boxRef = useRef(null)
  const boxSize = useRef({ w: 0.88, h: 0.22 })
  const boxPx = useRef({ w: 0, h: 0 })
  const boxObserver = useRef(null)
  const observed = useRef(null)
  const boxGroupRef = useRef()
  const dotRef = useRef()
  const dotMatRef = useRef()
  const dotRingRef = useRef()
  const v = useMemo(() => ({
    worldScale: new THREE.Vector3(),
    right: new THREE.Vector3(),
    up: new THREE.Vector3(),
    inv: new THREE.Matrix4(),
    toAnchor: new THREE.Vector3(),
    end: new THREE.Vector3(),
    grown: new THREE.Vector3(),
    fromLocal: new THREE.Vector3(),
    center: new THREE.Vector3(),
    tip: new THREE.Vector3(),
    rugNormal: new THREE.Vector3(),
    rugPos: new THREE.Vector3(),
    rugView: new THREE.Vector3(),
  }), [])
  // The current showing: which rug, when it started, how it appears, and where the tooltip
  // last was (in world space) so the next rug's can slide over from there.
  const run = useRef({
    idx: -1,
    session: '',
    started: 0,
    // Opened while the helix turns: no power-on, text glitch, line growth or slide.
    instant: false,
    slideFrom: false,
    slide: false,
    placed: false,
    hasPos: false,
    world: new THREE.Vector3(),
    slot: -1,
    kicker: null,
    // The kicker of the tooltip this one replaces ("Portfolio" stays put between portfolio rugs).
    prevKicker: null,
  })
  const showing = useRef(false)
  showing.current = idx >= 0
  // Each showing gets its own box (keyed by this), so its CSS animations start over even
  // when the same rug is hovered again.
  const session = useMemo(() => ++tipSessions, [idx])
  const placeBox = useCallback((el, camera, size) => {
    if (!showing.current) return tipHiddenAt
    tipScreen.setFromMatrixPosition(el.matrixWorld).project(camera)
    return [(tipScreen.x + 1) * size.width / 2, (1 - tipScreen.y) * size.height / 2]
  }, [])

  // A new rug: the tooltip opens fresh if none showed, else it slides over from the last
  // one (decided on its first frame: not between F2 and C2, slots 4 and 5).
  useLayoutEffect(() => {
    const r = run.current
    const from = r.idx
    r.idx = idx
    r.session = String(session)
    // An old box still up (drei's HTML root swaps it a moment later): hide it now.
    const old = boxRef.current
    if (old && old.dataset.session !== r.session) old.className = 'rug-tip'
    if (idx < 0) {
      r.hasPos = false
      if (groupRef.current) groupRef.current.visible = false
      return
    }
    r.started = 0
    r.placed = false
    r.prevKicker = r.kicker
    r.slideFrom = from >= 0 && r.hasPos
    // Onto the rug now, so the dot (a billboard) faces the camera from the first frame.
    const rug = rugsRef.current[idx]?.group
    const group = groupRef.current
    if (rug && group) {
      group.position.copy(rug.position)
      group.quaternion.copy(rug.quaternion)
      group.scale.copy(rug.scale)
    }
  }, [idx, session, rugsRef])

  useEffect(() => () => boxObserver.current?.disconnect(), [])

  useFrame(({ camera, clock }) => {
    const group = groupRef.current
    const line = lineRef.current
    const r = run.current
    const entry = r.idx >= 0 ? rugsRef.current[r.idx] : null
    const rug = entry?.group
    if (!group || !line?.geometry || !rug || rug.parent !== group.parent) {
      if (group?.visible) group.visible = false
      return
    }
    const anchor = entry.anchor
    // Sits exactly where the rug does (they share a parent), so everything below works in
    // the rug's own space.
    group.position.copy(rug.position)
    group.quaternion.copy(rug.quaternion)
    group.scale.copy(rug.scale)
    group.visible = true
    const liveAngle = poseRef?.current?.orbitAngle
    const live = tipFor(r.idx, typeof liveAngle === 'number' ? liveAngle : 0, baseRotation, radius)
    if (!r.started) {
      r.started = clock.elapsedTime
      r.instant = helixTurning()
      const f2c2 = (r.slot === 4 && live.slot === 5) || (r.slot === 5 && live.slot === 4)
      r.slide = r.slideFrom && !f2c2
    }
    const elapsed = clock.elapsedTime - r.started
    const grow = !r.slide
    const u = r.instant ? 1 : Math.min(1, elapsed / TIP_GROW_S)
    const t = 1 - (1 - u) ** 3
    const box = boxRef.current?.dataset.session === r.session ? boxRef.current : null
    if (box && !box.dataset.shown) {
      // Revealed one frame late: on its first frame the HTML can still sit where it last
      // was (before the position below reaches it), which flashed the box far from its
      // spot. Fresh tooltips power on like a CRT; one carried over from a neighbour slides.
      if (box.dataset.placed) {
        box.dataset.shown = '1'
        box.classList.add(r.instant ? 'is-still' : grow ? 'is-new' : 'is-slid')
        if (!r.instant && !grow && kicker && kicker === r.prevKicker) box.classList.add('same-kicker')
      } else {
        box.dataset.placed = '1'
      }
    }
    group.updateWorldMatrix(true, false)
    if (r.slide && !r.placed) {
      v.fromLocal.copy(r.world)
      group.worldToLocal(v.fromLocal)
      r.placed = true
    }
    v.tip.set(0, live.tipY, live.tipZ)
    const slideU = r.instant ? 1 : Math.min(1, elapsed / TIP_SLIDE_S)
    const slideT = 1 - (1 - slideU) ** 3
    const center = v.center
    if (r.slide) center.lerpVectors(v.fromLocal, v.tip, slideT)
    else center.copy(v.tip)
    if (boxGroupRef.current) boxGroupRef.current.position.copy(center)
    if (dotRef.current) dotRef.current.position.set(anchor[0], anchor[1], anchor[2])
    v.inv.copy(group.matrixWorld).invert()
    v.right.set(1, 0, 0).applyQuaternion(camera.quaternion).transformDirection(v.inv)
    v.up.set(0, 1, 0).applyQuaternion(camera.quaternion).transformDirection(v.inv)
    v.toAnchor.set(anchor[0] - center.x, anchor[1] - center.y, anchor[2] - center.z)
    const dx = v.toAnchor.dot(v.right)
    const dy = v.toAnchor.dot(v.up)
    const ax = Math.abs(dx)
    const ay = Math.abs(dy)
    if (box && observed.current !== box) {
      if (!boxObserver.current) {
        boxObserver.current = new ResizeObserver((entries) => {
          const size = entries[entries.length - 1].borderBoxSize?.[0]
          const el = entries[entries.length - 1].target
          boxPx.current.w = size ? size.inlineSize : el.offsetWidth
          boxPx.current.h = size ? size.blockSize : el.offsetHeight
        })
      }
      if (observed.current) boxObserver.current.unobserve(observed.current)
      boxObserver.current.observe(box)
      observed.current = box
    }
    if (boxPx.current.w) {
      group.getWorldScale(v.worldScale)
      const perPx = 1 / ((camera.zoom || 1) * (v.worldScale.x || 1))
      boxSize.current.w = boxPx.current.w * perPx
      boxSize.current.h = boxPx.current.h * perPx
    }
    const { w: boxW, h: boxH } = boxSize.current
    const s = Math.min(ax > 1e-5 ? (boxW / 2) / ax : Infinity, ay > 1e-5 ? (boxH / 2) / ay : Infinity)
    v.end.copy(center)
    if (Number.isFinite(s)) v.end.addScaledVector(v.right, dx * s).addScaledVector(v.up, dy * s)
    v.grown.set(anchor[0], anchor[1], anchor[2]).lerp(v.end, t)
    setLineEnds(line, anchor[0], anchor[1], anchor[2], v.grown.x, v.grown.y, v.grown.z)
    if (line.material) line.material.dashOffset = -clock.elapsedTime * 0.09
    r.world.copy(center)
    group.localToWorld(r.world)
    r.hasPos = true
    r.slot = live.slot
    r.kicker = kicker ?? null
    rug.getWorldPosition(v.rugPos)
    v.rugView.copy(camera.position).sub(v.rugPos).normalize()
    v.rugNormal.set(0, 0, 1).transformDirection(rug.matrixWorld)
    const close = v.rugNormal.dot(v.rugView) > 0
    const fill = close ? color : bg
    const stroke = close ? bg : color
    if (dotMatRef.current) dotMatRef.current.color.set(fill)
    if (dotRingRef.current) dotRingRef.current.color.set(stroke)
    if (line.material) line.material.depthTest = close
    line.renderOrder = close ? 0 : 7
  })

  return (
    <group ref={groupRef} visible={false} raycast={() => null}>
      <Line
        ref={lineRef}
        points={tipLinePoints}
        color={color}
        dashed
        dashSize={0.04}
        gapSize={0.02}
        lineWidth={1.5}
        transparent
        depthTest
        depthWrite={false}
        raycast={() => null}
        // Its ends move in place each frame (setLineEnds), so its bounds go stale.
        frustumCulled={false}
      />
      <Billboard ref={dotRef}>
        <mesh raycast={() => null} renderOrder={8}>
          <circleGeometry args={[0.016, 28]} />
          <meshBasicMaterial ref={dotMatRef} color={color} transparent opacity={0.5} side={THREE.DoubleSide} depthTest={false} depthWrite={false} toneMapped={false} />
        </mesh>
        <mesh raycast={() => null} renderOrder={9}>
          <ringGeometry args={[0.016, 0.021, 28]} />
          <meshBasicMaterial ref={dotRingRef} color={bg} transparent opacity={0.5} side={THREE.DoubleSide} depthTest={false} depthWrite={false} toneMapped={false} />
        </mesh>
      </Billboard>
      <group ref={boxGroupRef}>
        <Html center zIndexRange={tipZRange} style={tipHtmlStyle} calculatePosition={placeBox}>
          {idx >= 0 && (
            <div key={session} ref={boxRef} data-session={session} className="rug-tip" style={{ '--tip-color': color, '--tip-bg': bg }}>
              <span className="rug-tip-title">{title}</span>
              {kicker && <span className="rug-tip-kicker">{kicker}</span>}
            </div>
          )}
        </Html>
      </group>
    </group>
  )
}

// Invisible, always-mounted copies of the tooltip's materials, so their shaders compile at
// page load instead of on the first hover (the tooltip itself stays hidden until then).
const warmPoints = [[0, 0, 0], [0, 0, 0]]
export function TipWarmup() {
  return (
    <group scale={0} raycast={() => null}>
      <Line
        points={warmPoints}
        dashed
        dashSize={0.04}
        gapSize={0.02}
        lineWidth={1.5}
        transparent
        opacity={0}
        depthWrite={false}
        frustumCulled={false}
        raycast={() => null}
      />
      <mesh frustumCulled={false} raycast={() => null}>
        <planeGeometry args={[0, 0]} />
        <meshBasicMaterial transparent opacity={0} side={THREE.DoubleSide} depthTest={false} depthWrite={false} toneMapped={false} />
      </mesh>
    </group>
  )
}

const ringOrder = (pts) => {
  const cx = pts.reduce((s, p) => s + p[0], 0) / pts.length
  const cy = pts.reduce((s, p) => s + p[1], 0) / pts.length
  return [...pts].sort((a, b) => Math.atan2(a[1] - cy, a[0] - cx) - Math.atan2(b[1] - cy, b[0] - cx))
}

export default function IndividualHelix({
  index,
  y,
  planeRotation,
  baseRotation,
  radius,
  skewedPlaneGeometry,
  selectedIndex,
  setSelectedIndex,
  hoveredPlaneIdx,
  setHoveredPlaneIdx,
  rugsRef,
  showLabel,
  title,
  kicker,
  icon,
  blank = false,
  cap = null,
  textFront,
  textBack,
  poseRef,
  isMobile = false,
}) {
  const x = radius * Math.sin(planeRotation)
  const z = radius * Math.cos(planeRotation)
  const isSel = selectedIndex === index
  const isHover = hoveredPlaneIdx === index
  const [colors, setColors] = useState(() => ({
    accent: '#1a5564',
    bg: '#ebebe5',
    hover: '#c1cdcb',
  }))
  const groupRef = useRef()
  const outlineRef = useRef()
  const corners = useMemo(
    () => omitCapCorner(uniqueCorners(skewedPlaneGeometry), blank ? cap : null),
    [skewedPlaneGeometry, blank, cap]
  )
  const tipAnchor = useMemo(() => {
    if (!blank || corners.length < 3) return [0, 0, 0]
    const n = corners.length
    return corners.reduce((sum, p) => [sum[0] + p[0] / n, sum[1] + p[1] / n, sum[2] + p[2] / n], [0, 0, 0])
  }, [blank, corners])
  // For the one shared tooltip (RugTip, rendered by Helix): this rug and where its leader
  // line starts.
  useLayoutEffect(() => {
    if (!rugsRef) return undefined
    const entry = { group: groupRef.current, anchor: tipAnchor }
    rugsRef.current[index] = entry
    return () => {
      if (rugsRef.current[index] === entry) rugsRef.current[index] = null
    }
  }, [rugsRef, index, tipAnchor])
  const faceGeom = useMemo(() => {
    if (!blank || corners.length < 3) return skewedPlaneGeometry
    const ordered = ringOrder(corners).slice(0, 3)
    const geom = new THREE.BufferGeometry()
    const positions = new Float32Array(9)
    const uvs = new Float32Array(6)
    const srcPos = skewedPlaneGeometry.attributes.position
    const srcUv = skewedPlaneGeometry.attributes.uv
    const planeUv = ordered.map((p) => {
      for (let i = 0; i < srcPos.count; i += 1) {
        const dx = srcPos.getX(i) - p[0]
        const dy = srcPos.getY(i) - p[1]
        const dz = srcPos.getZ(i) - p[2]
        if (dx * dx + dy * dy + dz * dz < 1e-10) return [srcUv.getX(i), srcUv.getY(i)]
      }
      return [0.5, 0.5]
    })
    const nudge = cap === 'end' ? -capIconNudge : capIconNudge
    const cu = planeUv.reduce((sum, uv) => sum + uv[0], 0) / planeUv.length + nudge
    const cv = planeUv.reduce((sum, uv) => sum + uv[1], 0) / planeUv.length + nudge
    ordered.forEach((p, i) => {
      positions[i * 3] = p[0]
      positions[i * 3 + 1] = p[1]
      positions[i * 3 + 2] = p[2]
      uvs[i * 2] = 0.5 + (planeUv[i][0] - cu)
      uvs[i * 2 + 1] = 0.5 + (planeUv[i][1] - cv)
    })
    geom.setAttribute('position', new THREE.BufferAttribute(positions, 3))
    geom.setAttribute('uv', new THREE.BufferAttribute(uvs, 2))
    geom.setIndex([0, 1, 2])
    geom.computeVertexNormals()
    return geom
  }, [blank, corners, skewedPlaneGeometry, cap])
  const outlinePoints = useMemo(() => {
    if (corners.length < 3) return null
    const ordered = ringOrder(corners).map((p) => new THREE.Vector3(...p))
    return [...ordered, ordered[0]]
  }, [corners])
  const worldNormal = useRef(new THREE.Vector3())
  const viewDir = useRef(new THREE.Vector3())
  const worldPos = useRef(new THREE.Vector3())
  const frontLabelRef = useRef()
  const backLabelRef = useRef()

  useFrame(({ camera }) => {
    const group = groupRef.current
    const outline = outlineRef.current
    const tb = poseRef?.current?.textBack ?? textBack
    if (tb && backTexture) {
      backTexture.matrixAutoUpdate = false
      setBackTextUv(backTexture.matrix, rotateIcons ? tb.rot ?? 0 : 0, skewIcons ? tb.skewX ?? 0 : 0, skewIcons ? tb.skewY ?? 0 : 0)
      backGlowTexture.matrixAutoUpdate = false
      backGlowTexture.matrix.copy(backTexture.matrix)
    }
    if (!group || !outline?.material) return
    group.getWorldPosition(worldPos.current)
    viewDir.current.copy(camera.position).sub(worldPos.current).normalize()
    worldNormal.current.set(0, 0, 1).transformDirection(group.matrixWorld)
    const facing = worldNormal.current.dot(viewDir.current)
    // A wide window so outlines/labels fade gradually as a rug turns to its back;
    // ±0.08 squeezed the whole fade into a couple of frames at the end of a rotation.
    const close = THREE.MathUtils.smoothstep(facing, -0.3, 0.3)
    const fade = 0.3 + 0.7 * close
    outline.material.transparent = true
    outline.material.opacity = fade
    if (frontLabelRef.current) frontLabelRef.current.material.opacity = fade
    if (backLabelRef.current) backLabelRef.current.material.opacity = fade
  })

  useEffect(() => {
    const sync = () => setColors(readThemeColors())
    sync()
    const observer = new MutationObserver(sync)
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })
    return () => observer.disconnect()
  }, [])

  const { texture, backTexture, glowTexture, backGlowTexture } = useMemo(() => {
    const make = (size = labelMapSize) => {
      const canvas = document.createElement('canvas')
      canvas.width = size
      canvas.height = size
      const tex = new THREE.CanvasTexture(canvas)
      tex.colorSpace = THREE.SRGBColorSpace
      tex.anisotropy = 16
      tex.generateMipmaps = false
      tex.minFilter = THREE.LinearFilter
      tex.magFilter = THREE.LinearFilter
      tex.matrixAutoUpdate = false
      return tex
    }
    return { texture: make(), backTexture: make(), glowTexture: make(glowMapSize), backGlowTexture: make(glowMapSize) }
  }, [])

  useEffect(() => {
    let cancelled = false
    // Only the front face bakes its skew into the texture; the back face's skew/rotation
    // is applied per frame as a UV transform (see setBackTextUv), so it isn't a dependency.
    const skew = { front: textFront }
    const markScale = cap ? capIconScale : 1
    // The mobile header helix is too small for the marks to read, so it shows none.
    const showMark = showLabel && !isMobile
    const paint = (logo) => {
      if (cancelled) return
      const drawBoth = (front, back, glow) => {
        drawMark(front.image, logo, false, showMark, skew, markScale, glow)
        const backCtx = back.image.getContext('2d')
        backCtx.setTransform(-1, 0, 0, 1, back.image.width, 0)
        drawMark(back.image, logo, true, showMark, skew, markScale, glow)
        backCtx.setTransform(1, 0, 0, 1, 0, 0)
        front.needsUpdate = true
        back.needsUpdate = true
      }
      drawBoth(texture, backTexture, false)
      if (gpuDevices) drawBoth(glowTexture, backGlowTexture, true)
    }
    getLogo(icon).then(paint)
    return () => {
      cancelled = true
    }
    // textFront arrives as a new object on every parent render, so depend on its values;
    // otherwise every plane repaints and re-uploads both textures. textBack is left out
    // on purpose: it changes when the pose reaches the hero/rest ends, and depending on
    // it repainted all ~20 label textures on the last frame of those click animations.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [texture, backTexture, glowTexture, backGlowTexture, showLabel, textFront?.rot, textFront?.skewX, textFront?.skewY, cap, icon, isMobile])

  useEffect(() => () => {
    texture.dispose()
    backTexture.dispose()
    glowTexture.dispose()
    backGlowTexture.dispose()
    document.body.style.cursor = ''
  }, [texture, backTexture, glowTexture, backGlowTexture])

  useEffect(() => () => {
    if (faceGeom !== skewedPlaneGeometry) faceGeom.dispose()
  }, [faceGeom, skewedPlaneGeometry])

  const mutePointer = isSel && !!cap && !isMobile
  const faceRaycast = mutePointer ? () => null : THREE.Mesh.prototype.raycast

  useEffect(() => {
    if (!mutePointer || hoveredPlaneIdx !== index) return
    if (setHoveredPlaneIdx(-1, index) === false) return
    document.body.style.cursor = ''
  }, [mutePointer, hoveredPlaneIdx, index, setHoveredPlaneIdx])

  return (
    <group
      ref={groupRef}
      rotation={[0, planeRotation, 0]}
      position={[x, y, z]}
      onPointerOver={(e) => {
        if (mutePointer) return
        setHoveredPlaneIdx(index)
        document.body.style.cursor = 'pointer'
        e.stopPropagation()
      }}
      onPointerOut={() => {
        if (mutePointer) return
        if (setHoveredPlaneIdx(-1, index) === false) return
        document.body.style.cursor = ''
      }}
      onClick={(e) => {
        setSelectedIndex(index)
        e.stopPropagation()
      }}
    >
      <mesh geometry={faceGeom} raycast={faceRaycast}>
        <meshBasicMaterial
          color={isSel ? colors.accent : isHover ? colors.hover : colors.bg}
          toneMapped={false}
          side={THREE.FrontSide}
          polygonOffset
          polygonOffsetFactor={1}
          polygonOffsetUnits={1}
          depthTest
          depthWrite
        />
      </mesh>
      <mesh geometry={faceGeom} raycast={faceRaycast}>
        <meshBasicMaterial
          color={isSel ? colors.accent : isHover ? colors.hover : colors.bg}
          toneMapped={false}
          side={THREE.BackSide}
          polygonOffset
          polygonOffsetFactor={1}
          polygonOffsetUnits={1}
          depthTest
          depthWrite
        />
      </mesh>
      {/* Selected rug only: a soft halo around its mark. Kept mounted, toggled with
          `visible`, so its materials aren't recompiled on every selection change. */}
      {gpuDevices && showLabel && (
        <group visible={isSel}>
          <mesh geometry={faceGeom} position={[0, 0, textLift]} raycast={() => null}>
            <meshBasicMaterial map={glowTexture} color={colors.bg} transparent toneMapped={false} side={THREE.FrontSide} depthWrite={false} />
          </mesh>
          <mesh geometry={faceGeom} position={[0, 0, -textLift]} raycast={() => null}>
            <meshBasicMaterial map={backGlowTexture} color={colors.bg} transparent toneMapped={false} side={THREE.BackSide} depthWrite={false} />
          </mesh>
        </group>
      )}
      {showLabel && (
        <mesh ref={frontLabelRef} geometry={faceGeom} position={[0, 0, textLift]} raycast={() => null}>
          <meshBasicMaterial
            map={texture}
            color={isSel ? colors.bg : colors.accent}
            transparent
            toneMapped={false}
            side={THREE.FrontSide}
            depthTest
            depthWrite={false}
          />
        </mesh>
      )}
      {showLabel && (
        <mesh ref={backLabelRef} geometry={faceGeom} position={[0, 0, -textLift]} raycast={() => null}>
          <meshBasicMaterial
            map={backTexture}
            color={isSel ? colors.bg : colors.accent}
            transparent
            toneMapped={false}
            side={THREE.BackSide}
            depthTest
            depthWrite={false}
          />
        </mesh>
      )}
      {/* Selected rug's border glow: wider, fainter copies of the outline behind it (no
          bloom pass). Kept mounted and toggled with `visible` so the materials survive. */}
      {gpuDevices && outlinePoints && !isMobile && (
        <group visible={isSel}>
          {outlineGlow.map(([width, opacity]) => (
            <Line
              key={width}
              points={outlinePoints}
              color={colors.accent}
              lineWidth={width}
              transparent
              opacity={opacity}
              depthWrite={false}
              toneMapped={false}
              raycast={() => null}
            />
          ))}
        </group>
      )}
      {outlinePoints && (
        <Line
          ref={outlineRef}
          points={outlinePoints}
          color={colors.accent}
          lineWidth={2.4}
          transparent
          toneMapped={false}
          raycast={() => null}
        />
      )}
      {!isMobile && corners.map((pt, i) => (
        <group key={i} position={pt} raycast={() => null}>
          <mesh>
            <sphereGeometry args={[0.004, 12, 12]} />
            <meshBasicMaterial
              color={colors.accent}
              transparent
              opacity={isSel ? 1 : 0.45}
              depthWrite={false}
            />
          </mesh>
        </group>
      ))}
    </group>
  )
}
