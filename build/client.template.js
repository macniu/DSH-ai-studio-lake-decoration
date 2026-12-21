window.__ModuleLoader__.load({
  id: '@local/ai-studio-lake-decoration',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const SLOT = 'conversation.input.overlay'
    const ENTRY_ID = 'ai-studio-lake-decoration'
    const IDLE_MS = 3000
    const FREEZE_MS = 3000
    const THAW_MS = 800
    const OVERHANG = 56
    const SKY = 0
    const FALLBACK_RADIUS = 16
    const SEED = 20261215
    const REDUCED_QUERY = '(prefers-reduced-motion: reduce)'
    const LAKE_SRC = __LAKE_SRC__

    let enginePromise = null

    function ensureEngine() {
      if (typeof window === 'undefined') return Promise.reject(new Error('window unavailable'))
      if (window.FrozenLake && typeof window.FrozenLake.Controller === 'function') {
        return Promise.resolve(window.FrozenLake)
      }
      if (enginePromise !== null) return enginePromise
      enginePromise = Promise.resolve().then(() => {
        // The bundled engine is a sloppy-mode IIFE that assigns window.FrozenLake.
        new Function(LAKE_SRC)()
        const engine = window.FrozenLake
        if (!engine || typeof engine.Controller !== 'function' || typeof engine.setFreeze !== 'function') {
          throw new Error('FrozenLake engine did not initialise')
        }
        return engine
      })
      enginePromise.catch(() => { enginePromise = null })
      return enginePromise
    }

    function readTheme() {
      try {
        return document.body && document.body.hasAttribute('data-ds-dark-theme') ? 'dark' : 'light'
      } catch {
        return 'light'
      }
    }

    function readReducedMotion() {
      try {
        return typeof window.matchMedia === 'function' && window.matchMedia(REDUCED_QUERY).matches === true
      } catch {
        return false
      }
    }

    function nowMs() {
      return typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now()
    }

    const IDENTITY_MATRIX = '1 0 0 0 0  0 1 0 0 0  0 0 1 0 0  0 0 0 1 0'
    const R_ONLY_MATRIX = '1 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 0 1 0'
    const G_ONLY_MATRIX = '0 0 0 0 0  0 1 0 0 0  0 0 0 0 0  0 0 0 1 0'
    const B_ONLY_MATRIX = '0 0 0 0 0  0 0 0 0 0  0 0 1 0 0  0 0 0 1 0'
    const FROST_OFF = { active: false, drb: 0, Zqb: 0, Yqb: 0, efa: 0, Zzc: 1, r1c: IDENTITY_MATRIX }
    let filterSeq = 0

    function clampNum(v, min, max) { return v < min ? min : v > max ? max : v }
    function lerpNum(a, b, t) { return a + (b - a) * t }
    function smoothStep(a, b, t) {
      if (a === b) return t < a ? 0 : 1
      const x = clampNum((t - a) / (b - a), 0, 1)
      return x * x * (3 - 2 * x)
    }
    function easeOutCubic(v) { const x = 1 - clampNum(v, 0, 1); return 1 - x * x * x }
    function round2(v) { return Number(v.toFixed(2)) }

    function supportsSvgRefraction() {
      try {
        if (typeof CSS === 'undefined' || typeof CSS.supports !== 'function') return false
        return CSS.supports('backdrop-filter', 'url(#x)') && CSS.supports('backdrop-filter', 'blur(1px) saturate(1.5)')
      } catch {
        return false
      }
    }

    // Port of the original AI Studio ice-refraction parameter function.
    function frostParams(ud, zc, theme, reduced) {
      const dark = theme === 'dark'
      const freeze = clampNum(ud, 0, 1)
      const thaw = 1 - easeOutCubic(clampNum(clampNum(zc, 0, 1) / 0.22, 0, 1))
      const intensity = smoothStep(0.42, 0.96, freeze) * thaw
      if (intensity <= 0.004) return FROST_OFF
      const amp = smoothStep(0.6, 1, freeze) * thaw
      const dispAmp = reduced ? 0 : amp
      const disp = round2(2.8 * 0.75 * dispAmp)
      const second = round2(0.12 * 0.5 * dispAmp)
      const drb = round2(disp + second)
      const Zqb = disp
      const Yqb = round2(Math.max(0, disp - second))
      const efa = round2(1.4 * amp)
      const strength = clampNum(intensity * 0.78, 0, 1)
      if (drb === 0 && efa === 0 && strength <= 0.004) return FROST_OFF
      let rGain, gGain, bGain, rOff, gOff, bOff, sat
      if (dark) {
        rGain = lerpNum(1, 0.88, strength)
        gGain = lerpNum(1, 1.08, strength)
        bGain = lerpNum(1, 1.18, strength)
        rOff = lerpNum(0, -0.102, strength)
        gOff = lerpNum(0, -0.04, strength)
        bOff = lerpNum(0, 0.02, strength)
        sat = lerpNum(1, 1.05, strength)
      } else {
        rGain = lerpNum(1, 0.86, strength)
        gGain = lerpNum(1, 0.96, strength)
        bGain = lerpNum(1, 0.98, strength)
        rOff = lerpNum(0, -0.105, strength)
        gOff = lerpNum(0, -0.055, strength)
        bOff = lerpNum(0, -0.002, strength)
        sat = lerpNum(1, 1.04, strength)
      }
      return {
        active: true,
        drb,
        Zqb,
        Yqb,
        efa,
        Zzc: Number(sat.toFixed(3)),
        r1c: rGain.toFixed(4) + ' 0 0 0 ' + rOff.toFixed(4) + '  0 ' + gGain.toFixed(4) + ' 0 0 ' + gOff.toFixed(4) + '  0 0 ' + bGain.toFixed(4) + ' 0 ' + bOff.toFixed(4) + '  0 0 0 1 0',
      }
    }

    function createScene(canvas, actorCanvas, options) {
      let engine = null
      let ctrl = null
      let phase = 'hidden'
      let phaseStart = 0
      let ud = 0
      let zc = 0
      let lastActivity = nowMs()
      let eligible = true
      let reduced = options.reduced === true
      let theme = options.theme === 'dark' ? 'dark' : 'light'
      let raf = 0
      let timer = 0
      let lastFrame = 0
      let disposed = false
      let ready = false
      let pending = { width: 0, height: 0, radius: FALLBACK_RADIUS }
      let lastKey = ''
      const onPhase = typeof options.onPhase === 'function' ? options.onPhase : () => {}
      const onFrost = typeof options.onFrost === 'function' ? options.onFrost : () => {}
      const onMap = typeof options.onMap === 'function' ? options.onMap : () => {}

      function notifyFrost() {
        if (disposed) return
        try { onFrost(ud, zc, reduced, theme) } catch {}
      }

      function refreshMap() {
        if (disposed || !ctrl || typeof ctrl.Yfb !== 'function') return
        try {
          const url = ctrl.Yfb()
          if (typeof url === 'string' && url.length > 0) {
            onMap(url, Math.max(1, Math.floor(pending.width)), Math.max(1, Math.floor(pending.height) + SKY))
          }
        } catch {}
      }

      function applySize() {
        if (disposed || !ready || !ctrl) return
        const width = Math.max(1, Math.floor(pending.width))
        const height = Math.max(1, Math.floor(pending.height)) + SKY
        const radius = Math.max(0, Math.round(pending.radius))
        const key = width + 'x' + height + '@' + radius
        if (key === lastKey) return
        lastKey = key
        ctrl.setOptions({ borderRadius: radius })
        ctrl.resize(width, height, Math.min(Number(window.devicePixelRatio) || 1, 2), radius)
        if (phase !== 'hidden') {
          engine.setFreeze(ctrl, ud, zc)
          ctrl.render()
        }
        refreshMap()
        notifyFrost()
      }

      function scheduleIdle() {
        if (timer) { clearTimeout(timer); timer = 0 }
        if (disposed || !ready || !eligible || phase !== 'hidden') return
        const remaining = Math.max(0, IDLE_MS - (nowMs() - lastActivity))
        timer = setTimeout(() => {
          timer = 0
          if (disposed || !ready || !eligible || phase !== 'hidden') return
          if (nowMs() - lastActivity < IDLE_MS - 10) { scheduleIdle(); return }
          beginShow()
        }, remaining + 20)
      }

      function renderStatic() {
        if (!ready || !ctrl) return
        engine.setFreeze(ctrl, 1, 0)
        ctrl.render()
        notifyFrost()
      }

      function beginShow() {
        if (disposed || !ready || !eligible || phase !== 'hidden') return
        if (timer) { clearTimeout(timer); timer = 0 }
        phase = 'in'
        phaseStart = nowMs()
        lastFrame = phaseStart
        onPhase(true)
        if (reduced) {
          ud = 1
          zc = 0
          phase = 'visible'
          renderStatic()
          return
        }
        if (!raf) raf = requestAnimationFrame(frame)
      }

      function finishOut() {
        if (raf) { cancelAnimationFrame(raf); raf = 0 }
        phase = 'hidden'
        ud = 0
        zc = 0
        if (ready && ctrl) {
          engine.setFreeze(ctrl, 0, 0)
          try { if (ctrl.J && typeof ctrl.J.reset === 'function') ctrl.J.reset() } catch {}
          ctrl.render()
        }
        notifyFrost()
        onPhase('hidden')
        scheduleIdle()
      }

      function frame(ts) {
        raf = 0
        if (disposed || !ready || !ctrl) return
        const t = typeof ts === 'number' ? ts : nowMs()
        const dt = Math.min(Math.max((t - lastFrame) / 1000, 0), 0.05)
        lastFrame = t

        if (phase === 'in') {
          ud = Math.min(1, Math.max(0, (t - phaseStart) / FREEZE_MS))
          if (ud >= 1) { ud = 1; phase = 'visible'; phaseStart = t }
        } else if (phase === 'out') {
          zc = Math.min(1, Math.max(0, (t - phaseStart) / THAW_MS))
          if (zc >= 1) { finishOut(); return }
        }

        engine.setFreeze(ctrl, ud, zc)
        if (!reduced) ctrl.step(dt)
        ctrl.render()
        notifyFrost()

        if (phase === 'visible' && reduced) return
        raf = requestAnimationFrame(frame)
      }

      function beginFadeOut() {
        if (phase === 'hidden' || phase === 'out') return
        phase = 'out'
        phaseStart = nowMs()
        lastFrame = phaseStart
        onPhase(false)
        if (!raf) raf = requestAnimationFrame(frame)
      }

      function poke() {
        lastActivity = nowMs()
        if (phase === 'in' || phase === 'visible') beginFadeOut()
        else if (phase === 'hidden') scheduleIdle()
      }

      function setEligible(next) {
        next = next === true
        if (eligible === next) return
        eligible = next
        lastActivity = nowMs()
        if (!eligible) {
          if (phase !== 'hidden') beginFadeOut()
          else if (timer) { clearTimeout(timer); timer = 0 }
        } else {
          scheduleIdle()
        }
      }

      function setTheme(next) {
        next = next === 'dark' ? 'dark' : 'light'
        if (theme === next) return
        theme = next
        if (ready && ctrl) {
          ctrl.setTheme(theme)
          if (phase === 'visible' && reduced) ctrl.render()
          refreshMap()
          notifyFrost()
        }
      }

      function setReduced(next) {
        next = next === true
        if (reduced === next) return
        reduced = next
        if (ready && ctrl) ctrl.setOptions({ El: reduced })
        if (reduced) {
          if (phase === 'out') { finishOut(); return }
          if (phase === 'in' || phase === 'visible') {
            if (raf) { cancelAnimationFrame(raf); raf = 0 }
            ud = 1
            zc = 0
            phase = 'visible'
            phaseStart = nowMs()
            renderStatic()
          }
          notifyFrost()
          return
        }
        if (ready && ctrl && phase === 'visible' && !raf) {
          lastFrame = nowMs()
          raf = requestAnimationFrame(frame)
        }
        notifyFrost()
      }

      function attach(nextEngine) {
        if (disposed || ready) return
        engine = nextEngine
        try {
          ctrl = new engine.Controller(canvas, {
            theme,
            borderRadius: pending.radius,
            eH: OVERHANG,
            paa: true,
            El: reduced,
            events: engine.events,
            seed: SEED,
            XB: true,
            Pea: actorCanvas || undefined,
          })
        } catch {
          ctrl = null
          return
        }
        ready = true
        applySize()
        refreshMap()
        if (eligible) scheduleIdle()
      }

      function dispose() {
        if (disposed) return
        disposed = true
        if (raf) { cancelAnimationFrame(raf); raf = 0 }
        if (timer) { clearTimeout(timer); timer = 0 }
        if (ctrl && typeof ctrl.dispose === 'function') {
          try { ctrl.dispose() } catch {}
        }
        ctrl = null
      }

      return {
        attach,
        poke,
        setEligible,
        setTheme,
        setReduced,
        refreshFrost: () => notifyFrost(),
        setSize: (width, height, radius) => {
          pending = { width, height, radius }
          applySize()
        },
        isActive: () => phase !== 'hidden',
        dispose,
      }
    }

    const selectDraft = state => state && state.draft
    const selectPhase = state => state && state.phase
    const selectHasAttachments = state => Boolean(state && Array.isArray(state.attachmentIds) && state.attachmentIds.length > 0)

    function LakeDecoration(props) {
      const rootRef = React.useRef(null)
      const canvasRef = React.useRef(null)
      const actorRef = React.useRef(null)
      const filterRef = React.useRef(null)
      const feImageRef = React.useRef(null)
      const dispRRef = React.useRef(null)
      const dispGRef = React.useRef(null)
      const dispBRef = React.useRef(null)
      const matrixRef = React.useRef(null)
      const sceneRef = React.useRef(null)
      const eligibleRef = React.useRef(true)
      const dimmedRef = React.useRef(false)
      const [filterId] = React.useState(() => 'ai-studio-lake-refract-' + (++filterSeq))

      const readOption = () => {
        try {
          return typeof props.readPlayWithContent === 'function' ? props.readPlayWithContent() === true : false
        } catch {
          return false
        }
      }
      const [playWithContent, setPlayWithContent] = React.useState(readOption)

      const readInput = typeof props.useInput === 'function' ? props.useInput : () => undefined
      const rawDraft = readInput(selectDraft)
      const draft = typeof rawDraft === 'string' ? rawDraft : ''
      const hasContent = draft.trim() !== ''
      dimmedRef.current = hasContent
      const inputPhase = readInput(selectPhase)
      const hasAttachments = readInput(selectHasAttachments) === true
      const idlePhase = inputPhase === undefined || inputPhase === 'plain' || inputPhase === 'claimed'
      const eligible = (playWithContent || draft.trim() === '') && !hasAttachments && idlePhase
      eligibleRef.current = eligible

      React.useEffect(() => {
        if (typeof props.subscribePlayWithContent !== 'function') return undefined
        return props.subscribePlayWithContent(() => setPlayWithContent(readOption()))
      }, [])

      React.useEffect(() => {
        const root = rootRef.current
        const canvas = canvasRef.current
        const actor = actorRef.current
        if (!root || !canvas || typeof window === 'undefined' || typeof document === 'undefined') return undefined

        const refractSupported = supportsSvgRefraction()

        const cardOf = () => {
          const seat = root.closest('[data-composer-seat]')
          return seat ? seat.querySelector('[data-composer-card]') : null
        }

        let hideTimer = 0
        const reducedAtMount = readReducedMotion()

        const clearBackdrop = () => {
          root.style.backdropFilter = 'none'
          root.style.webkitBackdropFilter = 'none'
        }

        const applyFrost = (ud, zc, reducedNow, themeNow) => {
          const params = frostParams(ud, zc, themeNow, reducedNow)
          if (params.active) {
            if (dispRRef.current) dispRRef.current.setAttribute('scale', String(params.drb))
            if (dispGRef.current) dispGRef.current.setAttribute('scale', String(params.Zqb))
            if (dispBRef.current) dispBRef.current.setAttribute('scale', String(params.Yqb))
            if (matrixRef.current) matrixRef.current.setAttribute('values', params.r1c)
          }
          let backdrop = 'none'
          if (params.active && !dimmedRef.current) {
            backdrop = refractSupported
              ? 'url(#' + filterId + ') blur(' + params.efa + 'px) saturate(' + params.Zzc + ')'
              : 'blur(' + (params.efa * 1.25).toFixed(2) + 'px) saturate(' + params.Zzc + ')'
          }
          root.style.backdropFilter = backdrop
          root.style.webkitBackdropFilter = backdrop
        }

        const applyVisible = state => {
          if (hideTimer) { clearTimeout(hideTimer); hideTimer = 0 }
          if (state === 'hidden') {
            root.style.display = 'none'
            root.style.opacity = '0'
            clearBackdrop()
            return
          }
          const reducedNow = reducedAtMount || readReducedMotion()
          if (state === true) {
            root.style.display = 'block'
            if (reducedNow) {
              root.style.transition = 'none'
              root.style.opacity = '1'
              return
            }
            root.style.transition = 'none'
            root.style.opacity = '0'
            void root.offsetWidth
            root.style.transition = 'opacity ' + FREEZE_MS + 'ms linear'
            root.style.opacity = '1'
            return
          }
          // fade-out starts
          if (reducedNow) {
            root.style.transition = 'none'
            root.style.opacity = '0'
          } else {
            root.style.transition = 'opacity ' + THAW_MS + 'ms linear'
            root.style.opacity = '0'
          }
          hideTimer = setTimeout(() => {
            hideTimer = 0
            root.style.display = 'none'
          }, THAW_MS + 60)
        }

        const scene = createScene(canvas, actor, {
          reduced: reducedAtMount,
          theme: readTheme(),
          onPhase: applyVisible,
          onFrost: applyFrost,
          onMap: (url, width, height) => {
            const img = feImageRef.current
            if (!img) return
            img.setAttribute('href', url)
            if (width > 0) img.setAttribute('width', String(width))
            if (height > 0) img.setAttribute('height', String(height))
          },
        })
        sceneRef.current = scene
        scene.setEligible(eligibleRef.current)

        let alive = true
        ensureEngine().then(engine => {
          if (alive) scene.attach(engine)
        }, () => {})

        const measure = () => {
          const card = cardOf()
          if (!card || !root) return
          const rect = card.getBoundingClientRect()
          const width = Math.floor(rect.width)
          const height = Math.floor(rect.height)
          if (!(width > 0) || !(height > 0)) return
          let radius = FALLBACK_RADIUS
          try {
            const raw = window.getComputedStyle(card).borderTopLeftRadius || ''
            const parsed = parseFloat(raw)
            if (Number.isFinite(parsed) && parsed >= 0) radius = parsed
          } catch {}
          root.style.width = width + 'px'
          root.style.height = height + 'px'
          root.style.borderRadius = radius + 'px'
          if (filterRef.current) {
            filterRef.current.setAttribute('width', String(width))
            filterRef.current.setAttribute('height', String(height))
          }
          if (feImageRef.current) {
            feImageRef.current.setAttribute('width', String(width))
            feImageRef.current.setAttribute('height', String(height))
          }
          scene.setSize(width, height, radius)
        }
        measure()

        let sizeObserver = null
        const card = cardOf()
        if (typeof ResizeObserver === 'function' && card) {
          sizeObserver = new ResizeObserver(() => measure())
          sizeObserver.observe(card)
        }
        window.addEventListener('resize', measure)

        const onActivity = event => {
          const target = event.target
          const current = cardOf()
          if (current && target && current.contains(target)) scene.poke()
        }
        const activityEvents = ['input', 'keydown', 'paste', 'drop', 'dragenter', 'compositionstart', 'pointerdown']
        for (const type of activityEvents) document.addEventListener(type, onActivity, true)

        const syncTheme = () => { scene.setTheme(readTheme()) }
        const themeObserver = typeof MutationObserver === 'function'
          ? new MutationObserver(syncTheme)
          : null
        if (themeObserver && document.body) {
          themeObserver.observe(document.body, { attributes: true, attributeFilter: ['data-ds-dark-theme', 'class', 'style'] })
        }

        let mq = null
        try {
          mq = typeof window.matchMedia === 'function' ? window.matchMedia(REDUCED_QUERY) : null
        } catch { mq = null }
        const syncReduced = () => scene.setReduced(mq ? mq.matches === true : false)
        if (mq) {
          if (typeof mq.addEventListener === 'function') mq.addEventListener('change', syncReduced)
          else if (typeof mq.addListener === 'function') mq.addListener(syncReduced)
        }

        return () => {
          alive = false
          for (const type of activityEvents) document.removeEventListener(type, onActivity, true)
          window.removeEventListener('resize', measure)
          if (hideTimer) { clearTimeout(hideTimer); hideTimer = 0 }
          if (sizeObserver) { sizeObserver.disconnect(); sizeObserver = null }
          if (themeObserver) themeObserver.disconnect()
          if (mq) {
            if (typeof mq.removeEventListener === 'function') mq.removeEventListener('change', syncReduced)
            else if (typeof mq.removeListener === 'function') mq.removeListener(syncReduced)
          }
          scene.dispose()
          sceneRef.current = null
        }
      }, [])

      React.useEffect(() => {
        const scene = sceneRef.current
        if (scene) scene.setEligible(eligible)
      }, [eligible])

      React.useEffect(() => {
        const scene = sceneRef.current
        if (scene) scene.refreshFrost()
      }, [hasContent])

      React.useEffect(() => {
        const scene = sceneRef.current
        if (scene) scene.poke()
      }, [props.sessionId])

      const lift = OVERHANG + SKY
      const canvasStyle = {
        position: 'absolute',
        left: 0,
        top: -lift + 'px',
        width: '100%',
        height: 'calc(100% + ' + lift + 'px)',
        display: 'block',
        pointerEvents: 'none',
      }

      return h('div', {
        ref: rootRef,
        'aria-hidden': 'true',
        'data-lake-decoration': '',
        style: {
          position: 'absolute',
          left: 0,
          top: 0,
          width: '0px',
          height: '0px',
          display: 'none',
          opacity: '0',
          overflow: 'visible',
          borderRadius: FALLBACK_RADIUS + 'px',
          background: 'transparent',
          pointerEvents: 'none',
        },
      }, h('svg', {
        'data-lake-defs': '',
        'aria-hidden': 'true',
        focusable: 'false',
        style: {
          position: 'absolute',
          left: 0,
          top: 0,
          width: '0px',
          height: '0px',
          overflow: 'hidden',
          pointerEvents: 'none',
        },
      }, h('defs', null, h('filter', {
        ref: filterRef,
        id: filterId,
        x: '0',
        y: '0',
        width: '0',
        height: '0',
        filterUnits: 'userSpaceOnUse',
        colorInterpolationFilters: 'sRGB',
      },
        h('feImage', {
          ref: feImageRef,
          x: '0',
          y: '0',
          width: '0',
          height: '0',
          preserveAspectRatio: 'none',
          result: 'map',
        }),
        h('feDisplacementMap', { ref: dispRRef, in: 'SourceGraphic', in2: 'map', xChannelSelector: 'R', yChannelSelector: 'G', scale: '0', result: 'dispR' }),
        h('feColorMatrix', { in: 'dispR', type: 'matrix', values: R_ONLY_MATRIX, result: 'chanR' }),
        h('feDisplacementMap', { ref: dispGRef, in: 'SourceGraphic', in2: 'map', xChannelSelector: 'R', yChannelSelector: 'G', scale: '0', result: 'dispG' }),
        h('feColorMatrix', { in: 'dispG', type: 'matrix', values: G_ONLY_MATRIX, result: 'chanG' }),
        h('feDisplacementMap', { ref: dispBRef, in: 'SourceGraphic', in2: 'map', xChannelSelector: 'R', yChannelSelector: 'G', scale: '0', result: 'dispB' }),
        h('feColorMatrix', { in: 'dispB', type: 'matrix', values: B_ONLY_MATRIX, result: 'chanB' }),
        h('feBlend', { in: 'chanR', in2: 'chanG', mode: 'screen', result: 'chanRG' }),
        h('feBlend', { in: 'chanRG', in2: 'chanB', mode: 'screen', result: 'chanRGB' }),
        h('feColorMatrix', { ref: matrixRef, in: 'chanRGB', type: 'matrix', values: IDENTITY_MATRIX }),
      ))), h('canvas', {
        ref: canvasRef,
        'data-lake-canvas': '',
        style: canvasStyle,
      }), h('canvas', {
        ref: actorRef,
        'data-lake-actor': '',
        style: canvasStyle,
      }))
    }

    const CONFIG_NS = ENTRY_ID
    const SETTINGS_SLOT = 'settings.section'
    const SETTINGS_ICON_SLOT = 'settings.section.icon'
    const SETTINGS_ID = ENTRY_ID + '.settings'

    const SETTINGS_TEXT = {
      zh: {
        sectionLabel: 'DSH 输入框冰湖动画',
        heading: 'DSH 输入框冰湖动画',
        intro: '空闲时，输入框会缓缓结冰，变成一块正在播放冰上活动的冰面；开始输入即解冻。',
        optionTitle: '输入框有内容时也播放动画',
        optionDesc: '默认关闭。开启后，即使已经输入了文字，停顿约 3 秒也会播放；有文字时不叠加磨砂折射，保证文字清晰。',
        stateOn: '已开启',
        stateOff: '已关闭',
        loading: '正在读取设置…',
        unavailable: '设置服务暂不可用',
        saving: '正在保存…',
        saveFailed: '保存失败，请重试',
      },
      en: {
        sectionLabel: 'DSH frozen lake composer',
        heading: 'DSH frozen lake composer',
        intro: 'When the composer sits idle, it slowly ices over into an animated frozen lake; typing thaws it away.',
        optionTitle: 'Play the animation even when text is present',
        optionDesc: 'Off by default. When on, the animation still plays after a ~3 second pause in a non-empty composer; the frosted-glass refraction is skipped while text is present so the text stays crisp.',
        stateOn: 'On',
        stateOff: 'Off',
        loading: 'Loading settings…',
        unavailable: 'Settings are unavailable',
        saving: 'Saving…',
        saveFailed: 'Could not save. Try again.',
      },
    }

    function settingsText() {
      try {
        const lang = (typeof navigator !== 'undefined' && navigator.language) || ''
        return /^zh/i.test(lang) ? SETTINGS_TEXT.zh : SETTINGS_TEXT.en
      } catch {
        return SETTINGS_TEXT.en
      }
    }

    function SettingsIcon(iconProps) {
      const size = iconProps && typeof iconProps.size === 'number' ? iconProps.size : 16
      return h('svg', {
        width: size,
        height: size,
        viewBox: '0 0 16 16',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.3,
        strokeLinecap: 'round',
        'aria-hidden': 'true',
        style: { display: 'block' },
      },
        h('path', { d: 'M8 1.8v12.4M1.8 8h12.4M3.6 3.6l8.8 8.8M12.4 3.6l-8.8 8.8' }),
        h('circle', { cx: 8, cy: 8, r: 1.5, fill: 'currentColor', stroke: 'none' }))
    }

    function LakeSettings(props) {
      const [state, setState] = React.useState(() => props.readConfigState())
      const [pending, setPending] = React.useState(false)
      const [failed, setFailed] = React.useState(false)

      React.useEffect(() => {
        setState(props.readConfigState())
        return props.subscribeConfig(() => setState(props.readConfigState()))
      }, [])

      const text = settingsText()
      const checked = state.value === true
      const ready = state.status === 'ready'
      const disabled = pending || !ready || !state.writable

      const toggle = () => {
        if (disabled) return
        setPending(true)
        setFailed(false)
        Promise.resolve(props.setPlayWithContent(!checked)).then((ok) => {
          setPending(false)
          if (ok) {
            setState(props.readConfigState())
          } else {
            setFailed(true)
          }
        }, () => {
          setPending(false)
          setFailed(true)
        })
      }

      const status = pending ? text.saving
        : failed ? text.saveFailed
          : !ready ? (state.status === 'loading' ? text.loading : text.unavailable)
            : checked ? text.stateOn : text.stateOff

      const label = {
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: '16px',
        padding: '12px 14px',
        borderRadius: '10px',
        border: '1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.28))',
        background: 'var(--dsw-alias-bg-module-platform, transparent)',
      }
      const switchTrack = {
        position: 'relative',
        flex: 'none',
        width: '36px',
        height: '20px',
        padding: 0,
        border: 'none',
        borderRadius: '10px',
        cursor: disabled ? 'default' : 'pointer',
        background: checked
          ? 'var(--dsw-alias-state-business-primary, #4d8dff)'
          : 'var(--dsw-alias-border-l2, rgba(128,128,128,0.4))',
        transition: 'background 150ms ease',
        opacity: disabled ? 0.55 : 1,
      }
      const switchThumb = {
        position: 'absolute',
        top: '2px',
        left: '2px',
        width: '16px',
        height: '16px',
        borderRadius: '50%',
        background: '#ffffff',
        boxShadow: '0 1px 2px rgba(0,0,0,0.24)',
        transform: checked ? 'translateX(16px)' : 'translateX(0)',
        transition: 'transform 150ms ease',
      }

      return h('section', {
        style: {
          display: 'flex',
          flexDirection: 'column',
          gap: '12px',
          maxWidth: '720px',
          color: 'var(--dsw-alias-label-primary, inherit)',
        },
      },
        h('div', null,
          h('h2', {
            style: { margin: 0, fontSize: '16px', lineHeight: '24px', fontWeight: 600 },
          }, text.heading),
          h('p', {
            style: {
              margin: '6px 0 0',
              fontSize: '13px',
              lineHeight: '20px',
              color: 'var(--dsw-alias-label-secondary, inherit)',
            },
          }, text.intro)),
        h('div', { style: label },
          h('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px', minWidth: 0 } },
            h('span', { style: { fontSize: '13px', fontWeight: 500 } }, text.optionTitle),
            h('span', {
              style: {
                fontSize: '12px',
                lineHeight: '18px',
                color: failed
                  ? 'var(--dsw-alias-state-warn-primary, inherit)'
                  : 'var(--dsw-alias-label-secondary, inherit)',
              },
            }, text.optionDesc),
            h('span', {
              style: {
                marginTop: '4px',
                fontSize: '12px',
                color: 'var(--dsw-alias-label-dimmed, var(--dsw-alias-label-secondary, inherit))',
              },
            }, status)),
          h('button', {
            type: 'button',
            role: 'switch',
            'aria-checked': checked ? 'true' : 'false',
            'aria-label': text.optionTitle,
            disabled,
            onClick: toggle,
            style: switchTrack,
          }, h('span', { style: switchThumb }))))
    }


    return {
      inject: ['slots', 'configForms'],
      apply(ctx) {
        const listeners = new Set()
        let form = null
        try {
          const service = typeof ctx.get === 'function' ? ctx.get('configForms') : undefined
          if (service && typeof service.get === 'function') form = service.get(CONFIG_NS)
        } catch {
          form = null
        }
        if (form) {
          ctx.effect(() => {
            const off = form.subscribe(() => {
              for (const listener of Array.from(listeners)) {
                try { listener() } catch {}
              }
            })
            return () => { off(); listeners.clear() }
          })
        }
        const readPlayWithContent = () => {
          if (!form) return false
          try {
            const snapshot = form.getSnapshot()
            const value = snapshot && snapshot.value
            return Boolean(value && value.playWithContent === true)
          } catch {
            return false
          }
        }
        const subscribePlayWithContent = (listener) => {
          listeners.add(listener)
          return () => { listeners.delete(listener) }
        }
        const readConfigState = () => {
          if (!form) return { status: 'unavailable', value: false, writable: false }
          try {
            const snapshot = form.getSnapshot()
            const value = snapshot && snapshot.value
            return {
              status: snapshot && snapshot.status ? snapshot.status : 'unavailable',
              value: Boolean(value && value.playWithContent === true),
              writable: Boolean(snapshot && snapshot.writable === true),
            }
          } catch {
            return { status: 'unavailable', value: false, writable: false }
          }
        }
        const setPlayWithContent = (next) => {
          if (!form) return Promise.resolve(false)
          try {
            const snapshot = form.getSnapshot()
            const ops = next
              ? [{ op: 'set', path: ['playWithContent'], value: true }]
              : [{ op: 'unset', path: ['playWithContent'] }]
            return Promise.resolve(form.mutate(ops, snapshot && snapshot.revision)).then((ok) => ok === true, () => false)
          } catch {
            return Promise.resolve(false)
          }
        }
        ctx.slots.inject(SLOT, () => ctx.slots.register({
          name: SLOT,
          id: ENTRY_ID,
          order: 5,
          inject: () => ({ readPlayWithContent, subscribePlayWithContent }),
        }, LakeDecoration))
        ctx.slots.inject(SETTINGS_SLOT, () => {
          try {
            return ctx.slots.register({
              name: SETTINGS_SLOT,
              id: SETTINGS_ID,
              order: 60,
              label: () => settingsText().sectionLabel,
              inject: () => ({
                readConfigState,
                subscribeConfig: subscribePlayWithContent,
                setPlayWithContent,
              }),
            }, LakeSettings)
          } catch (err) {
            try { console.error('[ai-studio-lake-decoration] settings section registration failed', err) } catch {}
            return undefined
          }
        })
        ctx.slots.inject(SETTINGS_ICON_SLOT, () => {
          try {
            return ctx.slots.register({
              name: SETTINGS_ICON_SLOT,
              id: SETTINGS_ID,
              order: 60,
            }, SettingsIcon)
          } catch (err) {
            try { console.error('[ai-studio-lake-decoration] settings icon registration failed', err) } catch {}
            return undefined
          }
        })
      },
    }
  },
});
