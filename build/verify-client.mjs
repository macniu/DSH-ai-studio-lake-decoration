#!/usr/bin/env node
/**
 * verify-client.mjs — 无浏览器环境下校验 @local/ai-studio-lake-decoration 的 plugin/client.js
 *
 * 用法：
 *   node build/verify-client.mjs
 *   node build/verify-client.mjs --client /path/to/client.js --lake /path/to/lake.js
 *
 * 覆盖：
 *   A. 静态与模块注册（vm 沙箱加载 client.js，断言 __ModuleLoader__.load / id / factory 返回）
 *   B. apply / 槽位注册（fake ctx，断言 conversation.input.overlay / id / order=5 / Component）
 *   C. 引擎加载（lake.js 沙箱自检）+ 状态机行为（极简 React hooks 运行时驱动组件，
 *      虚拟时钟 + rAF + DOM 事件：空闲 3s 前 UD=0 且无可视帧；3s 后 UD 渐显至 ~1；
 *      输入事件后 ZC 渐隐；结束后重置隐藏；卸载清理）
 *   D. PASS / FAIL / SKIP 列表；任一 FAIL 时 process.exitCode = 1
 *
 * 退出码：0 全部 PASS 或仅 SKIP；1 存在 FAIL（含 client.js 尚未生成）。
 */
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..')

function argValue(name) {
  const i = process.argv.indexOf(name)
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : undefined
}

const CLIENT_PATH = path.resolve(
  argValue('--client') ?? path.join(ROOT, 'plugin', 'client.js'),
)
const DEFAULT_LAKE = fs.existsSync(path.join(ROOT, 'plugin', 'lake.js'))
  ? path.join(ROOT, 'plugin', 'lake.js')
  : path.join(ROOT, 'build', 'frozen-lake.js')
const LAKE_PATH = path.resolve(argValue('--lake') ?? DEFAULT_LAKE)

const EXPECTED_ID = '@local/ai-studio-lake-decoration'
const SLOT_NAME = 'conversation.input.overlay'
const EXPECTED_ORDER = 5

// 预期时间常量（毫秒）
const IDLE_MS = 3000 // 空闲多久后开始渐显
const FREEZE_MS = 3000 // 渐显（UD 0→1，慢速结冰）
const FADE_MS = 800 // 渐隐（ZC 0→1）
const OVERHANG = 56 // canvas 向上超出的像素
const FALLBACK_RADIUS = 16

// ---------------------------------------------------------------------------
// 结果记录
// ---------------------------------------------------------------------------
const results = []
let failCount = 0
let passCount = 0
let skipCount = 0

function section(title) {
  results.push({ kind: 'section', title })
  console.log(`\n== ${title} ==`)
}
function pass(name, detail = '') {
  passCount++
  results.push({ kind: 'PASS', name, detail })
  console.log(`PASS  ${name}${detail ? ` — ${detail}` : ''}`)
}
function fail(name, detail = '') {
  failCount++
  results.push({ kind: 'FAIL', name, detail })
  console.log(`FAIL  ${name}${detail ? ` — ${detail}` : ''}`)
}
function skip(name, reason = '') {
  skipCount++
  results.push({ kind: 'SKIP', name, reason })
  console.log(`SKIP  ${name}${reason ? ` — ${reason}` : ''}`)
}
function note(msg) {
  console.log(`      · ${msg}`)
}

// ---------------------------------------------------------------------------
// 虚拟时钟 + rAF / 定时器调度
// ---------------------------------------------------------------------------
const clock = { now: 1000 }

function createScheduler() {
  const raf = new Map()
  const timers = new Map()
  const diagnostics = { rafErrors: [], timerErrors: [], declaredErrors: [] }
  let nextId = 1

  function recordError(kind, err) {
    const bucket =
      kind === 'rAF' ? diagnostics.rafErrors : kind === 'timer' ? diagnostics.timerErrors : diagnostics.declaredErrors
    if (bucket.length < 5) {
      bucket.push({ t: clock.now, kind, message: err && err.message ? err.message : String(err), stack: err && err.stack ? String(err.stack).split('\n').slice(0, 4).join('\n') : '' })
    }
  }

  function requestAnimationFrame(cb) {
    if (typeof cb !== 'function') return 0
    const id = nextId++
    raf.set(id, cb)
    return id
  }
  function cancelAnimationFrame(id) {
    raf.delete(id)
  }
  function setTimeoutStub(fn, delay = 0, ...args) {
    if (typeof fn !== 'function') return 0
    const id = nextId++
    const ms = Math.max(0, Number(delay) || 0)
    timers.set(id, { fn, args, due: clock.now + ms, interval: null })
    return id
  }
  function setIntervalStub(fn, delay = 0, ...args) {
    if (typeof fn !== 'function') return 0
    const id = nextId++
    const ms = Math.max(1, Number(delay) || 0)
    timers.set(id, { fn, args, due: clock.now + ms, interval: ms })
    return id
  }
  function clearTimer(id) {
    timers.delete(id)
  }

  function runTimers() {
    let n = 0
    for (;;) {
      if (n >= 500) {
        recordError('timer', new Error('单帧定时器执行超过 500 个，已截断（可能是 setTimeout(0) 递归）'))
        break
      }
      let nextIdKey = null
      let next = null
      for (const [id, t] of timers) {
        if (t.due <= clock.now + 1e-9 && (next === null || t.due < next.due || (t.due === next.due && id < nextIdKey))) {
          next = t
          nextIdKey = id
        }
      }
      if (next === null) break
      if (next.interval) next.due = clock.now + next.interval
      else timers.delete(nextIdKey)
      n++
      try {
        next.fn(...next.args)
      } catch (err) {
        recordError('timer', err)
      }
    }
  }

  function runRaf() {
    const due = [...raf.entries()]
    raf.clear()
    for (const [, cb] of due) {
      try {
        cb(clock.now)
      } catch (err) {
        recordError('rAF', err)
      }
    }
  }

  return {
    requestAnimationFrame,
    cancelAnimationFrame,
    setTimeout: setTimeoutStub,
    setInterval: setIntervalStub,
    clearTimeout: clearTimer,
    clearInterval: clearTimer,
    runTimers,
    runRaf,
    diagnostics,
    recordError,
    get rafPending() {
      return raf.size
    },
    get timerPending() {
      return timers.size
    },
  }
}

// ---------------------------------------------------------------------------
// 极简 DOM 桩件
// ---------------------------------------------------------------------------
function createDom(clock, scheduler, fetchLog) {
  const selectorCache = new Map()
  const resizeObservers = new Set()
  const mutationObservers = new Set()
  let documentStub = null

  function makeEvent(type, extra = {}) {
    const ev = {
      type,
      target: null,
      currentTarget: null,
      defaultPrevented: false,
      propagationStopped: false,
      timeStamp: clock.now,
      preventDefault() {
        this.defaultPrevented = true
      },
      stopPropagation() {
        this.propagationStopped = true
      },
      stopImmediatePropagation() {
        this.propagationStopped = true
      },
      persist() {},
      ...extra,
    }
    return ev
  }

  function makeStyle() {
    return {
      setProperty(k, v) {
        this[k] = v
      },
      removeProperty(k) {
        delete this[k]
      },
      getPropertyValue(k) {
        const v = this[k]
        return v === undefined ? '' : String(v)
      },
    }
  }

  function attachEventTarget(obj) {
    const listeners = new Map()
    const captureTypes = new Set()
    Object.defineProperty(obj, '__listeners', { value: listeners, enumerable: false })
    Object.defineProperty(obj, '__captureTypes', { value: captureTypes, enumerable: false })
    obj.addEventListener = function (type, fn, opts) {
      if (typeof fn !== 'function') {
        if (fn && typeof fn.handleEvent === 'function') fn = fn.handleEvent.bind(fn)
        else return
      }
      let set = listeners.get(type)
      if (!set) listeners.set(type, (set = new Set()))
      set.add(fn)
      if (opts === true || (opts && typeof opts === 'object' && opts.capture === true)) captureTypes.add(type)
    }
    obj.removeEventListener = function (type, fn, opts) {
      const set = listeners.get(type)
      if (set) set.delete(fn)
      if (!set || set.size === 0) captureTypes.delete(type)
    }
    obj.dispatchEvent = function (ev) {
      if (!ev || typeof ev !== 'object') ev = makeEvent(String(ev))
      if (ev.target === null || ev.target === undefined) ev.target = obj
      ev.currentTarget = obj
      const type = ev.type
      const set = listeners.get(type)
      if (set) {
        for (const fn of [...set]) {
          try {
            fn.call(obj, ev)
          } catch (err) {
            scheduler.recordError('event', err)
          }
        }
      }
      const reactHandlers = obj._reactHandlers
      if (reactHandlers && typeof reactHandlers[type] === 'function') {
        try {
          reactHandlers[type].call(obj, ev)
        } catch (err) {
          scheduler.recordError('event', err)
        }
      }
      const inline = obj['on' + type]
      if (typeof inline === 'function' && inline !== reactHandlers?.[type]) {
        try {
          inline.call(obj, ev)
        } catch (err) {
          scheduler.recordError('event', err)
        }
      }
      return !ev.defaultPrevented
    }
    return obj
  }

  function scheduleScriptLoad(node) {
    if (!node || node.tagName !== 'SCRIPT' || !node.src) return
    queueMicrotask(() => {
      try {
        if (typeof node.onload === 'function') node.onload(makeEvent('load', { target: node }))
      } catch (err) {
        scheduler.recordError('script', err)
      }
    })
  }

  let seatEl = null
  let cardEl = null
  let inputEl = null

  function createElementStub(tag) {
    const el = {
      tagName: String(tag).toUpperCase(),
      nodeName: String(tag).toUpperCase(),
      nodeType: 1,
      style: makeStyle(),
      dataset: {},
      attributes: {},
      children: [],
      childNodes: [],
      parentNode: null,
      parentElement: null,
      innerHTML: '',
      textContent: '',
      value: '',
      checked: false,
      disabled: false,
      hidden: false,
      tabIndex: 0,
      scrollTop: 0,
      __rect: { width: 800, height: 120 },
      classList: {
        add() {},
        remove() {},
        toggle() {},
        contains() {
          return false
        },
        replace() {},
      },
      setAttribute(k, v) {
        this.attributes[k] = String(v)
        if (k === 'class') this.className = String(v)
        if (k.startsWith('data-')) {
          const name = k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())
          this.dataset[name] = String(v)
        }
      },
      getAttribute(k) {
        return k in this.attributes ? this.attributes[k] : null
      },
      hasAttribute(k) {
        return k in this.attributes
      },
      removeAttribute(k) {
        delete this.attributes[k]
      },
      appendChild(c) {
        if (c) {
          this.children.push(c)
          if (typeof c === 'object') {
            c.parentNode = this
            c.parentElement = this
          }
          scheduleScriptLoad(c)
        }
        return c
      },
      removeChild(c) {
        const i = this.children.indexOf(c)
        if (i >= 0) this.children.splice(i, 1)
        if (c) c.parentNode = null
        return c
      },
      insertBefore(c, ref) {
        this.children.push(c)
        if (c && typeof c === 'object') c.parentNode = this
        scheduleScriptLoad(c)
        return c
      },
      append(...nodes) {
        for (const c of nodes) {
          if (typeof c === 'string') this.children.push({ nodeType: 3, textContent: c })
          else this.appendChild(c)
        }
      },
      prepend(...nodes) {
        this.append(...nodes)
      },
      replaceChildren(...nodes) {
        this.children = []
        this.append(...nodes)
      },
      remove() {
        if (this.parentNode && Array.isArray(this.parentNode.children)) {
          const i = this.parentNode.children.indexOf(this)
          if (i >= 0) this.parentNode.children.splice(i, 1)
        }
      },
      contains(n) {
        if (n === this) return true
        if (this === cardEl) return n === inputEl || n === cardEl || !!(n && n.__inComposer)
        if (this === seatEl) return n === cardEl || n === seatEl || n === inputEl || !!(n && n.__inComposer)
        if (this === documentStub) return true
        return !!(this.__inComposer && n && n.__inComposer)
      },
      querySelector(sel) {
        return documentStub.querySelector(sel)
      },
      querySelectorAll(sel) {
        return documentStub.querySelectorAll(sel)
      },
      getBoundingClientRect() {
        const w = this.__rect.width
        const h = this.__rect.height
        return {
          x: 0,
          y: 0,
          width: w,
          height: h,
          top: 0,
          left: 0,
          right: w,
          bottom: h,
          toJSON() {
            return { x: 0, y: 0, width: w, height: h, top: 0, left: 0, right: w, bottom: h }
          },
        }
      },
      getClientRects() {
        return [this.getBoundingClientRect()]
      },
      focus() {
        if (documentStub) documentStub.activeElement = this
      },
      blur() {},
      click() {
        this.dispatchEvent(makeEvent('click', { target: this }))
      },
      scrollIntoView() {},
      closest(sel) {
        const q = String(sel || '')
        if (/data-composer-seat/.test(q)) return seatEl
        if (/data-composer-card/.test(q)) return cardEl
        if (/data-composer-dock/.test(q)) return documentStub ? documentStub.querySelector('[data-composer-dock]') : null
        return null
      },
      matches(sel) {
        return documentStub && this === documentStub.querySelector(sel)
      },
      animate() {
        return { cancel() {}, finish() {}, finished: Promise.resolve() }
      },
      getContext() {
        return null
      },
      toDataURL() {
        return 'data:image/png;base64,'
      },
    }
    Object.defineProperties(el, {
      clientWidth: {
        get() {
          return this.__rect.width
        },
        set(v) {
          this.__rect.width = Number(v) || 0
        },
      },
      clientHeight: {
        get() {
          return this.__rect.height
        },
        set(v) {
          this.__rect.height = Number(v) || 0
        },
      },
      offsetWidth: {
        get() {
          return this.__rect.width
        },
      },
      offsetHeight: {
        get() {
          return this.__rect.height
        },
      },
      scrollWidth: {
        get() {
          return this.__rect.width
        },
      },
      scrollHeight: {
        get() {
          return this.__rect.height
        },
      },
    })
    return attachEventTarget(el)
  }

  function createCtx2D(canvas) {
    const store = {
      fillStyle: '#000',
      strokeStyle: '#000',
      globalAlpha: 1,
      globalCompositeOperation: 'source-over',
      lineWidth: 1,
      lineCap: 'butt',
      lineJoin: 'miter',
      font: '10px sans-serif',
      textAlign: 'left',
      textBaseline: 'alphabetic',
      shadowBlur: 0,
      shadowColor: 'transparent',
      shadowOffsetX: 0,
      shadowOffsetY: 0,
      miterLimit: 10,
      imageSmoothingEnabled: true,
      filter: 'none',
      lineDashOffset: 0,
    }
    const special = {
      canvas,
      createLinearGradient: () => ({ addColorStop() {} }),
      createRadialGradient: () => ({ addColorStop() {} }),
      createConicGradient: () => ({ addColorStop() {} }),
      createPattern: () => ({}),
      createImageData: (w, h) => ({
        width: Math.max(1, w | 0),
        height: Math.max(1, h | 0),
        data: new Uint8ClampedArray(Math.max(1, (w | 0) * (h | 0) * 4)),
      }),
      getImageData: (x, y, w, h) => ({
        width: Math.max(1, w | 0),
        height: Math.max(1, h | 0),
        data: new Uint8ClampedArray(Math.max(1, (w | 0) * (h | 0) * 4)),
      }),
      measureText: () => ({
        width: 10,
        actualBoundingBoxAscent: 8,
        actualBoundingBoxDescent: 2,
        actualBoundingBoxLeft: 0,
        actualBoundingBoxRight: 10,
        fontBoundingBoxAscent: 8,
        fontBoundingBoxDescent: 2,
      }),
      getTransform: () => ({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }),
      isPointInPath: () => false,
      isPointInStroke: () => false,
      getLineDash: () => [],
    }
    return new Proxy(store, {
      get(target, prop) {
        if (prop in special) return special[prop]
        if (prop in target) return target[prop]
        if (prop === 'then' || typeof prop === 'symbol') return undefined
        return () => {}
      },
      set(target, prop, value) {
        target[prop] = value
        return true
      },
      has() {
        return true
      },
    })
  }

  function createCanvasStub() {
    const c = createElementStub('canvas')
    c.width = 300
    c.height = 150
    let ctx = null
    c.getContext = (type) => {
      if (type !== '2d') return null
      if (!ctx) ctx = createCtx2D(c)
      return ctx
    }
    c.toDataURL = () => 'data:image/png;base64,'
    c.toBlob = (fn) => {
      if (typeof fn === 'function') setTimeout(() => fn(null), 0)
    }
    return c
  }

  function selectorElement(sel) {
    if (selectorCache.has(sel)) return selectorCache.get(sel)
    if (/\[data-composer-input\]/.test(sel)) return inputEl
    if (/\[data-composer-card\]/.test(sel)) return cardEl
    if (/\[data-composer-seat\]/.test(sel)) return seatEl
    let el
    if (/canvas/i.test(sel)) el = createCanvasStub()
    else if (/(input|textarea|editable)/i.test(sel)) {
      el = createElementStub('textarea')
      el.tagName = 'TEXTAREA'
      el.nodeName = 'TEXTAREA'
    } else el = createElementStub('div')
    const m = /\[data-([a-z0-9-]+)/i.exec(sel)
    if (m) el.setAttribute('data-' + m[1], '')
    if (/composer|input|textarea|editable/i.test(sel)) el.__inComposer = true
    el.__selector = sel
    selectorCache.set(sel, el)
    return el
  }

  // 先在 selectorCache 外创建 composer 三件套，保证任何查询都拿到同一批对象
  cardEl = (() => {
    const c = createElementStub('div')
    c.setAttribute('data-composer-card', '')
    c.__inComposer = true
    return c
  })()
  seatEl = (() => {
    const c = createElementStub('div')
    c.setAttribute('data-composer-seat', '')
    c.__inComposer = true
    c.querySelector = (sel) => (/data-composer-card/.test(String(sel)) ? cardEl : documentStub.querySelector(sel))
    return c
  })()
  inputEl = (() => {
    const c = createElementStub('textarea')
    c.tagName = 'TEXTAREA'
    c.nodeName = 'TEXTAREA'
    c.setAttribute('data-composer-input', '')
    c.__inComposer = true
    return c
  })()
  selectorCache.set('[data-composer-card]', cardEl)
  selectorCache.set('[data-composer-seat]', seatEl)
  selectorCache.set('[data-composer-input]', inputEl)

  documentStub = attachEventTarget({
    nodeType: 9,
    visibilityState: 'visible',
    hidden: false,
    readyState: 'complete',
    head: createElementStub('head'),
    body: createElementStub('body'),
    documentElement: createElementStub('html'),
    currentScript: {
      src: 'http://127.0.0.1:58351/plugins/ai-studio-lake-decoration/client.js',
      tagName: 'SCRIPT',
    },
    baseURI: 'http://127.0.0.1:58351/',
    URL: 'http://127.0.0.1:58351/',
    activeElement: null,
    createElement(tag) {
      const t = String(tag).toLowerCase()
      return t === 'canvas' ? createCanvasStub() : createElementStub(t)
    },
    createElementNS(ns, tag) {
      return this.createElement(tag)
    },
    createTextNode(text) {
      return { nodeType: 3, textContent: String(text) }
    },
    createDocumentFragment() {
      return createElementStub('fragment')
    },
    querySelector(sel) {
      return selectorElement(String(sel))
    },
    querySelectorAll(sel) {
      return [selectorElement(String(sel))]
    },
    getElementById(id) {
      return selectorElement('#' + id)
    },
    getElementsByTagName(tag) {
      return [selectorElement(tag)]
    },
    getElementsByClassName(cls) {
      return [selectorElement('.' + cls)]
    },
    hasFocus() {
      return true
    },
  })
  documentStub.activeElement = selectorElement('[data-composer-input]')
  documentStub.documentElement.appendChild(documentStub.head)
  documentStub.documentElement.appendChild(documentStub.body)
  documentStub.head.parentNode = documentStub
  documentStub.body.parentNode = documentStub

  let computedBorderRadiusOverride = null
  function getComputedStyle(el) {
    const style = (el && el.style) || {}
    const defaults = {
      borderRadius: '24px',
      borderTopLeftRadius: '16px',
      width: `${el?.__rect?.width ?? 800}px`,
      height: `${el?.__rect?.height ?? 120}px`,
      display: 'block',
      position: 'static',
      overflow: 'visible',
      opacity: '1',
      backgroundColor: 'transparent',
      color: 'inherit',
      fontSize: '14px',
      transform: 'none',
    }
    return new Proxy(
      { ...defaults },
      {
        get(target, prop) {
          if (prop === 'getPropertyValue') {
            return (k) => (k === 'border-top-left-radius' && computedBorderRadiusOverride !== null ? computedBorderRadiusOverride : style[k] ?? target[k] ?? '')
          }
          if (prop === 'borderTopLeftRadius' && computedBorderRadiusOverride !== null) return computedBorderRadiusOverride
          if (prop in style) return style[prop]
          if (prop in target) return target[prop]
          return ''
        },
      },
    )
  }

  let resizeCount = 0
  class ResizeObserverStub {
    constructor(cb) {
      this.__cb = cb
      this.__targets = []
      resizeObservers.add(this)
    }
    observe(target) {
      if (!this.__targets.includes(target)) this.__targets.push(target)
    }
    unobserve(target) {
      const i = this.__targets.indexOf(target)
      if (i >= 0) this.__targets.splice(i, 1)
    }
    disconnect() {
      resizeObservers.delete(this)
      this.__targets = []
    }
  }
  class IntersectionObserverStub {
    constructor(cb) {
      this.__cb = cb
      this.__targets = []
    }
    observe(target) {
      if (!this.__targets.includes(target)) this.__targets.push(target)
    }
    unobserve() {}
    disconnect() {
      this.__targets = []
    }
    takeRecords() {
      return []
    }
  }
  class MutationObserverStub {
    constructor(cb) {
      this.__cb = cb
      this.__targets = []
      mutationObservers.add(this)
    }
    observe(target, options) {
      this.__targets.push({ target, options: options || {} })
    }
    disconnect() {
      mutationObservers.delete(this)
      this.__targets = []
    }
    takeRecords() {
      return []
    }
  }

  function triggerResize(w = 800, h = 120, staggerFrames = 2) {
    for (const el of selectorCache.values()) el.__rect = { width: w, height: h }
    if (staggerFrames <= 0) {
      resizeCount++
      for (const obs of [...resizeObservers]) {
        const entries = (obs.__targets.length ? obs.__targets : [documentStub.body]).map((target) => ({
          target,
          contentRect: { x: 0, y: 0, top: 0, left: 0, width: w, height: h, right: w, bottom: h },
          borderBoxSize: [{ inlineSize: w, blockSize: h }],
          contentBoxSize: [{ inlineSize: w, blockSize: h }],
          devicePixelContentBoxSize: [{ inlineSize: w, blockSize: h }],
        }))
        try {
          obs.__cb(entries, obs)
        } catch (err) {
          scheduler.recordError('resize', err)
        }
      }
    }
  }

  function notifyResizeObservers() {
    resizeCount++
    for (const obs of [...resizeObservers]) {
      const entries = (obs.__targets.length ? obs.__targets : [documentStub.body]).map((target) => {
        const r = target.getBoundingClientRect()
        return {
          target,
          contentRect: { x: 0, y: 0, top: 0, left: 0, width: r.width, height: r.height, right: r.width, bottom: r.height },
          borderBoxSize: [{ inlineSize: r.width, blockSize: r.height }],
          contentBoxSize: [{ inlineSize: r.width, blockSize: r.height }],
          devicePixelContentBoxSize: [{ inlineSize: r.width, blockSize: r.height }],
        }
      })
      try {
        obs.__cb(entries, obs)
      } catch (err) {
        scheduler.recordError('resize', err)
      }
    }
  }

  function notifyMutationObservers(target, attributeName) {
    for (const obs of [...mutationObservers]) {
      const matched = obs.__targets.some(({ target: t, options }) => {
        if (t !== target) return false
        if (options.attributes !== true) return false
        if (Array.isArray(options.attributeFilter) && options.attributeFilter.length && attributeName) {
          return options.attributeFilter.includes(attributeName)
        }
        return true
      })
      if (!matched) continue
      try {
        obs.__cb([{ type: 'attributes', target, attributeName, oldValue: null }], obs)
      } catch (err) {
        scheduler.recordError('mutation', err)
      }
    }
  }

  return {
    document: documentStub,
    getComputedStyle,
    ResizeObserver: ResizeObserverStub,
    IntersectionObserver: IntersectionObserverStub,
    MutationObserver: MutationObserverStub,
    makeEvent,
    triggerResize,
    notifyResizeObservers,
    notifyMutationObservers,
    attachEventTarget,
    selectorCache,
    resizeObservers,
    mutationObservers,
    windowRef: null,
    seatEl,
    cardEl,
    inputEl,
    setComputedBorderRadius(raw) {
      computedBorderRadiusOverride = raw === null || raw === undefined ? null : String(raw)
    },
    get resizeCount() {
      return resizeCount
    },
  }
}

// ---------------------------------------------------------------------------
// 极简 React hooks 运行时
// ---------------------------------------------------------------------------
// React 会把这些标签的 props 作为 DOM 属性写入（含 in/in2/values/scale 等 SVG 属性名）
const SVG_TAGS = new Set(['svg', 'defs', 'filter', 'feimage', 'fedisplacementmap', 'fecolormatrix', 'feblend', 'fecomposite', 'fegaussianblur', 'femerge', 'femergenode'])

function createMiniReact(bridge) {
  const FRAGMENT = Symbol.for('dsh.verify.react.fragment')
  const MEMO = Symbol.for('dsh.verify.react.memo')
  const FORWARD_REF = Symbol.for('dsh.verify.react.forwardRef')
  const PORTAL = Symbol.for('dsh.verify.react.portal')
  const CONTEXT = Symbol.for('dsh.verify.react.context')
  const PROVIDER = Symbol.for('dsh.verify.react.provider')

  const errors = []
  let root = null
  let currentInst = null
  let hookIndex = 0
  let renderLoopHit = false
  const pendingEffects = []
  let idCounter = 0

  function record(err) {
    if (errors.length < 10) errors.push(err)
  }
  function createElement(type, props, ...children) {
    const p = { ...(props || {}) }
    if (children.length === 1) p.children = children[0]
    else if (children.length > 1) p.children = children
    return { __el: true, type, props: p, key: p.key ?? null }
  }
  function markDirty() {
    if (root) root.dirty = true
  }
  function sameDeps(a, b) {
    if (a === undefined || b === undefined) return false
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
    for (let i = 0; i < a.length; i++) if (!Object.is(a[i], b[i])) return false
    return true
  }
  function nextHook(create) {
    const inst = currentInst
    if (!inst) throw new Error('hook 在组件渲染之外被调用')
    const i = hookIndex++
    if (i >= inst.hooks.length) inst.hooks[i] = create()
    return inst.hooks[i]
  }

  function useRef(initial) {
    return nextHook(() => ({ current: initial }))
  }
  function useState(initial) {
    const h = nextHook(() => {
      const hook = { value: undefined, setter: null }
      hook.value = typeof initial === 'function' ? initial() : initial
      hook.setter = (action) => {
        const next = typeof action === 'function' ? action(hook.value) : action
        if (!Object.is(next, hook.value)) {
          hook.value = next
          markDirty()
        }
      }
      return hook
    })
    return [h.value, h.setter]
  }
  function useReducer(reducer, initialArg, init) {
    const h = nextHook(() => {
      const hook = { state: undefined, dispatch: null }
      hook.state = init ? init(initialArg) : initialArg
      hook.dispatch = (action) => {
        const next = reducer(hook.state, action)
        if (!Object.is(next, hook.state)) {
          hook.state = next
          markDirty()
        }
      }
      return hook
    })
    return [h.state, h.dispatch]
  }
  function useEffectImpl(effect, deps, layout) {
    const h = nextHook(() => ({ deps: undefined, mounted: false, fn: null, cleanup: undefined, layout }))
    const changed = !h.mounted || deps === undefined || !sameDeps(h.deps, deps)
    h.mounted = true
    h.fn = effect
    h.layout = layout
    if (changed) {
      h.deps = deps
      pendingEffects.push({ inst: currentInst, hook: h })
    }
  }
  function useEffect(effect, deps) {
    useEffectImpl(effect, deps, false)
  }
  function useLayoutEffect(effect, deps) {
    useEffectImpl(effect, deps, true)
  }
  function useMemo(factory, deps) {
    const h = nextHook(() => ({ mounted: false, deps: undefined, value: undefined }))
    if (!h.mounted || deps === undefined || !sameDeps(h.deps, deps)) {
      h.value = factory()
      h.deps = deps
      h.mounted = true
    }
    return h.value
  }
  function useCallback(fn, deps) {
    return useMemo(() => fn, deps)
  }
  function useSyncExternalStore(subscribe, getSnapshot) {
    const h = nextHook(() => ({ mounted: false, snapshot: undefined }))
    if (!h.mounted) {
      h.mounted = true
      try {
        h.snapshot = getSnapshot()
      } catch (err) {
        record(err)
      }
    } else {
      let snap
      try {
        snap = getSnapshot()
      } catch (err) {
        record(err)
      }
      if (!Object.is(snap, h.snapshot)) {
        h.snapshot = snap
        markDirty()
      }
    }
    const e = nextHook(() => ({ mounted: false, subscribe: null, fn: null, cleanup: undefined, layout: false }))
    if (!e.mounted || !Object.is(e.subscribe, subscribe)) {
      e.mounted = true
      e.subscribe = subscribe
      e.fn = () => {
        if (typeof subscribe !== 'function') return undefined
        return subscribe(() => {
          try {
            h.snapshot = getSnapshot()
          } catch (err) {
            record(err)
          }
          markDirty()
        })
      }
      pendingEffects.push({ inst: currentInst, hook: e })
    }
    return h.snapshot
  }
  function createContext(defaultValue) {
    const ctx = { $$typeof: CONTEXT, _defaultValue: defaultValue, _currentValue: defaultValue, Provider: null, Consumer: null }
    ctx.Provider = { $$typeof: PROVIDER, _ctx: ctx }
    ctx.Consumer = ctx
    return ctx
  }
  function useContext(ctx) {
    return ctx && '_currentValue' in ctx ? ctx._currentValue : undefined
  }
  function useId() {
    const h = nextHook(() => ({ id: `:verify-${++idCounter}:` }))
    return h.id
  }
  function useImperativeHandle(ref, create, deps) {
    useLayoutEffect(() => {
      const v = create()
      if (typeof ref === 'function') {
        ref(v)
        return () => ref(null)
      }
      if (ref && typeof ref === 'object') {
        ref.current = v
        return () => {
          ref.current = null
        }
      }
      return undefined
    }, deps || [])
  }

  function commitHost(el, stub) {
    const handlers = {}
    const props = el.props || {}
    for (const k of Object.keys(props)) {
      if (/^on[A-Z]/.test(k) && typeof props[k] === 'function') handlers[k.slice(2).toLowerCase()] = props[k]
    }
    stub._reactHandlers = handlers
    if (props.style && typeof props.style === 'object') {
      // React diffs style props: unchanged keys are not rewritten, so imperative
      // root.style.width set by effects survives a state-driven re-render.
      const prev = stub.__verifyStyleProps || {}
      const first = !stub.__verifyStyleSeen
      try {
        for (const k of Object.keys(props.style)) {
          if (first || !(k in prev) || prev[k] !== props.style[k]) stub.style[k] = props.style[k]
        }
        for (const k of Object.keys(prev)) if (!(k in props.style)) stub.style[k] = ''
      } catch {}
      stub.__verifyStyleProps = { ...props.style }
      stub.__verifyStyleSeen = true
    }
    if (props.className != null) stub.className = props.className
    // 提交属性型 props（data-* / aria-* / role / id / title），React 会把这些写到 DOM 属性上
    if (SVG_TAGS.has(String(stub.tagName || '').toLowerCase())) {
      // SVG 属性（in/in2/values/scale/preserveAspectRatio/...）按 React 语义提交：
      // 只在 prop 值变化（或首次渲染）时写属性，未变化的属性保留 effect 里命令式写入的值。
      const prev = stub.__verifySvgProps || {}
      const first = !stub.__verifySvgSeen
      for (const k of Object.keys(props)) {
        if (k === 'children' || k === 'style' || k === 'className' || k === 'ref' || k === 'key' || /^on[A-Z]/.test(k)) continue
        if (!first && k in prev && prev[k] === props[k]) continue
        const v = props[k]
        if (v === false || v === null || v === undefined) stub.removeAttribute(k)
        else stub.setAttribute(k, v === true ? 'true' : String(v))
      }
      if (!first) {
        for (const k of Object.keys(prev)) if (!(k in props)) stub.removeAttribute(k)
      }
      const next = {}
      for (const k of Object.keys(props)) {
        if (k === 'children' || k === 'style' || k === 'className' || k === 'ref' || k === 'key' || /^on[A-Z]/.test(k)) continue
        next[k] = props[k]
      }
      stub.__verifySvgProps = next
      stub.__verifySvgSeen = true
    } else {
      for (const k of Object.keys(props)) {
        if (k === 'children' || k === 'style' || k === 'className' || k === 'ref' || k === 'key' || /^on[A-Z]/.test(k)) continue
        if (!(k.startsWith('data-') || k.startsWith('aria-') || k === 'role' || k === 'id' || k === 'title')) continue
        const v = props[k]
        if (v === false || v === null || v === undefined) stub.removeAttribute(k)
        else stub.setAttribute(k, v === true ? 'true' : String(v))
      }
    }
    if (props.ref) {
      const ref = props.ref
      try {
        if (typeof ref === 'function') ref(stub)
        else if (typeof ref === 'object') ref.current = stub
      } catch (err) {
        record(err)
      }
    }
  }

  function renderNode(node, p) {
    if (node === null || node === undefined || typeof node === 'boolean') return null
    if (typeof node === 'string' || typeof node === 'number') return node
    if (Array.isArray(node)) return node.map((c, i) => renderNode(c, `${p}/${i}`))
    if (typeof node !== 'object' || node.__el !== true) return null
    const { type, props } = node
    if (type === FRAGMENT) return renderNode(props.children, p)
    if (type === PORTAL) return renderNode(props.children, `${p}/portal`)
    if (type && typeof type === 'object' && type.$$typeof === PROVIDER) {
      const ctx = type._ctx
      const prev = ctx._currentValue
      ctx._currentValue = props.value
      try {
        return renderNode(props.children, p)
      } finally {
        ctx._currentValue = prev
      }
    }
    if (typeof type === 'function') {
      return renderComponent(type, props || {}, p)
    }
    if (type && typeof type === 'object') {
      if (type.$$typeof === MEMO) return renderComponent(type.type, props || {}, p)
      if (type.$$typeof === FORWARD_REF) {
        return renderComponent(
          (pp) => type.render(pp, pp.ref ?? null),
          props || {},
          p,
        )
      }
      return null
    }
    if (typeof type === 'string') {
      let stub = root.hostEls.get(p)
      if (!stub || stub.tagName !== type.toUpperCase()) {
        const tag = type.toLowerCase()
        stub = tag === 'canvas' ? bridge.createElement('canvas') : bridge.createElement(tag)
        root.hostEls.set(p, stub)
      }
      commitHost(node, stub)
      const renderedChildren = renderNode(props.children, `${p}/c`)
      // 像浏览器一样维护 host 子节点树（children[] + parentNode/parentElement），
      // 以便测试按 root.children → svg → defs → filter → primitives 遍历。
      const childStubs = []
      const collect = (rn) => {
        if (rn === null || rn === undefined || typeof rn === 'boolean') return
        if (typeof rn === 'string' || typeof rn === 'number') return
        if (Array.isArray(rn)) { for (const c of rn) collect(c); return }
        if (rn && rn.host) childStubs.push(rn.stub)
      }
      collect(renderedChildren)
      stub.children = childStubs
      for (const c of childStubs) { c.parentNode = stub; c.parentElement = stub }
      return { host: type, stub, children: renderedChildren }
    }
    return null
  }

  function renderComponent(fn, props, p) {
    let inst = root.instances.get(p)
    if (!inst || inst.fn !== fn) {
      if (inst) cleanupInstance(inst)
      inst = { p, fn, hooks: [], unmounted: false }
      root.instances.set(p, inst)
    }
    const prevInst = currentInst
    const prevIndex = hookIndex
    currentInst = inst
    hookIndex = 0
    let out
    try {
      out = fn(props)
    } finally {
      currentInst = prevInst
      hookIndex = prevIndex
    }
    return renderNode(out, `${p}.out`)
  }

  function cleanupInstance(inst) {
    inst.unmounted = true
    for (let i = inst.hooks.length - 1; i >= 0; i--) {
      const h = inst.hooks[i]
      if (h && typeof h.cleanup === 'function') {
        const c = h.cleanup
        h.cleanup = undefined
        try {
          c()
        } catch (err) {
          record(err)
        }
      }
    }
  }

  function commitEffects() {
    const list = pendingEffects.splice(0)
    list.sort((a, b) => (a.hook.layout === b.hook.layout ? 0 : a.hook.layout ? -1 : 1))
    for (const { inst, hook } of list) {
      if (inst.unmounted) continue
      try {
        if (typeof hook.cleanup === 'function') {
          const c = hook.cleanup
          hook.cleanup = undefined
          c()
        }
        if (typeof hook.fn === 'function') {
          const r = hook.fn()
          hook.cleanup = typeof r === 'function' ? r : undefined
        }
      } catch (err) {
        record(err)
      }
    }
  }

  function renderRoot() {
    const prevInst = currentInst
    const prevIndex = hookIndex
    currentInst = null
    hookIndex = 0
    try {
      root.output = renderNode(createElement(root.Component, root.props), 'root')
    } finally {
      currentInst = prevInst
      hookIndex = prevIndex
    }
  }

  function flush() {
    let guard = 0
    while (root && root.dirty) {
      if (guard++ >= 60) {
        renderLoopHit = true
        record(new Error('React 渲染循环超过 60 次（组件可能在校验环境中 setState 死循环）'))
        root.dirty = false
        break
      }
      root.dirty = false
      try {
        renderRoot()
      } catch (err) {
        record(err)
        root.dirty = false
        break
      }
      commitEffects()
    }
  }

  function mount(Component, props) {
    root = {
      Component,
      props: props || {},
      instances: new Map(),
      hostEls: new Map(),
      dirty: true,
      output: null,
    }
    flush()
    return {
      flush,
      rerender(nextProps) {
        if (!root) return
        if (nextProps) root.props = nextProps
        root.dirty = true
        flush()
      },
      unmount() {
        if (!root) return
        for (const inst of [...root.instances.values()]) cleanupInstance(inst)
        root = null
        pendingEffects.length = 0
      },
      get output() {
        return root ? root.output : null
      },
      get hostEls() {
        return root ? root.hostEls : new Map()
      },
    }
  }

  const React = {
    createElement,
    cloneElement: (el, props, ...children) => createElement(el.type, { ...el.props, ...props }, ...children),
    Fragment: FRAGMENT,
    StrictMode: FRAGMENT,
    Suspense: FRAGMENT,
    Profiler: FRAGMENT,
    useState,
    useRef,
    useEffect,
    useLayoutEffect,
    useInsertionEffect: useLayoutEffect,
    useMemo,
    useCallback,
    useReducer,
    useContext,
    useSyncExternalStore,
    useId,
    useImperativeHandle,
    useDebugValue() {},
    useTransition: () => [false, (fn) => (fn(), Promise.resolve())],
    useDeferredValue: (v) => v,
    startTransition: (fn) => fn(),
    memo: (type) => ({ $$typeof: MEMO, type }),
    forwardRef: (render) => ({ $$typeof: FORWARD_REF, render }),
    createContext,
    Children: {
      toArray: (c) => (Array.isArray(c) ? c.flat(Infinity) : c == null ? [] : [c]),
      map: (c, fn) => (Array.isArray(c) ? c : c == null ? [] : [c]).map(fn),
      count: (c) => (Array.isArray(c) ? c.length : c == null ? 0 : 1),
      only: (c) => c,
      forEach: (c, fn) => (Array.isArray(c) ? c : c == null ? [] : [c]).forEach(fn),
    },
    isValidElement: (x) => !!(x && x.__el),
    Component: class {},
    PureComponent: class {},
    version: '18.3.1-verify',
  }
  React.default = React

  const ReactDOM = {
    createPortal: (children, container, key) => ({
      __el: true,
      type: PORTAL,
      props: { children, container },
      key: key ?? null,
    }),
    flushSync: (fn) => fn(),
    render() {},
    unmountComponentAtNode() {
      return true
    },
  }
  ReactDOM.default = ReactDOM

  const jsxRuntime = {
    jsx: (type, props, key) => createElement(type, { ...props, key }),
    jsxs: (type, props, key) => createElement(type, { ...props, key }),
    jsxDEV: (type, props, key) => createElement(type, { ...props, key }),
    Fragment: FRAGMENT,
  }

  function createRequire() {
    return function requireStub(name) {
      const n = String(name)
      if (n === 'react') return React
      if (n === 'react-dom') return ReactDOM
      if (n === 'react-dom/client') return { createRoot: () => ({ render() {}, unmount() {} }), hydrateRoot: () => ({ render() {}, unmount() {} }) }
      if (n === 'react/jsx-runtime' || n === 'react/jsx-dev-runtime') return jsxRuntime
      const err = new Error(`verify-client 的 require 桩未提供模块 "${n}"`)
      err.code = 'MODULE_NOT_FOUND'
      throw err
    }
  }

  return { React, ReactDOM, createRequire, mount, errors, get renderLoopHit() { return renderLoopHit } }
}

// ---------------------------------------------------------------------------
// 沙箱创建
// ---------------------------------------------------------------------------
const MEMORY_STORAGE = () => {
  const m = new Map()
  return {
    get length() {
      return m.size
    },
    key: (i) => [...m.keys()][i] ?? null,
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => m.set(k, String(v)),
    removeItem: (k) => m.delete(k),
    clear: () => m.clear(),
  }
}

class StubEvent {
  constructor(type, init = {}) {
    this.type = type
    Object.assign(this, init || {})
    this.defaultPrevented = false
    this.bubbles = !!(init && init.bubbles)
    this.cancelable = true
  }
  preventDefault() {
    this.defaultPrevented = true
  }
  stopPropagation() {}
  stopImmediatePropagation() {}
}

function createSandbox(clock, scheduler, dom) {
  const consoleErrors = []
  const consoleWarns = []
  const fetched = []
  const captured = { registration: null, loadCalls: 0 }

  const consoleStub = {
    log: (...a) => console.log('[client]', ...a.map((x) => (typeof x === 'string' ? x : safeStr(x)))),
    info: (...a) => console.log('[client.info]', ...a.map((x) => (typeof x === 'string' ? x : safeStr(x)))),
    debug() {},
    warn: (...a) => {
      if (consoleWarns.length < 20) consoleWarns.push(a.map((x) => (typeof x === 'string' ? x : safeStr(x))).join(' '))
    },
    error: (...a) => {
      if (consoleErrors.length < 20) consoleErrors.push(a.map((x) => (typeof x === 'string' ? x : safeStr(x))).join(' '))
    },
    trace() {},
    group() {},
    groupEnd() {},
    table() {},
  }

  const mediaQueryStates = new Map()
  function mediaQueryFor(query) {
    const q = String(query)
    if (!mediaQueryStates.has(q)) {
      const listeners = new Set()
      const mq = {
        matches: false,
        media: q,
        onchange: null,
        get __listenerCount() {
          return listeners.size
        },
        addEventListener(type, fn) {
          if (type === 'change' && typeof fn === 'function') listeners.add(fn)
        },
        removeEventListener(type, fn) {
          if (type === 'change') listeners.delete(fn)
        },
        addListener(fn) {
          if (typeof fn === 'function') listeners.add(fn)
        },
        removeListener(fn) {
          listeners.delete(fn)
        },
        dispatchEvent(ev) {
          const event = ev && typeof ev === 'object' ? ev : { type: 'change' }
          for (const fn of [...listeners]) {
            try {
              fn.call(mq, event)
            } catch (err) {
              scheduler.recordError('event', err)
            }
          }
          if (typeof mq.onchange === 'function') {
            try {
              mq.onchange.call(mq, event)
            } catch (err) {
              scheduler.recordError('event', err)
            }
          }
          return true
        },
      }
      mediaQueryStates.set(q, mq)
    }
    return mediaQueryStates.get(q)
  }

  // 可控制的 CSS.supports 桩：默认两个 backdrop-filter 探测都返回 true（支持 SVG 折射路径）
  const cssStub = { __allow: true, supports: (prop, value) => cssStub.__allow !== false }
  const sandbox = {
    CSS: cssStub,
    console: consoleStub,
    performance: {
      now: () => clock.now,
      timeOrigin: 0,
      mark() {},
      measure() {},
      clearMarks() {},
      clearMeasures() {},
      getEntriesByName: () => [],
      getEntriesByType: () => [],
    },
    document: dom.document,
    navigator: {
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) DSH-verify',
      language: 'zh-CN',
      languages: ['zh-CN', 'en'],
      platform: 'MacIntel',
      hardwareConcurrency: 8,
      onLine: true,
      clipboard: { writeText: async () => {}, readText: async () => '' },
    },
    location: {
      href: 'http://127.0.0.1:58351/',
      origin: 'http://127.0.0.1:58351',
      protocol: 'http:',
      host: '127.0.0.1:58351',
      hostname: '127.0.0.1',
      port: '58351',
      pathname: '/',
      search: '',
      hash: '',
      reload() {},
      assign() {},
      replace() {},
    },
    history: { pushState() {}, replaceState() {}, back() {}, forward() {}, go() {} },
    localStorage: MEMORY_STORAGE(),
    sessionStorage: MEMORY_STORAGE(),
    requestAnimationFrame: scheduler.requestAnimationFrame,
    cancelAnimationFrame: scheduler.cancelAnimationFrame,
    setTimeout: scheduler.setTimeout,
    clearTimeout: scheduler.clearTimeout,
    setInterval: scheduler.setInterval,
    clearInterval: scheduler.clearInterval,
    queueMicrotask: (fn) => {
      queueMicrotask(() => {
        try {
          fn()
        } catch (err) {
          scheduler.recordError('microtask', err)
        }
      })
    },
    ResizeObserver: dom.ResizeObserver,
    IntersectionObserver: dom.IntersectionObserver,
    MutationObserver: dom.MutationObserver,
    getComputedStyle: dom.getComputedStyle,
    matchMedia: (query) => mediaQueryFor(query),
    devicePixelRatio: 1,
    innerWidth: 1440,
    innerHeight: 900,
    outerWidth: 1440,
    outerHeight: 900,
    scrollX: 0,
    scrollY: 0,
    pageXOffset: 0,
    pageYOffset: 0,
    visualViewport: { width: 1440, height: 900, scale: 1, addEventListener() {}, removeEventListener() {} },
    Event: StubEvent,
    CustomEvent: class CustomEventStub extends StubEvent {
      constructor(type, init = {}) {
        super(type, init)
        this.detail = init && 'detail' in init ? init.detail : null
      }
    },
    KeyboardEvent: StubEvent,
    MouseEvent: StubEvent,
    PointerEvent: StubEvent,
    FocusEvent: StubEvent,
    InputEvent: StubEvent,
    UIEvent: StubEvent,
    URL,
    URLSearchParams,
    TextEncoder,
    TextDecoder,
    AbortController,
    AbortSignal,
    structuredClone,
    atob: (s) => Buffer.from(String(s), 'base64').toString('binary'),
    btoa: (s) => Buffer.from(String(s), 'binary').toString('base64'),
    fetch: async (input) => {
      const url = typeof input === 'string' ? input : input && input.url ? input.url : String(input)
      fetched.push(url)
      return {
        ok: false,
        status: 404,
        statusText: 'Not Found',
        url,
        headers: { get: () => null, has: () => false },
        text: async () => '',
        json: async () => ({}),
        arrayBuffer: async () => new ArrayBuffer(0),
        blob: async () => ({}),
      }
    },
    Image: class ImageStub {
      constructor() {
        this.onload = null
        this.onerror = null
        this.width = 0
        this.height = 0
        this.naturalWidth = 0
        this.naturalHeight = 0
        this.src = ''
        this.complete = false
      }
      addEventListener() {}
      removeEventListener() {}
      decode() { return Promise.resolve() }
    },
    __ModuleLoader__: {
      load(reg) {
        captured.loadCalls++
        captured.registration = reg
        return () => {}
      },
      register() {},
      define() {},
    },
  }

  dom.attachEventTarget(sandbox)
  sandbox.window = sandbox
  sandbox.self = sandbox
  sandbox.top = sandbox
  sandbox.parent = sandbox
  sandbox.frames = sandbox
  sandbox.globalThis = sandbox

  dom.windowRef = sandbox
  const context = vm.createContext(sandbox, { name: 'dsh-verify-sandbox' })
  sandbox.__verify = {
    clockNow: () => clock.now,
    errors: [],
    // 模拟不支持 backdrop-filter: url(#x) 的浏览器（回落路径）
    setCssSupports: (allow) => {
      cssStub.__allow = allow !== false
      return cssStub.__allow
    },
  }

  return { sandbox, context, captured, consoleErrors, consoleWarns, fetched }
}

function safeStr(x) {
  try {
    return typeof x === 'object' ? JSON.stringify(x) : String(x)
  } catch {
    return String(x)
  }
}

// ---------------------------------------------------------------------------
// lake.js 引擎自检
// ---------------------------------------------------------------------------
function runLakeSelfTest(sandbox, context, lakeSrc) {
  let FL
  const t0 = Date.now()
  try {
    vm.runInContext(lakeSrc, context, { filename: LAKE_PATH })
    FL = sandbox.window.FrozenLake
  } catch (err) {
    fail('C1 lake.js 在沙箱中加载', `抛出异常：${err && err.stack ? err.stack.split('\n').slice(0, 3).join(' | ') : err}`)
    return null
  }
  const loadMs = Date.now() - t0
  const required = {
    Controller: 'function',
    events: 'object',
    themes: 'object',
    setFreeze: 'function',
    renderStill: 'function',
    stateMachine: 'function',
  }
  const missing = []
  if (!FL || typeof FL !== 'object') missing.push('window.FrozenLake 不存在')
  else {
    for (const [k, type] of Object.entries(required)) {
      if (typeof FL[k] !== type) missing.push(`${k}(${type})`)
    }
    if (FL && FL.events && !Array.isArray(FL.events)) missing.push('events 不是数组')
    if (FL && FL.themes && !FL.themes.dark) missing.push('themes.dark 缺失')
  }
  if (missing.length) {
    fail('C1 lake.js 在沙箱中加载并暴露 FrozenLake', `缺失/类型错误：${missing.join('、')}`)
    return null
  }
  pass('C1 lake.js 在沙箱中加载并暴露 FrozenLake', `耗时 ${loadMs}ms；API: ${Object.keys(FL).join(', ')}`)

  // 引擎冒烟：构造 Controller → resize → 隐藏帧 → setFreeze 渐显 → 播放事件 → dispose
  try {
    const canvas = domCreateCanvas(sandbox)
    const before = Date.now()
    const ctrl = new FL.Controller(canvas, {
      theme: 'dark',
      borderRadius: 24,
      eH: 56,
      paa: true,
      events: FL.events.slice(0, 1),
      seed: 42,
      XB: true,
    })
    ctrl.resize(800, 120, 1, 24)
    FL.setFreeze(ctrl, 0, 0)
    ctrl.step(0.016)
    ctrl.render()
    const hiddenOk = ctrl.UD === 0 && ctrl.ZC === 0 && canvas.width > 0 && canvas.height > 0
    FL.setFreeze(ctrl, 1, 0, { x: 400, y: 48 })
    let active = null
    for (let i = 0; i < 12 && !active; i++) {
      ctrl.step(0.016)
      ctrl.render()
      active = ctrl.J && ctrl.J.active ? ctrl.J.active : null
    }
    const revealedOk = ctrl.UD === 1
    FL.setFreeze(ctrl, 1, 0.5, { x: 400, y: 48 })
    ctrl.step(0.016)
    ctrl.render()
    const fadeOk = ctrl.ZC === 0.5
    ctrl.dispose()
    const smokeMs = Date.now() - before
    if (hiddenOk && revealedOk && fadeOk) {
      pass('C2 lake.js Controller 冒烟（构造/resize/setFreeze/step/render/dispose）', `耗时 ${smokeMs}ms；canvas ${canvas.width}×${canvas.height}；事件激活=${!!active}`)
    } else {
      fail('C2 lake.js Controller 冒烟（构造/resize/setFreeze/step/render/dispose）', `hiddenOk=${hiddenOk} revealedOk=${revealedOk} fadeOk=${fadeOk}`)
    }
  } catch (err) {
    fail('C2 lake.js Controller 冒烟（构造/resize/setFreeze/step/render/dispose）', `抛出异常：${err && err.stack ? err.stack.split('\n').slice(0, 4).join(' | ') : err}`)
  }
  return FL
}

function domCreateCanvas(sandbox) {
  return sandbox.document.createElement('canvas')
}

// ---------------------------------------------------------------------------
// 监听 FrozenLake API 调用（在 client.js 执行前安装）
// ---------------------------------------------------------------------------
function installSpies(sandbox, clock) {
  const FL = sandbox.window.FrozenLake
  const spy = {
    controllers: [],
    freezes: [],
    renders: [],
    resizes: [],
    disposes: [],
    setOptions: [],
    steps: 0,
    setEvent: [],
    setPaused: [],
    getEvent: 0,
    setEl: [],
    themes: [],
    maps: [],
    current: null,
  }
  const OrigController = FL.Controller
  class SpyController extends OrigController {
    constructor(canvas, opts) {
      super(canvas, opts)
      const inst = this
      spy.controllers.push({ inst, opts: opts || null, t: clock.now, canvas })
      spy.current = inst
      // 折射位移贴图：引擎的 Yfb() 返回 dataURL，这里返回可识别的固定 data URL 并计数
      inst.Yfb = () => {
        spy.maps.push({ t: clock.now, ctrl: inst })
        return 'data:image/png;base64,FAKE-MAP'
      }
      const origStep = inst.step.bind(inst)
      const origRender = inst.render.bind(inst)
      const origResize = inst.resize.bind(inst)
      const origDispose = inst.dispose.bind(inst)
      inst.step = (dt) => {
        spy.steps++
        return origStep(dt)
      }
      inst.render = () => {
        spy.renders.push({
          t: clock.now,
          UD: inst.UD,
          ZC: inst.ZC,
          visible: inst.UD > 0.001 && inst.ZC < 0.999,
        })
        return origRender()
      }
      inst.resize = (w, h, dpr, radius) => {
        spy.resizes.push({ t: clock.now, w, h, dpr, radius })
        return origResize(w, h, dpr, radius)
      }
      inst.dispose = () => {
        spy.disposes.push({ t: clock.now })
        return origDispose()
      }
      if (typeof inst.setTheme === 'function') {
        const origSetTheme = inst.setTheme.bind(inst)
        inst.setTheme = (theme) => {
          spy.themes.push({ t: clock.now, theme })
          return origSetTheme(theme)
        }
      }
      if (typeof inst.setOptions === 'function') {
        const origSetOptions = inst.setOptions.bind(inst)
        inst.setOptions = (opts) => {
          spy.setOptions.push({ t: clock.now, opts: opts && typeof opts === 'object' ? { ...opts } : opts })
          return origSetOptions(opts)
        }
      }
    }
  }
  FL.Controller = SpyController

  const origFreeze = FL.setFreeze
  FL.setFreeze = function (ctrl, UD, ZC, ila) {
    spy.freezes.push({ t: clock.now, ctrl, UD, ZC, ila })
    return origFreeze(ctrl, UD, ZC, ila)
  }
  const origSetEvent = FL.setEvent
  FL.setEvent = function (ctrl, event, immediate) {
    spy.setEvent.push({ t: clock.now, event, immediate })
    return origSetEvent(ctrl, event, immediate)
  }
  const origSetPaused = FL.setPaused
  FL.setPaused = function (ctrl, paused) {
    spy.setPaused.push({ t: clock.now, paused })
    return origSetPaused(ctrl, paused)
  }
  const origGetEvent = FL.getEvent
  FL.getEvent = function (ctrl) {
    spy.getEvent++
    return origGetEvent(ctrl)
  }
  const origSetEl = FL.setEl
  FL.setEl = function (ctrl, el) {
    spy.setEl.push({ t: clock.now, el })
    return origSetEl(ctrl, el)
  }
  return spy
}

// ---------------------------------------------------------------------------
// 静态检查
// ---------------------------------------------------------------------------
function collectFrozenLakeApiUsage(src) {
  const names = new Set()
  let m
  const direct = /FrozenLake\s*\.\s*([A-Za-z_$][\w$]*)/g
  while ((m = direct.exec(src))) names.add(m[1])
  const aliases = new Set()
  const aliasRe = /(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:window\.)?FrozenLake\b/g
  while ((m = aliasRe.exec(src))) aliases.add(m[1])
  const destructure = /(?:const|let|var)\s*\{([^}]*)\}\s*=\s*(?:window\.)?FrozenLake\b/g
  while ((m = destructure.exec(src))) {
    for (const part of m[1].split(',')) {
      const n = part.split(':').pop().trim().match(/^([A-Za-z_$][\w$]*)/)
      if (n) names.add(n[1])
    }
  }
  for (const alias of aliases) {
    const re = new RegExp(`\\b${alias}\\s*\\.\\s*([A-Za-z_$][\\w$]*)`, 'g')
    while ((m = re.exec(src))) names.add(m[1])
  }
  return { names: [...names], aliases: [...aliases] }
}

function collectModuleSpecifiers(src) {
  const specs = new Set()
  const re = /\brequire\s*\(\s*(['"`])([^'"`]+)\1\s*\)/g
  let m
  while ((m = re.exec(src))) specs.add(m[2])
  return [...specs]
}

function numberPresent(src, n) {
  return new RegExp(`(?<![\\d.])${n}(?![\\d.])`).test(src)
}

// 去掉字符串/注释/模板字面量，避免内联引擎源码里的数字或文本造成误报
function stripLiterals(src) {
  let out = ''
  let i = 0
  while (i < src.length) {
    const c = src[i]
    if (c === '"' || c === "'" || c === '`') {
      const q = c
      i++
      while (i < src.length) {
        if (src[i] === '\\') {
          i += 2
          continue
        }
        if (src[i] === q) {
          i++
          break
        }
        i++
      }
      out += '""'
    } else if (c === '/' && src[i + 1] === '/') {
      while (i < src.length && src[i] !== '\n') i++
    } else if (c === '/' && src[i + 1] === '*') {
      i += 2
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) i++
      i += 2
    } else {
      out += c
      i++
    }
  }
  return out
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------
async function main() {
  const scheduler = createScheduler()
  const dom = createDom(clock, scheduler, [])
  const { sandbox, context, captured, consoleErrors, consoleWarns, fetched } = createSandbox(clock, scheduler, dom)

  console.log('verify-client.mjs — @local/ai-studio-lake-decoration 无浏览器校验')
  console.log(`  lake:   ${LAKE_PATH}`)
  console.log(`  client: ${CLIENT_PATH}`)

  // ---------------- C(lake): 引擎自检（不依赖 client.js） ----------------
  section('引擎自检（lake.js 沙箱）')
  let lakeSrc = null
  try {
    lakeSrc = fs.readFileSync(LAKE_PATH, 'utf8')
  } catch (err) {
    fail('lake.js 可读取', `${LAKE_PATH} 读取失败：${err.message}`)
  }
  if (lakeSrc) {
    const FL = runLakeSelfTest(sandbox, context, lakeSrc)
    if (!FL) {
      section('汇总')
      console.log(`\nPASS ${passCount}  FAIL ${failCount}  SKIP ${skipCount}`)
      console.log('lake.js 无法在沙箱中加载，客户端检查全部中止。')
      process.exitCode = 1
      return
    }
  }

  // ---------------- client.js 存在性 ----------------
  const clientExists = fs.existsSync(CLIENT_PATH)
  if (!clientExists) {
    section('A. 静态与模块注册检查')
    skip('A1-A8 客户端静态检查', 'plugin/client.js 尚未生成（文件不存在）')
    section('B. apply / 槽位注册检查')
    skip('B1-B7 apply 与槽位注册', 'plugin/client.js 尚未生成（文件不存在）')
    section('C. 引擎加载与状态机检查（client 部分）')
    skip('C3+ 组件挂载 / 空闲渐显 / 输入渐隐 / 清理', 'plugin/client.js 尚未生成（文件不存在）')
    section('汇总')
    fail('plugin/client.js 尚未生成', `期望路径 ${CLIENT_PATH}，无法验证客户端；lake.js 沙箱自检已通过`)
    console.log(`\nPASS ${passCount}  FAIL ${failCount}  SKIP ${skipCount}`)
    console.log('状态：lake.js 沙箱自检 PASS；client.js 检查 SKIP/FAIL（client.js 尚未生成）。')
    process.exitCode = 1
    return
  }

  const clientSrc = fs.readFileSync(CLIENT_PATH, 'utf8')
  let clientMtime = ''
  try {
    clientMtime = fs.statSync(CLIENT_PATH).mtime.toISOString()
  } catch {}
  console.log(`  client.js 大小: ${clientSrc.length} 字节，修改时间: ${clientMtime}`)

  // 安装 spies 必须在 client.js 执行前（client 可能在 factory 内解构 FrozenLake）
  const spy = installSpies(sandbox, clock)
  const mini = createMiniReact({
    createElement: (tag) => dom.document.createElement(tag),
    document: dom.document,
  })
  const requireStub = mini.createRequire()

  // ---------------- A. 静态与模块注册检查 ----------------
  section('A. 静态与模块注册检查')
  let parseOk = true
  try {
    new vm.Script(clientSrc, { filename: CLIENT_PATH })
    pass('A1 client.js 语法可解析（classic script）')
  } catch (err) {
    parseOk = false
    fail('A1 client.js 语法可解析（classic script）', err.message)
  }

  // 静态常量（grep 断言；先去字符串，避免内联 LAKE_SRC 中的数字误报）
  const codeOnly = stripLiterals(clientSrc)
  const wantedConsts = [IDLE_MS, FADE_MS, OVERHANG, FALLBACK_RADIUS]
  const constStatus = wantedConsts.map((n) => `${n}=${numberPresent(codeOnly, n) ? '有' : '无'}`)
  if (wantedConsts.every((n) => numberPresent(codeOnly, n))) {
    pass(`A2 关键常量存在（${wantedConsts.join(' / ')}）`, constStatus.join(' '))
  } else {
    fail(`A2 关键常量存在（${wantedConsts.join(' / ')}）`, constStatus.join(' '))
  }

  // 静态 FrozenLake API 引用
  const usage = collectFrozenLakeApiUsage(codeOnly)
  const FL = sandbox.window.FrozenLake
  if (usage.names.length === 0) {
    fail('A3 client.js 引用的 FrozenLake API 均存在', '源码中未发现 FrozenLake / 别名的 API 引用')
  } else {
    const unknown = usage.names.filter((n) => !(n in FL))
    if (unknown.length) {
      fail('A3 client.js 引用的 FrozenLake API 均存在', `未知 API：${unknown.join(', ')}（已引用：${usage.names.join(', ')}）`)
    } else {
      pass('A3 client.js 引用的 FrozenLake API 均存在', `${usage.names.join(', ')}${usage.aliases.length ? `（别名：${usage.aliases.join(', ')}）` : ''}`)
    }
  }

  // require 的模块
  const specs = collectModuleSpecifiers(clientSrc)
  const allowedSpecs = new Set(['react', 'react-dom', 'react-dom/client', 'react/jsx-runtime', 'react/jsx-dev-runtime'])
  const unknownSpecs = specs.filter((s) => !allowedSpecs.has(s))
  if (unknownSpecs.length) {
    fail('A4 require 的模块均在桩件/宿主基线内', `未知模块：${unknownSpecs.join(', ')}（全部：${specs.join(', ') || '无'}）`)
  } else {
    pass('A4 require 的模块均在桩件/宿主基线内', specs.length ? specs.join(', ') : '源码未直接 require（或为动态 require）')
  }

  // 执行 client.js
  let execErr = null
  try {
    vm.runInContext(clientSrc, context, { filename: CLIENT_PATH })
  } catch (err) {
    execErr = err
  }
  if (execErr) {
    fail('A5 在沙箱中执行 client.js', `抛出异常：${execErr && execErr.stack ? execErr.stack.split('\n').slice(0, 5).join(' | ') : execErr}`)
    section('B. apply / 槽位注册检查')
    skip('B1-B7 apply 与槽位注册', 'client.js 执行失败')
    section('C. 引擎加载与状态机检查（client 部分）')
    skip('C3+ 动态行为检查', 'client.js 执行失败')
    finish(consoleErrors, consoleWarns, fetched, scheduler, mini)
    return
  }
  const reg = captured.registration
  if (!reg || captured.loadCalls === 0) {
    fail('A5 执行 client.js 后触发 window.__ModuleLoader__.load', `loadCalls=${captured.loadCalls}`)
    section('B. apply / 槽位注册检查')
    skip('B1-B7 apply 与槽位注册', '未捕获到模块注册')
    section('C. 引擎加载与状态机检查（client 部分）')
    skip('C3+ 动态行为检查', '未捕获到模块注册')
    finish(consoleErrors, consoleWarns, fetched, scheduler, mini)
    return
  }
  pass('A5 执行 client.js 后触发 window.__ModuleLoader__.load', `loadCalls=${captured.loadCalls}`)

  if (reg.id === EXPECTED_ID) pass('A6 模块 id 正确', reg.id)
  else fail('A6 模块 id 正确', `期望 ${EXPECTED_ID}，实际 ${JSON.stringify(reg.id)}`)

  let factoryResult = null
  let factoryErr = null
  if (typeof reg.factory === 'function') {
    try {
      factoryResult = reg.factory(requireStub)
    } catch (err) {
      factoryErr = err
    }
  }
  if (factoryErr) {
    fail('A7 factory(require) 可执行', `抛出异常：${factoryErr && factoryErr.stack ? factoryErr.stack.split('\n').slice(0, 5).join(' | ') : factoryErr}`)
  } else if (!factoryResult || typeof factoryResult !== 'object') {
    fail('A7 factory(require) 可执行并返回对象', `实际返回 ${typeof factoryResult}`)
  } else {
    pass('A7 factory(require) 可执行并返回对象', `keys: ${Object.keys(factoryResult).join(', ')}`)
  }

  const injectArr = factoryResult && factoryResult.inject
  const hasSlotsInject = Array.isArray(injectArr) ? injectArr.includes('slots') : false
  if (hasSlotsInject) pass('A8 factory 返回值 inject 为数组且包含 slots', JSON.stringify(injectArr))
  else fail('A8 factory 返回值 inject 为数组且包含 slots', `实际 ${safeStr(injectArr)}`)

  const applyFn = factoryResult && factoryResult.apply
  if (typeof applyFn === 'function') pass('A9 factory 返回值含 apply 函数')
  else fail('A9 factory 返回值含 apply 函数', `实际 typeof apply=${typeof applyFn}`)

  // ---------------- B. apply / 槽位注册检查 ----------------
  section('B. apply / 槽位注册检查')
  if (typeof applyFn !== 'function') {
    skip('B1-B7 apply 与槽位注册', 'apply 不是函数')
  } else {
    const registrations = []
    const injectCalls = []
    const ctxEventHandlers = []
    const ctxDisposers = []
    const applyErrors = []
    const services = {}

    const slots = {
      inject(name, cb) {
        injectCalls.push(String(name))
        let result
        try {
          result = cb((spec, Component) => slots.register(spec, Component))
        } catch (err) {
          applyErrors.push(err)
        }
        if (typeof result === 'function') ctxDisposers.push(result)
        else if (result && typeof result[Symbol.iterator] === 'function') {
          for (const d of result) if (typeof d === 'function') ctxDisposers.push(d)
        }
        return () => {}
      },
      register(spec, Component) {
        const entry = { spec: spec && typeof spec === 'object' ? { ...spec } : spec, Component, disposed: false, t: clock.now }
        registrations.push(entry)
        return () => {
          entry.disposed = true
        }
      },
      registerFactory(spec, factory) {
        return slots.register(spec, typeof factory === 'function' ? factory : () => null)
      },
      snapshot() {
        return []
      },
    }
    services.slots = slots
    services.locale = {
      getLocale: () => 'zh-CN',
      t: (key) => (typeof key === 'string' ? key : ''),
      format: (v) => String(v),
      subscribe: () => () => {},
      onChange: () => () => {},
    }
    services.theme = { get: () => 'dark', subscribe: () => () => {} }
    const formStore = {
      snapshot: { status: 'ready', value: { playWithContent: false }, writable: true, revision: 1 },
      listeners: new Set(),
      mutations: [],
      failNext: false,
      getSnapshot() {
        return { ...this.snapshot, value: { ...this.snapshot.value } }
      },
      subscribe(fn) {
        this.listeners.add(fn)
        return () => { this.listeners.delete(fn) }
      },
      notify() {
        for (const fn of [...this.listeners]) fn()
      },
      mutate(ops, revision) {
        this.mutations.push({ ops: JSON.parse(JSON.stringify(ops)), revision })
        if (this.failNext) {
          this.failNext = false
          return Promise.resolve(false)
        }
        const next = { ...this.snapshot.value }
        for (const op of ops) {
          if (op.path.length !== 1 || op.path[0] !== 'playWithContent') continue
          if (op.op === 'set') next.playWithContent = op.value
          else if (op.op === 'unset') delete next.playWithContent
        }
        this.snapshot = { ...this.snapshot, value: next, revision: this.snapshot.revision + 1 }
        this.notify()
        return Promise.resolve(true)
      },
    }
    services.configForms = {
      get(namespace) { return namespace === 'ai-studio-lake-decoration' ? formStore : undefined },
      describe() { return {} },
    }

    const logger = {
      info() {},
      debug() {},
      warn() {},
      error(...a) {
        if (consoleErrors.length < 20) consoleErrors.push(a.map((x) => (typeof x === 'string' ? x : safeStr(x))).join(' '))
      },
    }
    const ctx = {
      slots,
      effect(fn) {
        try {
          const d = fn()
          if (typeof d === 'function') ctxDisposers.push(d)
          else if (d && typeof d[Symbol.iterator] === 'function') {
            for (const x of d) if (typeof x === 'function') ctxDisposers.push(x)
          }
        } catch (err) {
          applyErrors.push(err)
        }
        return () => {}
      },
      on(name, fn) {
        ctxEventHandlers.push({ name: String(name), fn })
        return () => {}
      },
      once(name, fn) {
        ctxEventHandlers.push({ name: String(name), fn })
        return () => {}
      },
      emit() {},
      get(name) {
        return services[name]
      },
      provide(name, value) {
        services[name] = value
      },
      inject(deps, cb) {
        if (typeof cb === 'function') {
          try {
            cb(ctx)
          } catch (err) {
            applyErrors.push(err)
          }
        }
        return () => {}
      },
      plugin() {
        return () => {}
      },
      logger: () => logger,
      console: logger,
      baseDir: path.dirname(CLIENT_PATH),
      config: {},
    }

    let applyThrew = null
    try {
      applyFn(ctx)
    } catch (err) {
      applyThrew = err
    }
    if (applyThrew) {
      fail('B1 apply(ctx) 不抛异常', applyThrew && applyThrew.stack ? applyThrew.stack.split('\n').slice(0, 4).join(' | ') : String(applyThrew))
    } else if (applyErrors.length) {
      fail('B1 apply(ctx) 不抛异常', `回调内异常：${applyErrors.map((e) => e.message).join(' | ')}`)
    } else {
      pass('B1 apply(ctx) 不抛异常', `slots.inject 调用：${injectCalls.join(', ') || '无'}`)
    }

    if (injectCalls.includes(SLOT_NAME)) pass(`B2 slots.inject 以 ${SLOT_NAME} 调用`, '')
    else if (reg_has(registrations, SLOT_NAME)) pass(`B2 slots.inject 以 ${SLOT_NAME} 调用`, 'inject 列表未直接包含，但注册了该槽位')
    else fail(`B2 slots.inject 以 ${SLOT_NAME} 调用`, `实际 inject 调用：${injectCalls.join(', ') || '无'}`)

    const dockRegs = registrations.filter((r) => r.spec && r.spec.name === SLOT_NAME)
    let dock = null
    if (dockRegs.length === 0) {
      fail(`B3 注册 ${SLOT_NAME}`, `已注册：${registrations.map((r) => safeStr(r.spec && r.spec.name)).join(', ') || '无'}`)
    } else {
      dock = dockRegs[0]
      pass(`B3 注册 ${SLOT_NAME}`, `共 ${registrations.length} 个注册；spec=${safeStr(compactSpec(dock.spec))}`)
      const ids = registrations.map((r) => r.spec && r.spec.id)
      if (typeof dock.spec.id === 'string' && dock.spec.id.length > 0) pass('B4 注册 id 为非空字符串', dock.spec.id)
      else fail('B4 注册 id 为非空字符串', `实际 ${safeStr(dock.spec.id)}`)
      const dupKeys = []
      const seen = new Set()
      for (const r of registrations) {
        const slotName = r.spec && r.spec.name
        const id = r.spec && r.spec.id
        if (typeof id !== 'string') continue
        const key = `${slotName}#${id}`
        if (seen.has(key)) dupKeys.push(key)
        seen.add(key)
      }
      if (dupKeys.length) fail('B5 注册 id 在槽位内唯一', `重复 id：${[...new Set(dupKeys)].join(', ')}`)
      else pass('B5 注册 id 在槽位内唯一', `ids=${ids.map((x) => safeStr(x)).join(', ')}`)
      if (typeof dock.spec.order === 'number' && Number.isFinite(dock.spec.order)) {
        pass('B6 注册 order 为数字', `order=${dock.spec.order}${dock.spec.order === EXPECTED_ORDER ? `（符合预期 ${EXPECTED_ORDER}）` : `（预期 ${EXPECTED_ORDER}，实际不同，仅提示）`}`)
      } else {
        fail('B6 注册 order 为数字', `实际 ${safeStr(dock.spec.order)}`)
      }
      const isComp = typeof dock.Component === 'function' || (dock.Component && typeof dock.Component === 'object' && (dock.Component.$$typeof === Symbol.for('dsh.verify.react.memo') || dock.Component.$$typeof === Symbol.for('dsh.verify.react.forwardRef')))
      if (isComp) pass('B7 注册 Component 为可渲染组件', typeof dock.Component === 'function' ? 'function' : 'memo/forwardRef')
      else fail('B7 注册 Component 为可渲染组件', `实际 typeof=${typeof dock.Component}`)
    }

    // ---------------- C. 动态行为检查 ----------------
    section('C. 引擎加载与状态机检查（组件行为）')
    const canDrive = !!dock && typeof dock.Component === 'function' && !applyThrew
    if (!canDrive) {
      skip('C3+ 组件挂载 / 空闲渐显 / 输入渐隐 / 清理', dock ? 'Component 不是普通函数组件或 apply 抛异常' : `未注册 ${SLOT_NAME}`)
    } else {
      await driveComponent({
        dock,
        mini,
        spy,
        dom,
        scheduler,
        clock,
        ctx,
        ctxEventHandlers,
      })
      await runUxScenarios({ dock, mini, spy, dom, scheduler, clock, sandbox })
      await runSettingsScenarios({ registrations, mini, formStore })
    }

    // apply 清理（只调用一次，避免影响动态测试后状态）
    try {
      for (const d of ctxDisposers) d()
      pass('B8 apply/register 返回的清理函数可安全调用', `清理函数 ${ctxDisposers.length} 个；注册项 disposed=${registrations.map((r) => r.disposed).join(',') || '无'}`)
    } catch (err) {
      fail('B8 apply/register 返回的清理函数可安全调用', err.message)
    }
  }

  finish(consoleErrors, consoleWarns, fetched, scheduler, mini)
}

function reg_has(regs, name) {
  return regs.some((r) => r.spec && r.spec.name === name)
}
function summarizeOptions(opts) {
  if (!opts || typeof opts !== 'object') return safeStr(opts)
  const o = {}
  for (const k of Object.keys(opts)) {
    const v = opts[k]
    if (k === 'events') o.events = Array.isArray(v) ? `[${v.length} events]` : typeof v
    else if (typeof v === 'function') o[k] = `[fn ${v.name || 'anonymous'}]`
    else if (v && typeof v === 'object') o[k] = `[${v.constructor ? v.constructor.name : 'object'}]`
    else o[k] = v
  }
  return safeStr(o)
}

function compactSpec(spec) {
  if (!spec || typeof spec !== 'object') return spec
  const o = {}
  for (const k of Object.keys(spec)) if (typeof spec[k] !== 'function') o[k] = spec[k]
  return o
}

// ---------------------------------------------------------------------------
// 驱动组件：挂载、时间推进、事件、断言
// ---------------------------------------------------------------------------
async function driveComponent({ dock, mini, spy, dom, scheduler, clock, ctx, ctxEventHandlers }) {
  const sleepNoop = () => {}
  let mountHandle = null
  const tMountStart = clock.now
  try {
    mountHandle = mini.mount(dock.Component, {
      sessionId: 'verify-session',
      useInput: (sel) => sel({ draft: '', phase: 'plain', attachmentIds: [] }),
    })
  } catch (err) {
    fail('C3 组件可挂载并完成首次渲染', err && err.stack ? err.stack.split('\n').slice(0, 4).join(' | ') : String(err))
    skip('C4+ 空闲渐显 / 输入渐隐 / 清理', '组件挂载失败')
    return
  }
  // 首帧：让 effect 中注册的 rAF 起步，并触发一次 ResizeObserver 回调模拟布局
  let pumpError = null
  let resizeFired = false
  async function stepFrame(dt = 16.667) {
    const target = clock.now + dt
    clock.now = target
    try {
      scheduler.runTimers()
      scheduler.runRaf()
      mountHandle.flush()
      // 第一次推进后触发 resize 回调（此时 effect 已执行、observer 已 observe）
      if (!resizeFired) {
        resizeFired = true
        dom.triggerResize(800, 120, 0)
        mountHandle.flush()
      }
    } catch (err) {
      if (!pumpError) pumpError = err
      scheduler.recordError('pump', err)
    }
    // 让 ensureEngine().then(attach) 等微任务落地
    await Promise.resolve()
    try {
      mountHandle.flush()
    } catch (err) {
      if (!pumpError) pumpError = err
      scheduler.recordError('pump', err)
    }
  }
  async function pump(ms) {
    const end = clock.now + ms
    while (clock.now + 1e-6 < end) await stepFrame(Math.min(16.667, end - clock.now))
  }
  function snapshot() {
    const ctrl = spy.current
    return {
      t: clock.now,
      UD: ctrl && !ctrl.disposed ? ctrl.UD : null,
      ZC: ctrl && !ctrl.disposed ? ctrl.ZC : null,
      ila: ctrl && !ctrl.disposed ? ctrl.ila : undefined,
      active: eventId(ctrl),
      disposed: ctrl ? !!ctrl.disposed : null,
    }
  }
  const samples = []

  // 挂载后立即采样起点；等待 1 帧让 effect 里可能延迟的初始化完成
  mountHandle.flush()
  await pump(34)
  samples.push(snapshot())

  if (spy.controllers.length === 0) {
    // 可能组件在 effect 中等待 window.FrozenLake 就绪、或需要 resize 后才能创建控制器
    dom.triggerResize(800, 120, 0)
    mountHandle.flush()
    await pump(200)
    samples.push(snapshot())
  }
  if (spy.controllers.length === 0) {
    fail('C3 组件可挂载并创建 FrozenLake.Controller', '挂载后 200ms 内未观察到 new Controller（effect 未运行或 canvas 不可用）')
    note(`rAF 待处理=${scheduler.rafPending}，定时器=${scheduler.timerPending}，ResizeObserver=${dom.resizeObservers.size}`)
    note(`canvas 数量(createElement)未统计；FrozenLake 调用记录：setFreeze=${spy.freezes.length}`)
    skip('C4+ 空闲渐显 / 输入渐隐 / 清理', '控制器未创建')
    reportRuntimeDiagnostics(scheduler, mini, dom, spy)
    return
  }
  pass('C3 组件可挂载并创建 FrozenLake.Controller', `控制器 ${spy.controllers.length} 个；options=${summarizeOptions(spy.controllers[0].opts)}`)

  // 新形态的控制器 options 契约：theme/borderRadius/eH/paa/El/events/seed/XB
  {
    const c0 = spy.controllers[0]
    const o = c0.opts || {}
    const problems = []
    if (o.theme !== 'light') problems.push(`theme=${JSON.stringify(o.theme)}`)
    if (typeof o.borderRadius !== 'number' || Math.round(o.borderRadius) !== FALLBACK_RADIUS) problems.push(`borderRadius=${JSON.stringify(o.borderRadius)}`)
    if (o.eH !== OVERHANG) problems.push(`eH=${JSON.stringify(o.eH)}`)
    if (o.paa !== true) problems.push(`paa=${JSON.stringify(o.paa)}`)
    if (o.El !== false) problems.push(`El=${JSON.stringify(o.El)}`)
    if (o.XB !== true) problems.push(`XB=${JSON.stringify(o.XB)}`)
    if (!Array.isArray(o.events) || o.events.length === 0) problems.push(`events=${summarizeOptions(o.events)}`)
    if (typeof o.seed !== 'number') problems.push(`seed=${JSON.stringify(o.seed)}`)
    if (problems.length === 0) {
      pass('C3b Controller options 符合约定', `theme=${o.theme} borderRadius=${o.borderRadius} eH=${o.eH} paa=${o.paa} El=${o.El} XB=${o.XB} events=${o.events.length} 个 seed=${o.seed}`)
    } else {
      fail('C3b Controller options 符合约定', problems.join('；'))
    }
  }

  // 记录控制器创建时刻作为 t0；若在挂载前已创建，用挂载时刻
  const t0 = spy.controllers[0].t
  const tMount = clock.now
  const base = Math.max(t0, tMountStart)
  // 起点采样时间可能已过 base + 34ms；用样本和 freeze/render 记录共同判定

  // ---- 阶段 1：空闲 3000ms 前不应渐显、不应有可见帧 ----
  const idleGuardEnd = base + IDLE_MS - 300
  if (clock.now < idleGuardEnd) await pump(idleGuardEnd - clock.now)
  samples.push(snapshot())
  const idleSamples = samples.filter((s) => s.t <= base + IDLE_MS - 300)
  const earlyVisible = spy.renders.filter((r) => r.t <= base + IDLE_MS - 300 && r.visible)
  const earlyFreeze = spy.freezes.filter((f) => f.t <= base + IDLE_MS - 300 && (Math.abs(f.UD) > 1e-6))
  const maxEarlyUD = Math.max(0, ...idleSamples.map((s) => (s.UD == null ? 0 : s.UD)), ...earlyFreeze.map((f) => f.UD || 0))
  if (maxEarlyUD <= 0.001 && earlyVisible.length === 0) {
    pass('C4 空闲 3000ms 前 UD=0 且无可视帧', `观察窗口 ${Math.round(base)}→${Math.round(base + IDLE_MS - 300)}ms；渲染调用 ${spy.renders.length} 次，可见帧 ${earlyVisible.length}`)
  } else {
    fail('C4 空闲 3000ms 前 UD=0 且无可视帧', `maxEarlyUD=${maxEarlyUD}；早于 3000ms 的可见帧 ${earlyVisible.length} 个；首个 UD>0 时刻=${firstTime(spy.freezes, (f) => f.UD > 0.001, base)}`)
  }

  // ---- 阶段 2：3s 后 UD 从 0 线性爬到 1（约 3000ms，慢速结冰） ----
  await pump(base + IDLE_MS + FREEZE_MS + 800 - clock.now)
  samples.push(snapshot())
  const rises = samples.filter((s) => s.UD != null && s.UD > 0.02)
  const tRise0 = firstTime([...spy.freezes], (f) => f.UD > 0.02) ?? (rises[0] ? rises[0].t : null)
  const fullObs = [...samples.map((s) => ({ t: s.t, UD: s.UD })), ...spy.freezes.map((f) => ({ t: f.t, UD: f.UD }))]
    .filter((o) => o.UD != null)
    .sort((a, b) => a.t - b.t)
  const maxUD = Math.max(0, ...fullObs.map((o) => o.UD))
  const tFull = fullObs.find((o) => o.UD >= 0.99)?.t ?? null
  const startDelay = tRise0 != null ? tRise0 - base : null
  if (maxUD >= 0.95) {
    let ramp = tFull != null && tRise0 != null ? tFull - tRise0 : null
    // 0.02→0.99 覆盖全程的 97%
    pass('C5 空闲 3s 后 UD 上升到接近 1', `maxUD=${round(maxUD)}；起始延迟≈${startDelay == null ? '?' : Math.round(startDelay)}ms；0.02→0.99 用时≈${ramp == null ? '?' : Math.round(ramp)}ms`)
    if (ramp == null) {
      fail('C6 UD 渐显约 3000ms 线性爬升', `缺少中间采样（只有跳变）；起始=${formatTime(tRise0, base)}，达标=${formatTime(tFull, base)}`)
    } else if (ramp >= 2200 && ramp <= 3900) {
      // 线性度：中间样本的 UD 与按时间插值的偏差
      const mid = fullObs.filter((o) => o.t > tRise0 && o.t < tFull)
      let maxDev = 0
      for (const o of mid) {
        const expected = (o.t - tRise0) / (tFull - tRise0)
        maxDev = Math.max(maxDev, Math.abs(o.UD - expected))
      }
      if (mid.length === 0) fail('C6 UD 渐显约 3000ms 线性爬升', `未采到中间帧（步进过粗）；ramp≈${Math.round(ramp)}ms`)
      else if (maxDev > 0.12) fail('C6 UD 渐显约 3000ms 线性爬升', `ramp≈${Math.round(ramp)}ms，但中间样本偏离线性达 ${round(maxDev)}（应为 0→1 线性）`)
      else pass('C6 UD 渐显约 3000ms 线性爬升', `ramp≈${Math.round(ramp)}ms；中间样本 ${mid.length} 个（如 ${mid.slice(0, 4).map((o) => round(o.UD)).join(', ')} …）；最大线性偏差 ${round(maxDev)}`)
    } else {
      fail('C6 UD 渐显约 3000ms 线性爬升', `ramp≈${Math.round(ramp)}ms 不在容差 2200~3900ms 内（预期约 ${FREEZE_MS}ms）`)
    }
    if (startDelay != null && startDelay >= 2500 && startDelay <= 3800) {
      pass('C7 渐显起始时刻≈空闲 3000ms', `起始延迟≈${Math.round(startDelay)}ms`)
    } else {
      fail('C7 渐显起始时刻≈空闲 3000ms', `起始延迟≈${startDelay == null ? '?' : Math.round(startDelay)}ms，不在 2500~3800ms 内（预期约 ${IDLE_MS}ms）`)
    }
  } else {
    fail('C5 空闲 3s 后 UD 上升到接近 1', `maxUD=${round(maxUD)}；采样数=${samples.length}；freeze 记录=${spy.freezes.length}`)
    skip('C6 UD 渐显约 3000ms 线性爬升', 'UD 未达 0.95')
    skip('C7 渐显起始时刻≈空闲 3000ms', 'UD 未达 0.95')
  }

  // ---- 阶段 3：渐显后引擎播放事件且渲染可见帧 ----
  const ctrl = spy.current
  let activeId = eventId(ctrl)
  const activeDeadline = clock.now + 1500
  while (!activeId && clock.now < activeDeadline) {
    await stepFrame()
    activeId = eventId(ctrl)
  }
  samples.push(snapshot())
  const visibleAfterReveal = spy.renders.filter((r) => r.t > base + IDLE_MS && r.visible)
  if (activeId && visibleAfterReveal.length > 0) {
    pass('C8 渐显后引擎播放事件并渲染可见帧', `事件=${activeId}；可见渲染帧 ${visibleAfterReveal.length} 次；最近 UD=${round(ctrl.UD)}`)
  } else if (visibleAfterReveal.length > 0) {
    skip('C8 渐显后引擎播放事件并渲染可见帧', `有可见帧 ${visibleAfterReveal.length} 次，但 1.5s 内未观察到 ctrl.J.active 事件（可能事件池配置为空或立即结束）`)
  } else {
    fail('C8 渐显后引擎播放事件并渲染可见帧', `事件=${activeId || '无'}；可见渲染帧=0（ctrl.render() 未被调用或 UD/ZC 未处于可见态）`)
  }
  {
    const rootOf = () => [...mountHandle.hostEls.values()].find((el) => el && el.hasAttribute && el.hasAttribute('data-lake-decoration'))
    const rootEl = rootOf()
    const s = rootEl ? rootEl.style : null
    const expT = `opacity ${FREEZE_MS}ms linear`
    if (s && s.display === 'block' && s.opacity === '1' && (s.transition || '') === expT) {
      pass(`C8b 渐显期 root 由 CSS opacity 过渡驱动：display=block、opacity=1、transition='${expT}'`, `display=${s.display} opacity=${s.opacity} transition=${JSON.stringify(s.transition)}`)
    } else {
      fail(`C8b 渐显期 root 由 CSS opacity 过渡驱动：display=block、opacity=1、transition='${expT}'`, `display=${JSON.stringify(s && s.display)} opacity=${JSON.stringify(s && s.opacity)} transition=${JSON.stringify(s && s.transition)}`)
    }
  }

  // 再跑 300ms，让动画处于播放期
  await pump(300)
  samples.push(snapshot())
  const tInteract = clock.now
  const freezeCountBefore = spy.freezes.length
  const renderCountBefore = spy.renders.length

  // ---- 阶段 4：派发输入事件，ZC 应从 0 爬到 1（约 800ms） ----
  fireInteraction({ dom, ctx, ctxEventHandlers, clock, scheduler, hostEls: [...mountHandle.hostEls.values()] })
  await pump(34)
  samples.push(snapshot())
  {
    const rootEl = [...mountHandle.hostEls.values()].find((el) => el && el.hasAttribute && el.hasAttribute('data-lake-decoration'))
    const s = rootEl ? rootEl.style : null
    const expT = `opacity ${FADE_MS}ms linear`
    if (s && s.display === 'block' && s.opacity === '0' && (s.transition || '') === expT) {
      pass(`C9b 交互后立即启动 CSS opacity 渐隐：display=block、opacity=0、transition='${expT}'`, `display=${s.display} opacity=${s.opacity} transition=${JSON.stringify(s.transition)}`)
    } else {
      fail(`C9b 交互后立即启动 CSS opacity 渐隐：display=block、opacity=0、transition='${expT}'`, `display=${JSON.stringify(s && s.display)} opacity=${JSON.stringify(s && s.opacity)} transition=${JSON.stringify(s && s.transition)}`)
    }
  }

  const fadeEndT = tInteract + FADE_MS + 1000
  await pump(fadeEndT - clock.now)
  samples.push(snapshot())

  const postFreezes = spy.freezes.slice(freezeCountBefore)
  const postSamples = samples.filter((s) => s.t >= tInteract)
  const zcCandidates = [...postSamples.map((s) => ({ t: s.t, ZC: s.ZC })), ...postFreezes.map((f) => ({ t: f.t, ZC: f.ZC }))]
    .filter((o) => o.ZC != null)
    .sort((a, b) => a.t - b.t)
  const tZC0 = zcCandidates.find((o) => o.ZC > 0.02)?.t ?? null
  let tZC1 = zcCandidates.find((o) => o.ZC >= 0.99)?.t ?? null
  // 有的实现到 1 时会直接 setFreeze(0,0) 重置而不写出 ZC=1：重置调用即视为渐隐完成
  if (tZC1 == null && tZC0 != null) {
    const resetCall = postFreezes.find((f) => f.t >= tZC0 && f.ZC <= 0.001 && f.UD <= 0.001)
    if (resetCall) tZC1 = resetCall.t
  }
  const maxZC = Math.max(0, ...zcCandidates.map((o) => o.ZC))
  if (maxZC >= 0.9) {
    const fadeRamp = tZC0 != null && tZC1 != null ? tZC1 - tZC0 : null
    pass('C9 输入事件触发 ZC 渐隐到接近 1', `maxZC=${round(maxZC)}；0.02→0.99 用时≈${fadeRamp == null ? '?' : Math.round(fadeRamp)}ms`)
    if (fadeRamp == null) {
      fail('C10 ZC 渐隐约 800ms 线性爬升', '未采到 ZC 中间值（可能立即跳至 1 或被重置过快）')
    } else if (fadeRamp >= 300 && fadeRamp <= 1500) {
      const mid = zcCandidates.filter((o) => o.t > tZC0 && o.t < tZC1)
      if (mid.length === 0) fail('C10 ZC 渐隐约 800ms 线性爬升', `未采到中间样本；ramp≈${Math.round(fadeRamp)}ms`)
      else pass('C10 ZC 渐隐约 800ms 线性爬升', `ramp≈${Math.round(fadeRamp)}ms；中间样本 ${mid.length} 个（如 ${mid.slice(0, 4).map((o) => round(o.ZC)).join(', ')} …）`)
    } else {
      fail('C10 ZC 渐隐约 800ms 线性爬升', `ramp≈${Math.round(fadeRamp)}ms 不在容差 300~1500ms 内（预期约 ${FADE_MS}ms）`)
    }
  } else {
    fail('C9 输入事件触发 ZC 渐隐到接近 1', `maxZC=${round(maxZC)}；tZC0=${formatTime(tZC0, tInteract)}；tZC1=${formatTime(tZC1, tInteract)}；交互后 freeze 记录=${postFreezes.length}；交互后渲染=${spy.renders.length - renderCountBefore}`)
    skip('C10 ZC 渐隐约 800ms 线性爬升', 'ZC 未达 0.9')
  }

  // ---- 阶段 5：渐隐结束后重置隐藏，不再出现可见帧 ----
  const lastVisible = spy.renders.filter((r) => r.visible).slice(-1)[0] ?? null
  const postRenderTail = spy.renders.filter((r) => r.t >= tInteract + FADE_MS + 200 && r.visible)
  const endCtrl = spy.current
  const endRoot = [...mountHandle.hostEls.values()].find((el) => el && el.hasAttribute && el.hasAttribute('data-lake-decoration'))
  const endStyle = endRoot ? endRoot.style : null
  const endHidden = !endCtrl || endCtrl.disposed || endCtrl.UD <= 0.001 || endCtrl.ZC >= 0.999
  const endCssOk = !!endStyle && endStyle.display === 'none' && endStyle.opacity === '0'
  if (postRenderTail.length === 0 && endHidden && endCssOk) {
    const finalState = endCtrl ? (endCtrl.disposed ? 'disposed' : `UD=${round(endCtrl.UD)} ZC=${round(endCtrl.ZC)}`) : 'no-controller'
    pass('C11 渐隐后控制器重置/隐藏且不再渲染可见帧，root display=none、opacity=0', `结束状态 ${finalState}；display=${endStyle.display} opacity=${endStyle.opacity}；最后可见帧=${lastVisible ? Math.round(lastVisible.t - tInteract) + 'ms(相对交互)' : '无'}`)
  } else {
    fail('C11 渐隐后控制器重置/隐藏且不再渲染可见帧，root display=none、opacity=0', `渐隐结束后可见帧 ${postRenderTail.length} 个；结束状态=${endCtrl ? `UD=${round(endCtrl.UD)} ZC=${round(endCtrl.ZC)} disposed=${!!endCtrl.disposed}` : '无控制器'}；display=${JSON.stringify(endStyle && endStyle.display)} opacity=${JSON.stringify(endStyle && endStyle.opacity)}`)
  }

  // ---- 阶段 6：组件卸载 + 清理 ----
  // 卸载会移除监听器/observer，先抓覆盖情况供诊断
  const coverage = {
    listeners: collectListenerSummary(dom),
    resizeObservers: dom.resizeObservers.size,
  }
  const disposersBefore = spy.disposes.length
  const rafBefore = scheduler.rafPending
  try {
    mountHandle.unmount()
    // 再推几帧，确认没有残留循环继续渲染
    await pump(120)
  } catch (err) {
    fail('C13 卸载组件不抛异常', err.message)
  }
  const disposedAfter = spy.disposes.length > disposersBefore
  const rendersAfterUnmount = spy.renders.filter((r) => r.t > clock.now - 100 && r.visible).length
  if (disposedAfter) pass('C13 组件卸载后调用 controller.dispose()', `dispose 调用 ${spy.disposes.length} 次`)
  else fail('C13 组件卸载后调用 controller.dispose()', `卸载后 disposals=${spy.disposes.length - disposersBefore}；卸载前 rAF 待处理=${rafBefore}，卸载后 rAF 待处理=${scheduler.rafPending}`)
  if (scheduler.rafPending === 0 && rendersAfterUnmount === 0) {
    pass('C14 卸载后无残留 rAF 循环 / 可见渲染', `rAF 待处理=${scheduler.rafPending}；定时器=${scheduler.timerPending}`)
  } else {
    fail('C14 卸载后无残留 rAF 循环 / 可见渲染', `rAF 待处理=${scheduler.rafPending}；定时器=${scheduler.timerPending}；卸载后可见帧=${rendersAfterUnmount}`)
  }

  // 简要时间线（诊断用）
  const freezeSummary = spy.freezes.length
  note(`时间线：暂停→交互 交互点≈${Math.round(tInteract - base)}ms(相对创建)；freeze 记录 ${freezeSummary} 次、render 记录 ${spy.renders.length} 次（可见 ${spy.renders.filter((r) => r.visible).length} 次）、step ${spy.steps} 次、resize ${spy.resizes.length} 次`)
  if (spy.resizes.length) note(`resize 调用：${spy.resizes.slice(0, 3).map((r) => `${r.w}×${r.h}@${r.dpr} r=${r.radius}`).join(' | ')}${spy.resizes.length > 3 ? ' …' : ''}`)
  if (spy.setEvent.length) note(`setEvent 调用 ${spy.setEvent.length} 次`)
  reportRuntimeDiagnostics(scheduler, mini, dom, spy, coverage)
  void sleepNoop
}

// ---------------------------------------------------------------------------
// 附加 UX 回归场景（确定性；按 conversation.input.overlay 组件契约）：
// 布局测量 / 相位时间线 / 活动事件 / 资格判定（draft/phase/附件）/ reduced-motion / 主题 / 卸载清理
// ---------------------------------------------------------------------------
async function runSettingsScenarios({ registrations, mini, formStore }) {
  section('G. 设置页（settings.section 开关）')
  const secs = registrations.filter((r) => r.spec && r.spec.name === 'settings.section')
  const icons = registrations.filter((r) => r.spec && r.spec.name === 'settings.section.icon')
  if (secs.length === 0) {
    fail('G1 注册 settings.section 设置分区', `已注册槽位：${[...new Set(registrations.map((r) => r.spec && r.spec.name))].join(', ') || '无'}`)
    return
  }
  const sec = secs[0]
  if (typeof sec.Component === 'function' && typeof sec.spec.id === 'string' && sec.spec.id.length > 0 && typeof sec.spec.order === 'number') {
    pass('G1 注册 settings.section 设置分区', `id=${sec.spec.id} order=${sec.spec.order}`)
  } else {
    fail('G1 注册 settings.section 设置分区', `id=${safeStr(sec.spec.id)} order=${safeStr(sec.spec.order)} Component=${typeof sec.Component}`)
  }

  let label = sec.spec.label
  if (typeof label === 'function') label = label()
  if (typeof label === 'string' && label.length > 0) pass('G2 设置分区 label 非空（thunk 自动解析）', label)
  else fail('G2 设置分区 label 非空（thunk 自动解析）', `实际 ${safeStr(label)}`)

  const icon = icons.find((r) => r.spec && r.spec.id === sec.spec.id)
  if (icon && typeof icon.Component === 'function') {
    pass('G3 settings.section.icon 与分区同 id（SettingsRoot 用 only: row.id 匹配图标）', `id=${icon.spec.id}`)
  } else {
    fail('G3 settings.section.icon 与分区同 id（SettingsRoot 用 only: row.id 匹配图标）', `icon ids=${icons.map((r) => safeStr(r.spec && r.spec.id)).join(', ') || '无'}`)
  }

  if (typeof sec.spec.inject === 'function') {
    const props = sec.spec.inject()
    const okShape = props && typeof props.readConfigState === 'function' && typeof props.subscribeConfig === 'function' && typeof props.setPlayWithContent === 'function'
    if (okShape) pass('G4 设置组件 inject props 完整', 'readConfigState/subscribeConfig/setPlayWithContent')
    else fail('G4 设置组件 inject props 完整', `实际 keys=${props ? Object.keys(props).join(', ') : 'null'}`)
    if (!okShape) return

    const handle = mini.mount(sec.Component, props)
    handle.flush()
    const findSwitch = () => [...handle.hostEls.values()].find((el) => String(el.tagName).toLowerCase() === 'button' && el.getAttribute('role') === 'switch')
    let sw = findSwitch()
    if (sw && sw.getAttribute('aria-checked') === 'false') pass('G5 初始渲染：开关 aria-checked=false（与表单默认值一致）', '')
    else fail('G5 初始渲染：开关 aria-checked=false（与表单默认值一致）', `button=${!!sw} aria-checked=${sw ? safeStr(sw.getAttribute('aria-checked')) : '无'}`)

    const settle = async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); handle.flush() }
    const click = async () => {
      const el = findSwitch()
      const handler = el && el._reactHandlers && el._reactHandlers.click
      if (typeof handler !== 'function') return false
      handler({ preventDefault() {}, target: el, currentTarget: el })
      await settle()
      return true
    }

    if (!sw || !(sw._reactHandlers && typeof sw._reactHandlers.click === 'function')) {
      fail('G6 点击开关 → form.mutate 写入 set playWithContent:true', '找不到可点击的 switch 按钮')
      handle.unmount()
      return
    }

    const clicks1 = await click()
    const m1 = formStore.mutations[formStore.mutations.length - 1]
    const setOps = m1 && Array.isArray(m1.ops) && m1.ops.length === 1 && m1.ops[0].op === 'set' && m1.ops[0].path && m1.ops[0].path.join('.') === 'playWithContent' && m1.ops[0].value === true
    if (clicks1 && setOps && m1.revision === 1 && formStore.getSnapshot().value.playWithContent === true) {
      pass('G6 点击开关 → form.mutate 写入 set playWithContent:true', `ops=${JSON.stringify(m1.ops)} revision=${m1.revision}`)
    } else {
      fail('G6 点击开关 → form.mutate 写入 set playWithContent:true', `clicks=${clicks1} mutations=${JSON.stringify(formStore.mutations)}`)
    }
    sw = findSwitch()
    if (sw && sw.getAttribute('aria-checked') === 'true') pass('G7 订阅生效：表单值变为 true 后开关脏检查重渲染为 aria-checked=true', '')
    else fail('G7 订阅生效：表单值变为 true 后开关脏检查重渲染为 aria-checked=true', `aria-checked=${sw ? safeStr(sw.getAttribute('aria-checked')) : '无'}`)

    await click()
    const m2 = formStore.mutations[formStore.mutations.length - 1]
    const unsetOps = m2 && Array.isArray(m2.ops) && m2.ops.length === 1 && m2.ops[0].op === 'unset' && m2.ops[0].path && m2.ops[0].path.join('.') === 'playWithContent'
    if (unsetOps && m2.revision === 2 && formStore.getSnapshot().value.playWithContent !== true) {
      pass('G8 再次点击 → form.mutate 写入 unset playWithContent（回到默认关闭）', `ops=${JSON.stringify(m2.ops)} revision=${m2.revision}`)
    } else {
      fail('G8 再次点击 → form.mutate 写入 unset playWithContent（回到默认关闭）', `mutations=${JSON.stringify(formStore.mutations)} value=${safeStr(formStore.getSnapshot().value && formStore.getSnapshot().value.playWithContent)}`)
    }
    sw = findSwitch()
    if (sw && sw.getAttribute('aria-checked') === 'false') pass('G9 取消后开关回到 aria-checked=false', '')
    else fail('G9 取消后开关回到 aria-checked=false', `aria-checked=${sw ? safeStr(sw.getAttribute('aria-checked')) : '无'}`)

    formStore.failNext = true
    await click()
    const snapAfterFail = formStore.getSnapshot()
    sw = findSwitch()
    if (snapAfterFail.value.playWithContent !== true && sw && sw.getAttribute('aria-checked') === 'false') pass('G10 保存失败（mutate 返回 false）：表单值不变、开关保持 false、不抛异常', `mutations=${formStore.mutations.length}`)
    else fail('G10 保存失败（mutate 返回 false）：表单值不变、开关保持 false、不抛异常', `value=${safeStr(snapAfterFail.value.playWithContent)} aria-checked=${sw ? safeStr(sw.getAttribute('aria-checked')) : '无'}`)

    const before = formStore.listeners.size
    handle.unmount()
    handle.flush()
    if (formStore.listeners.size <= before) pass('G11 卸载设置页：表单订阅清理无残留', `卸载前 listener=${before} 卸载后=${formStore.listeners.size}`)
    else fail('G11 卸载设置页：表单订阅清理无残留', `卸载前 listener=${before} 卸载后=${formStore.listeners.size}`)
    let threw = false
    try { formStore.notify() } catch { threw = true }
    if (!threw) pass('G12 卸载后表单通知不再抛错（监听器已解绑）', '')
    else fail('G12 卸载后表单通知不再抛错（监听器已解绑）', 'notify 抛出异常')

    if (icon && typeof icon.Component === 'function') {
      const ih = mini.mount(icon.Component, { size: 16, active: false })
      ih.flush()
      const svgEl = [...ih.hostEls.values()].find((el) => String(el.tagName).toLowerCase() === 'svg')
      if (svgEl && svgEl.getAttribute('width') === '16' && svgEl.getAttribute('height') === '16') pass('G13 设置图标渲染 16×16 svg（跟随 size prop）', `width=${svgEl.getAttribute('width')} height=${svgEl.getAttribute('height')}`)
      else fail('G13 设置图标渲染 16×16 svg（跟随 size prop）', `svg=${!!svgEl} ${svgEl ? `width=${safeStr(svgEl.getAttribute('width'))} height=${safeStr(svgEl.getAttribute('height'))}` : ''}`)
      ih.unmount()
    }
    handle.unmount()
  } else {
    fail('G4 设置组件 inject props 完整', 'spec.inject 不是函数')
  }
}

async function runUxScenarios({ dock, mini, spy, dom, scheduler, clock, sandbox }) {
  const Component = dock.Component
  const REDUCED_QUERY = '(prefers-reduced-motion: reduce)'
  const CARD_W = 800
  const CARD_H = 120
  const ACTIVE_EVENTS = ['input', 'keydown', 'paste', 'drop', 'dragenter', 'compositionstart', 'pointerdown']
  const px = (v) => {
    const m = /^(-?\d+(?:\.\d+)?)px$/.exec(String(v == null ? '' : v))
    return m ? Number(m[1]) : NaN
  }

  function resetCard(w = CARD_W, h = CARD_H) {
    for (const el of dom.selectorCache.values()) el.__rect = { width: w, height: h }
    dom.cardEl.__rect = { width: w, height: h }
    dom.seatEl.__rect = { width: w, height: h }
    dom.inputEl.__rect = { width: w, height: h }
  }
  function setCardRect(w, h) {
    dom.cardEl.__rect = { width: w, height: h }
    dom.seatEl.__rect = { width: w, height: h }
    dom.inputEl.__rect = { width: w, height: h }
  }

  function makeRunner(opts = {}) {
    const state = { draft: '', phase: 'plain', attachmentIds: [], ...(opts.input || {}) }
    const playWithContent = opts.playWithContent === true
    const props = {
      sessionId: opts.sessionId || 'verify-ux',
      useInput: (sel) => sel(state),
      readPlayWithContent: () => playWithContent,
      subscribePlayWithContent: () => () => {},
    }
    let handle
    try {
      handle = mini.mount(Component, props)
    } catch (err) {
      scheduler.recordError('pump', err)
      return null
    }
    async function tick() {
      await Promise.resolve()
      await Promise.resolve()
    }
    async function stepFrame(dt = 16.667) {
      clock.now += dt
      try {
        scheduler.runTimers()
        scheduler.runRaf()
        handle.flush()
      } catch (err) {
        scheduler.recordError('pump', err)
      }
      await tick()
      try {
        handle.flush()
      } catch (err) {
        scheduler.recordError('pump', err)
      }
    }
    async function pump(ms) {
      const end = clock.now + ms
      while (clock.now + 1e-6 < end) await stepFrame(Math.min(16.667, end - clock.now))
    }
    async function waitUntil(pred, maxMs = 8000) {
      const end = clock.now + maxMs
      while (clock.now < end && !pred()) await stepFrame()
      return pred()
    }
    const hosts = () => [...handle.hostEls.values()].filter(Boolean)
    const rootEl = () => hosts().find((el) => el.hasAttribute('data-lake-decoration')) || null
    const canvasEl = () => hosts().find((el) => el.hasAttribute('data-lake-canvas')) || null
    const actorEl = () => hosts().find((el) => el.hasAttribute('data-lake-actor')) || null
    const clipEl = () => hosts().find((el) => el.hasAttribute('data-lake-clip')) || null
    const ctrl = () => {
      const rec = spy.controllers[spy.controllers.length - 1]
      return rec ? rec.inst : null
    }
    function dispatch(type, extra = {}) {
      const ev = dom.makeEvent(type, { target: dom.inputEl, ...extra })
      dom.document.dispatchEvent(ev)
      return ev
    }
    function fireWindow(type) {
      const set = dom.windowRef.__listeners.get(type)
      if (set) for (const fn of [...set]) fn.call(dom.windowRef, dom.makeEvent(type, { target: sandbox }))
    }
    function notifyMutations(attributeName) {
      dom.notifyMutationObservers(dom.document.body, attributeName)
    }
    function setInput(patch) {
      Object.assign(state, patch)
      handle.rerender({ ...props })
      handle.flush()
    }
    return {
      handle,
      pump,
      stepFrame,
      waitUntil,
      hosts,
      rootEl,
      canvasEl,
      actorEl,
      ctrl,
      dispatch,
      fireWindow,
      notifyMutations,
      setInput,
      get state() {
        return state
      },
      unmount: () => handle.unmount(),
    }
  }

  async function mountRunner(opts = {}) {
    const before = spy.controllers.length
    const r = makeRunner(opts)
    if (!r) return { r: null, ok: false }
    await r.pump(80)
    return { r, ok: spy.controllers.length > before }
  }

  async function block(label, fn) {
    try {
      await fn()
    } catch (err) {
      fail(`${label}（场景异常）`, err && err.stack ? String(err.stack).split('\n').slice(0, 3).join(' | ') : String(err))
    }
    resetCard()
    dom.setComputedBorderRadius(null)
    sandbox.devicePixelRatio = 1
  }

  // ---- E1-E8 挂载、布局契约、尺寸/圆角/DPR 测量 ----
  await block('E1-E8 布局与测量', async () => {
    resetCard()
    dom.setComputedBorderRadius(null)
    const { r, ok } = await mountRunner({ sessionId: 'verify-ux-layout' })
    if (!ok) {
      fail('E1 根 div 内联样式契约', '组件挂载 80ms 内未创建 Controller')
      return
    }
    const root = r.rootEl()
    const canvas = r.canvasEl()
    const ctrl = r.ctrl()
    {
      const s = root ? root.style : null
      const cond = {
        'data-lake-decoration 存在': !!root && root.hasAttribute('data-lake-decoration'),
        "aria-hidden='true'": !!root && root.getAttribute('aria-hidden') === 'true',
        'position=absolute': !!s && s.position === 'absolute',
        'left=0': !!s && String(s.left) === '0',
        'top=0': !!s && String(s.top) === '0',
        'display=none': !!s && s.display === 'none',
        "opacity='0'": !!s && s.opacity === '0',
        'overflow=visible': !!s && s.overflow === 'visible',
        'pointerEvents=none': !!s && s.pointerEvents === 'none',
        'borderRadius=16px': !!s && s.borderRadius === '16px',
        'width=800px': !!s && s.width === '800px',
        'height=120px': !!s && s.height === '120px',
      }
      const bad = Object.keys(cond).filter((k) => !cond[k])
      if (bad.length === 0) {
        pass('E1 根 div 内联样式契约（绝对定位/0,0/display none/overflow visible/pointer-events none/16px/800×120）', `width=${s.width} height=${s.height} borderRadius=${s.borderRadius} display=${s.display}`)
      } else {
        fail('E1 根 div 内联样式契约', `不满足：${bad.join('；')}；实际 style=${JSON.stringify({ position: s && s.position, left: s && s.left, top: s && s.top, display: s && s.display, overflow: s && s.overflow, pointerEvents: s && s.pointerEvents, width: s && s.width, height: s && s.height, borderRadius: s && s.borderRadius })}`)
      }
    }
    {
      const hs = r.hosts()
      const cs = canvas ? canvas.style : null
      const actor = r.actorEl ? r.actorEl() : null
      const acts = actor ? actor.style : null
      const svg = hs.find((el) => el.hasAttribute('data-lake-defs')) || null
      const clipCount = hs.filter((el) => el.hasAttribute('data-lake-clip')).length
      const svgStyle = svg ? svg.style : null
      const cond = {
        '主机节点数为 16（root+svg+defs+filter+10 原语+2 canvas）': hs.length === 16,
        '不再存在 data-lake-clip': clipCount === 0,
        'root 子节点依次为 svg/canvas/actor': !!root && root.children.length === 3 && root.children[0] === svg && root.children[1] === canvas && root.children[2] === actor,
        'data-lake-defs 是 svg': !!svg && svg.tagName === 'SVG' && svg.hasAttribute('data-lake-defs'),
        "svg aria-hidden='true'": !!svg && svg.getAttribute('aria-hidden') === 'true',
        "svg focusable='false'": !!svg && svg.getAttribute('focusable') === 'false',
        'svg.position=absolute': !!svgStyle && svgStyle.position === 'absolute',
        'svg.left/top=0': !!svgStyle && String(svgStyle.left) === '0' && String(svgStyle.top) === '0',
        "svg.width/height='0px'": !!svgStyle && svgStyle.width === '0px' && svgStyle.height === '0px',
        'svg.overflow=hidden': !!svgStyle && svgStyle.overflow === 'hidden',
        'svg.pointerEvents=none': !!svgStyle && svgStyle.pointerEvents === 'none',
        'svg 内为 defs > filter': !!svg && svg.children.length === 1 && svg.children[0].tagName === 'DEFS' && svg.children[0].children.length === 1 && svg.children[0].children[0].tagName === 'FILTER',
        'data-lake-canvas 存在': !!canvas && canvas.hasAttribute('data-lake-canvas'),
        'data-lake-actor 存在': !!actor && actor.hasAttribute('data-lake-actor'),
        'canvas.position=absolute': !!cs && cs.position === 'absolute',
        'canvas.left=0': !!cs && String(cs.left) === '0',
        'canvas.top=-56': !!cs && px(cs.top) === -OVERHANG,
        "canvas.width='100%'": !!cs && cs.width === '100%',
        "canvas.height='calc(100% + 56px)'": !!cs && cs.height === `calc(100% + ${OVERHANG}px)`,
        'canvas.display=block': !!cs && cs.display === 'block',
        'canvas.pointerEvents=none': !!cs && cs.pointerEvents === 'none',
        'actor canvas 尺寸与 lake 一致且不拦截指针': !!acts && acts.position === 'absolute' && String(acts.left) === '0' && px(acts.top) === -OVERHANG && acts.width === '100%' && acts.height === `calc(100% + ${OVERHANG}px)` && acts.display === 'block' && acts.pointerEvents === 'none',
      }
      const bad = Object.keys(cond).filter((k) => !cond[k])
      if (bad.length === 0) {
        pass('E2 root→(svg[defs[filter]] + lake/actor 双 canvas)，无 clip；canvas 向上超出 56px 且不拦截指针', `canvas top=${cs.top} width=${cs.width} height=${cs.height} hosts=${hs.length}`)
      } else {
        fail('E2 root→(svg[defs[filter]] + lake/actor 双 canvas)，无 clip；canvas 向上超出 56px 且不拦截指针', `不满足：${bad.join('；')}；hosts=${hs.length} children=${root ? root.children.map((c) => c.tagName).join(',') : '无'} canvasStyle=${JSON.stringify({ top: cs && cs.top, left: cs && cs.left, width: cs && cs.width, height: cs && cs.height, display: cs && cs.display })}`)
      }
    }
    {
      // 根节点背景透明；隐藏态 backdropFilter 显式 'none'（无 clip 容器，折射滤镜由 svg filter 承担）
      const s = root ? root.style : null
      const bf = s ? (s.backdropFilter || '') : ''
      const wbf = s ? (s.webkitBackdropFilter || '') : ''
      if (s && s.background === 'transparent' && bf === 'none' && wbf === 'none') {
        pass("E1b 根节点 background=transparent，隐藏态 backdropFilter/webkitBackdropFilter='none'", `background=${s.background} backdropFilter=${bf} webkit=${wbf}`)
      } else {
        fail("E1b 根节点 background=transparent，隐藏态 backdropFilter/webkitBackdropFilter='none'", `background=${JSON.stringify(s && s.background)} backdropFilter=${JSON.stringify(bf)} webkit=${JSON.stringify(wbf)}`)
      }
    }
    {
      const rec = spy.controllers[spy.controllers.length - 1]
      const so = spy.setOptions.filter((x) => x.t >= rec.t && x.opts && x.opts.borderRadius === FALLBACK_RADIUS)
      const rz = spy.resizes.find((x) => x.w === CARD_W && x.h === CARD_H && x.radius === FALLBACK_RADIUS)
      if (so.length >= 1 && rz && rz.dpr === 1) {
        pass('E3 挂载测量：root 800×120、radius=16px → setOptions({borderRadius:16}) + resize(800,120,1,16)', `setOptions=${so.length} 次；resize=${rz.w}×${rz.h}@${rz.dpr} r=${rz.radius}`)
      } else {
        fail('E3 挂载测量：root 800×120、radius=16px → setOptions({borderRadius:16}) + resize(800,120,1,16)', `setOptions(borderRadius=16)=${so.length}；resize=${spy.resizes.map((x) => `${x.w}×${x.h}@${x.dpr} r=${x.radius}`).join(' | ') || '无'}`)
      }
    }
    {
      const rMark = spy.resizes.length
      const oMark = spy.setOptions.length
      setCardRect(600.9, 160.4)
      dom.notifyResizeObservers()
      r.handle.flush()
      await r.pump(34)
      const rz = spy.resizes.slice(rMark).find((x) => x.w === 600 && x.h === 160)
      const so = spy.setOptions.slice(oMark).find((x) => x.opts && x.opts.borderRadius === FALLBACK_RADIUS)
      const s = root.style
      if (rz && so && s.width === '600px' && s.height === '160px') {
        pass('E4 卡片尺寸变化经 ResizeObserver：root 600×160 且 ctrl.resize(600,160,1,16)', `resize=${rz.w}×${rz.h}@${rz.dpr} r=${rz.radius}；setOptions=${so.opts.borderRadius}`)
      } else {
        fail('E4 卡片尺寸变化经 ResizeObserver：root 600×160 且 ctrl.resize(600,160,1,16)', `root=${s.width}×${s.height}；resize=${spy.resizes.slice(rMark).map((x) => `${x.w}×${x.h}@${x.dpr} r=${x.radius}`).join(' | ') || '无'}；setOptions=${spy.setOptions.slice(oMark).map((x) => JSON.stringify(x.opts)).join(' | ') || '无'}`)
      }
    }
    {
      dom.setComputedBorderRadius('12px')
      const rMark = spy.resizes.length
      const oMark = spy.setOptions.length
      setCardRect(600, 160)
      dom.notifyResizeObservers()
      r.handle.flush()
      await r.pump(34)
      const rz12 = spy.resizes.slice(rMark).find((x) => x.radius === 12)
      const o12 = spy.setOptions.slice(oMark).find((x) => x.opts && x.opts.borderRadius === 12)
      const s12 = root.style.borderRadius
      dom.setComputedBorderRadius('abc')
      const rMark2 = spy.resizes.length
      setCardRect(600, 160)
      dom.notifyResizeObservers()
      r.handle.flush()
      await r.pump(34)
      const rz16 = spy.resizes.slice(rMark2).find((x) => x.radius === FALLBACK_RADIUS)
      const s16 = root.style.borderRadius
      dom.setComputedBorderRadius(null)
      if (rz12 && o12 && s12 === '12px' && rz16 && s16 === '16px') {
        pass("E5 卡片圆角取自 getComputedStyle：12px 被采用（root 12px / setOptions / resize r=12），非法值回退 16px", `12px→${s12}；非法→${s16}`)
      } else {
        fail('E5 卡片圆角取自 getComputedStyle：12px 被采用，非法值回退 16px', `12px: resize=${!!rz12} setOptions=${!!o12} root=${s12}；非法: resize(r=16)=${!!rz16} root=${s16}`)
      }
    }
    {
      sandbox.devicePixelRatio = 3.5
      const rMark = spy.resizes.length
      setCardRect(700, 130)
      dom.notifyResizeObservers()
      r.handle.flush()
      await r.pump(34)
      const rz = spy.resizes.slice(rMark).find((x) => x.w === 700 && x.dpr === 2)
      sandbox.devicePixelRatio = 1
      if (rz) {
        pass('E6 devicePixelRatio 上限 2：dpr=3.5 时 ctrl.resize(700,130,2,16)', `resize=${rz.w}×${rz.h}@${rz.dpr} r=${rz.radius}`)
      } else {
        fail('E6 devicePixelRatio 上限 2：dpr=3.5 时 ctrl.resize(700,130,2,16)', `resize=${spy.resizes.slice(rMark).map((x) => `${x.w}×${x.h}@${x.dpr} r=${x.radius}`).join(' | ') || '无'}`)
      }
    }
    {
      setCardRect(650, 140)
      const rMark = spy.resizes.length
      r.fireWindow('resize')
      r.handle.flush()
      await r.pump(34)
      const rz = spy.resizes.slice(rMark).find((x) => x.w === 650 && x.h === 140)
      const s = root.style
      if (rz && s.width === '650px' && s.height === '140px') {
        pass('E7 window resize 事件触发重测：root 650×140 且 ctrl.resize(650,140,1,16)', `resize=${rz.w}×${rz.h}@${rz.dpr} r=${rz.radius}`)
      } else {
        fail('E7 window resize 事件触发重测：root 650×140 且 ctrl.resize(650,140,1,16)', `root=${s.width}×${s.height}；resize=${spy.resizes.slice(rMark).map((x) => `${x.w}×${x.h}@${x.dpr} r=${x.radius}`).join(' | ') || '无'}`)
      }
    }
    {
      const rMark = spy.resizes.length
      setCardRect(0, 0)
      dom.notifyResizeObservers()
      r.handle.flush()
      await r.pump(34)
      const noResize = spy.resizes.length === rMark
      const s = root.style
      if (noResize && s.width === '650px' && s.height === '140px') {
        pass('E8 卡片 0×0 时保持上次尺寸（不 resize、不改 root 尺寸）', `root=${s.width}×${s.height}`)
      } else {
        fail('E8 卡片 0×0 时保持上次尺寸（不 resize、不改 root 尺寸）', `resize 新增 ${spy.resizes.length - rMark} 次；root=${s.width}×${s.height}`)
      }
    }
    r.unmount()
    await r.pump(30)
    void ctrl
  })

  // ---- E9-E15 相位时间线：空闲 3s → 3s 渐显 → 输入 800ms 渐隐 → 隐藏重置 → 二次空闲重显 ----
  await block('E9-E15 相位时间线', async () => {
    resetCard()
    dom.setComputedBorderRadius(null)
    sandbox.devicePixelRatio = 1
    const { r, ok } = await mountRunner({ sessionId: 'verify-ux-phase' })
    if (!ok) {
      fail('E9 空闲 3s 前 display=none、UD=0、无可视帧', '未创建控制器')
      return
    }
    const rec = spy.controllers[spy.controllers.length - 1]
    const ctrl = r.ctrl()
    const root = r.rootEl()
    const t0 = rec.t
    const guardT = t0 + IDLE_MS - 300
    // 起点采样：t0 后第一帧
    await r.pump(80)
    const idleDisplay = root.style.display
    if (clock.now < guardT) await r.pump(guardT - clock.now)
    {
      const earlyVisible = spy.renders.filter((x) => x.t >= t0 && x.t <= guardT && x.visible).length
      const earlyRise = spy.freezes.filter((x) => x.ctrl === ctrl && x.t >= t0 && x.t <= guardT && x.UD > 0.001).length
      const idleOpacity = root.style.opacity
      const idleTransition = root.style.transition || ''
      if (idleDisplay === 'none' && root.style.display === 'none' && idleOpacity === '0' && !idleTransition && ctrl.UD === 0 && ctrl.ZC === 0 && earlyVisible === 0 && earlyRise === 0) {
        pass('E9 空闲 3000ms 前 display=none、opacity=0、无 transition、UD=0、无可视帧/渲染', `检查点 t=${Math.round(clock.now - t0)}ms(相对控制器创建)；display=${idleDisplay} opacity=${idleOpacity} transition=${JSON.stringify(idleTransition)}`)
      } else {
        fail('E9 空闲 3000ms 前 display=none、opacity=0、无 transition、UD=0、无可视帧/渲染', `t=${Math.round(clock.now - t0)}ms display=${root.style.display}(初始 ${idleDisplay}) opacity=${JSON.stringify(idleOpacity)} transition=${JSON.stringify(idleTransition)} UD=${round(ctrl.UD)} ZC=${round(ctrl.ZC)} earlyVisible=${earlyVisible} earlyRise=${earlyRise}`)
      }
    }
    // E10：空闲 3s 后 display=block，opacity 走 3000ms linear CSS transition（目标 1），rAF 同步推进 UD
    await r.pump(Math.max(0, t0 + IDLE_MS + 800 - clock.now))
    {
      const s = root.style
      const trans = s.transition || s.transitionProperty || ''
      const expectTrans = `opacity ${FREEZE_MS}ms linear`
      const cond = {
        'display=block': s.display === 'block',
        'UD∈(0.15,0.75)': ctrl.UD > 0.15 && ctrl.UD < 0.75,
        'ZC=0': ctrl.ZC === 0,
        [`transition='${expectTrans}'`]: trans === expectTrans,
        "opacity='1'(目标)": s.opacity === '1',
        'width=800px/height=120px': s.width === '800px' && s.height === '120px',
      }
      const bad = Object.keys(cond).filter((k) => !cond[k])
      if (bad.length === 0) {
        pass(`E10 空闲 3s 后 display=block，opacity 0→1 走 ${FREEZE_MS}ms linear CSS transition（~800ms 时 UD∈(0.15,0.75)），root 尺寸保持卡片尺寸`, `t≈${Math.round(clock.now - t0)}ms UD=${round(ctrl.UD)} ZC=${round(ctrl.ZC)} display=${s.display} transition=${JSON.stringify(trans)} opacity=${s.opacity} width=${s.width} height=${s.height}`)
      } else {
        fail(`E10 空闲 3s 后 display=block，opacity 0→1 走 ${FREEZE_MS}ms linear CSS transition（~800ms 时 UD∈(0.15,0.75)），root 尺寸保持卡片尺寸`, `不满足：${bad.join('；')}；t≈${Math.round(clock.now - t0)}ms display=${s.display} UD=${round(ctrl.UD)} ZC=${round(ctrl.ZC)} width=${s.width} height=${s.height} transition=${JSON.stringify(trans)} opacity=${JSON.stringify(s.opacity)}`)
      }
    }
    // E11：3s 线性渐显到 1
    await r.pump(Math.max(0, t0 + IDLE_MS + FREEZE_MS + 100 - clock.now))
    {
      const fz = spy.freezes.filter((x) => x.ctrl === ctrl && x.t >= t0)
      const fRise = fz.find((x) => x.UD > 0.02)
      const fFull = fz.find((x) => x.UD >= 0.99)
      const onset = fRise ? fRise.t - t0 : null
      const ramp = fRise && fFull ? fFull.t - fRise.t : null
      let maxDev = 0
      let midCount = 0
      if (fRise && fFull) {
        for (const x of fz) {
          if (x.t > fRise.t && x.t < fFull.t && x.UD > 0.02 && x.UD < 0.99) {
            midCount++
            maxDev = Math.max(maxDev, Math.abs(x.UD - (x.t - fRise.t) / (fFull.t - fRise.t)))
          }
        }
      }
      if (ctrl.UD >= 0.99 && onset != null && onset >= 2700 && onset <= 3600 && ramp != null && ramp >= 2200 && ramp <= 3900 && midCount >= 20 && maxDev <= 0.12) {
        pass('E11 空闲 3s 后线性渐显到 UD≈1（3s 全程）：起始延迟≈3s、0.02→0.99≈2.9s、线性偏差≤0.12', `onset≈${Math.round(onset)}ms；ramp≈${Math.round(ramp)}ms；中间样本 ${midCount} 个；最大偏差 ${round(maxDev)}；UD=${round(ctrl.UD)}`)
      } else {
        fail('E11 空闲 3s 后线性渐显到 UD≈1（3s 全程）', `UD=${round(ctrl.UD)} onset=${onset == null ? '无' : Math.round(onset) + 'ms'} ramp=${ramp == null ? '无' : Math.round(ramp) + 'ms'} 中间样本=${midCount} 最大偏差=${round(maxDev)} freeze=${fz.length} 次`)
      }
    }
    // E12：输入触发渐隐，中段检查
    const tInput = clock.now
    const fMarkInput = spy.freezes.length
    r.dispatch('input')
    await r.pump(400)
    {
      const s = root.style
      const expectTrans = `opacity ${FADE_MS}ms linear`
      const cond = {
        'display=block': s.display === 'block',
        'ZC∈(0.2,0.9)': ctrl.ZC > 0.2 && ctrl.ZC < 0.9,
        'UD>=0.99': ctrl.UD >= 0.99,
        [`transition='${expectTrans}'`]: (s.transition || '') === expectTrans,
        "opacity='0'(目标)": s.opacity === '0',
        'width=800px/height=120px': s.width === '800px' && s.height === '120px',
      }
      const bad = Object.keys(cond).filter((k) => !cond[k])
      if (bad.length === 0) {
        pass(`E12 输入后渐隐中（~400ms ZC∈(0.2,0.9)）：display 保持 block、opacity 走 ${FADE_MS}ms linear transition 到 0、UD 保持 1、尺寸不变`, `+400ms ZC=${round(ctrl.ZC)} UD=${round(ctrl.UD)} display=${s.display} transition=${JSON.stringify(s.transition)} opacity=${s.opacity} width=${s.width} height=${s.height}`)
      } else {
        fail(`E12 输入后渐隐中（~400ms ZC∈(0.2,0.9)）：display 保持 block、opacity 走 ${FADE_MS}ms linear transition 到 0、UD 保持 1、尺寸不变`, `不满足：${bad.join('；')}；+400ms ZC=${round(ctrl.ZC)} UD=${round(ctrl.UD)} display=${s.display} transition=${JSON.stringify(s.transition)} opacity=${JSON.stringify(s.opacity)} width=${s.width} height=${s.height}`)
      }
    }
    // E13：渐隐完成、显示隐藏、重置
    await r.pump(900)
    {
      const fz = spy.freezes.slice(fMarkInput).filter((x) => x.ctrl === ctrl && x.t >= tInput)
      const zRise = fz.find((x) => x.ZC > 0.02)
      const zEnd = fz.find((x) => x.UD <= 0.001 && x.ZC <= 0.001 && x.t > (zRise ? zRise.t : 1e15))
      const ramp = zRise && zEnd ? zEnd.t - zRise.t : null
      let maxDev = 0
      let midCount = 0
      if (zRise && zEnd) {
        for (const x of fz) {
          if (x.t > zRise.t && x.t < zEnd.t && x.ZC > 0.02 && x.ZC < 0.99) {
            midCount++
            maxDev = Math.max(maxDev, Math.abs(x.ZC - (x.t - zRise.t) / (zEnd.t - zRise.t)))
          }
        }
      }
      const ended = root.style.display === 'none' && root.style.opacity === '0' && ctrl.UD <= 0.001 && ctrl.ZC <= 0.001 && root.style.width === '800px' && root.style.height === '120px' && (root.style.transition || '') === `opacity ${FADE_MS}ms linear`
      if (ramp != null && ramp >= 650 && ramp <= 950 && midCount >= 10 && maxDev <= 0.15 && ended) {
        pass(`E13 输入后 ~800ms 线性渐隐（transition ${FADE_MS}ms linear 到 opacity 0，隐藏计时 ${FADE_MS}+60ms）到 ZC=1，随后 display=none、opacity=0、UD=0/ZC=0 重置、root 尺寸保留`, `ramp≈${Math.round(ramp)}ms；中间样本 ${midCount} 个；最大偏差 ${round(maxDev)}；结束 display=${root.style.display} opacity=${root.style.opacity} transition=${JSON.stringify(root.style.transition)} UD=${round(ctrl.UD)} ZC=${round(ctrl.ZC)} width=${root.style.width} height=${root.style.height}`)
      } else {
        fail(`E13 输入后 ~800ms 线性渐隐（transition ${FADE_MS}ms linear 到 opacity 0，隐藏计时 ${FADE_MS}+60ms）到 ZC=1，随后 display=none、opacity=0、UD=0/ZC=0 重置`, `ramp=${ramp == null ? '无' : Math.round(ramp) + 'ms'} 中间样本=${midCount} 最大偏差=${round(maxDev)} display=${root.style.display} opacity=${JSON.stringify(root.style.opacity)} transition=${JSON.stringify(root.style.transition)} UD=${round(ctrl.UD)} ZC=${round(ctrl.ZC)} width=${root.style.width} height=${root.style.height}`)
      }
    }
    // E14：渐隐结束后 0.8s~ 内不再自动重显（空闲计时从交互起算，重置后约 2.2s 才到 3s）
    {
      const resetCall = spy.freezes.slice(fMarkInput).filter((x) => x.t >= tInput && x.UD <= 0.001 && x.ZC <= 0.001).slice(-1)[0]
      const tReset = resetCall ? resetCall.t : clock.now
      if (clock.now < tReset + 1500) await r.pump(tReset + 1500 - clock.now)
      const tooEarly = spy.freezes.filter((x) => x.ctrl === ctrl && x.t > tReset && x.UD > 0.02).length
      if (tooEarly === 0 && root.style.display === 'none' && root.style.opacity === '0' && ctrl.UD <= 0.001) {
        pass('E14 隐藏后不立即重显（reset+1.5s 内仍 display=none、opacity=0，空闲 3s 从交互时刻起算）', `tReset≈${Math.round(tReset - t0)}ms(相对创建)；重显类 freeze=${tooEarly}`)
      } else {
        fail('E14 隐藏后不立即重显（reset+1.5s 内仍 display=none、opacity=0）', `display=${root.style.display} opacity=${JSON.stringify(root.style.opacity)} UD=${round(ctrl.UD)} 重显类 freeze=${tooEarly} t=${Math.round(clock.now - tReset)}ms(reset 后)`)
      }
      // E15：到 reset+2.8s 应已重新开始渐显（reset+2.22s 起）
      await r.pump(Math.max(0, tReset + 2800 - clock.now))
      const fz2 = spy.freezes.filter((x) => x.ctrl === ctrl && x.t > tReset + 100 && x.UD > 0.02)
      const onset2 = fz2.length ? fz2[0].t - tReset : null
      await r.pump(Math.max(0, tReset + 3400 - clock.now))
      if (onset2 != null && onset2 >= 1900 && onset2 <= 2800 && root.style.display === 'block' && root.style.opacity === '1' && (root.style.transition || '') === `opacity ${FREEZE_MS}ms linear` && ctrl.UD > 0.02) {
        pass(`E15 二次空闲重显：reset 后约 2.2s 再渐显（= 交互后 3s 空闲），reset+3.4s 时 display=block、opacity=1、transition='opacity ${FREEZE_MS}ms linear' 且 UD>0`, `onset≈${Math.round(onset2)}ms(reset 后)；t=${Math.round(clock.now - tReset)}ms display=${root.style.display} opacity=${root.style.opacity} transition=${JSON.stringify(root.style.transition)} UD=${round(ctrl.UD)}`)
      } else {
        fail(`E15 二次空闲重显：reset 后约 2.2s 再渐显，reset+3.4s 时 display=block、opacity=1、transition='opacity ${FREEZE_MS}ms linear' 且 UD>0`, `onset=${onset2 == null ? '无' : Math.round(onset2) + 'ms'} display=${root.style.display} opacity=${JSON.stringify(root.style.opacity)} transition=${JSON.stringify(root.style.transition)} UD=${round(ctrl.UD)}`)
      }
    }
    r.unmount()
    await r.pump(30)
  })

  // ---- E16-E19 监听与交互语义 ----
  await block('E16-E19 监听与交互语义', async () => {
    resetCard()
    dom.setComputedBorderRadius(null)
    const { r, ok } = await mountRunner({ sessionId: 'verify-ux-listeners' })
    if (!ok) {
      fail('E16 document 上注册 7 类活动监听（capture）', '未创建控制器')
      return
    }
    const ctrl = r.ctrl()
    const root = r.rootEl()
    const dl = dom.document.__listeners
    const cap = dom.document.__captureTypes
    {
      const missing = ACTIVE_EVENTS.filter((t) => !dl.get(t) || dl.get(t).size !== 1)
      const notCapture = ACTIVE_EVENTS.filter((t) => !cap.has(t))
      const unexpected = ['focusin', 'focusout', 'beforeinput'].filter((t) => dl.get(t) && dl.get(t).size > 0)
      const extra = [...dl.keys()].filter((t) => !ACTIVE_EVENTS.includes(t) && dl.get(t).size > 0)
      if (missing.length === 0 && notCapture.length === 0 && unexpected.length === 0 && extra.length === 0) {
        pass('E16 document 上以 capture=true 注册 7 类活动监听（input/keydown/paste/drop/dragenter/compositionstart/pointerdown），无 focusin/focusout/beforeinput 等额外监听', ACTIVE_EVENTS.map((t) => `${t}:${dl.get(t).size}(capture=${cap.has(t)})`).join(' '))
      } else {
        fail('E16 document 上以 capture=true 注册 7 类活动监听', `missing=${missing.join(',') || '无'} 非capture=${notCapture.join(',') || '无'} 意外监听=${unexpected.join(',') || '无'} 额外=${extra.join(',') || '无'}`)
      }
    }
    // E17：可见态下 focusin/focusout/beforeinput 不影响动画
    await r.waitUntil(() => ctrl.UD >= 0.99 && ctrl.ZC <= 0.001, 9000)
    {
      const zMark = spy.freezes.length
      r.dispatch('focusin', { target: dom.inputEl })
      r.dispatch('focusout', { target: dom.inputEl })
      r.dispatch('beforeinput', { target: dom.inputEl, inputType: 'insertText' })
      r.dispatch('keyup', { target: dom.inputEl, key: 'a' })
      await r.pump(300)
      const zAfter = spy.freezes.slice(zMark).filter((x) => x.ctrl === ctrl && x.ZC > 0.001).length
      if (ctrl.UD >= 0.99 && ctrl.ZC <= 0.001 && root.style.display === 'block' && zAfter === 0) {
        pass('E17 可见态下 focusin/focusout/beforeinput/keyup 不触发渐隐（ZC 保持 0）', `UD=${round(ctrl.UD)} ZC=${round(ctrl.ZC)} display=${root.style.display}`)
      } else {
        fail('E17 可见态下 focusin/focusout/beforeinput/keyup 不触发渐隐（ZC 保持 0）', `UD=${round(ctrl.UD)} ZC=${round(ctrl.ZC)} display=${root.style.display} 期间 ZC>0 的 freeze=${zAfter}`)
      }
    }
    // E18：卡片外目标的事件不触发
    {
      const zMark = spy.freezes.length
      for (const t of ACTIVE_EVENTS) r.dispatch(t, { target: dom.document.body, key: 'a', clipboardData: { getData: () => 'a' }, dataTransfer: {} })
      await r.pump(300)
      const zAfter = spy.freezes.slice(zMark).filter((x) => x.ctrl === ctrl && x.ZC > 0.001).length
      if (ctrl.UD >= 0.99 && ctrl.ZC <= 0.001 && root.style.display === 'block' && zAfter === 0) {
        pass('E18 卡片外目标（body）的活动事件不触发渐隐', `ZC=${round(ctrl.ZC)} 期间 ZC>0 的 freeze=${zAfter}`)
      } else {
        fail('E18 卡片外目标（body）的活动事件不触发渐隐', `UD=${round(ctrl.UD)} ZC=${round(ctrl.ZC)} display=${root.style.display} 期间 ZC>0 的 freeze=${zAfter}`)
      }
    }
    // E19：7 类活动事件（卡片内目标）各自触发渐隐
    {
      const res = []
      for (let i = 0; i < ACTIVE_EVENTS.length; i++) {
        const type = ACTIVE_EVENTS[i]
        const shown = await r.waitUntil(() => root.style.display === 'block', 7000)
        const tEvt = clock.now
        r.dispatch(type, { target: dom.inputEl, key: 'a', clipboardData: { getData: () => 'a' }, dataTransfer: {} })
        await r.pump(150)
        const zc = ctrl.ZC
        const sawFade = spy.freezes.some((x) => x.ctrl === ctrl && x.t >= tEvt && x.ZC > 0.02)
        res.push({ type, shown, zc: round(zc), ok: shown && sawFade && zc > 0.05 && zc < 0.99 && root.style.display === 'block' })
        await r.waitUntil(() => root.style.display === 'none' && ctrl.UD <= 0.001 && ctrl.ZC <= 0.001, 3000)
      }
      const bad = res.filter((x) => !x.ok)
      if (bad.length === 0) {
        pass('E19 7 类活动事件（卡片内目标）均触发渐隐', res.map((x) => `${x.type}:ZC=${x.zc}`).join(' '))
      } else {
        fail('E19 7 类活动事件（卡片内目标）均触发渐隐', `未触发：${bad.map((x) => `${x.type}(ZC=${x.zc},shown=${x.shown})`).join(' ')}`)
      }
    }
    r.unmount()
    await r.pump(30)
  })

  // ---- E20-E22 资格判定 · draft ----
  await block('E20-E22 资格判定 · draft', async () => {
    resetCard()
    dom.setComputedBorderRadius(null)
    const { r, ok } = await mountRunner({ sessionId: 'verify-ux-draft', input: { draft: '你好', phase: 'plain', attachmentIds: [] } })
    if (!ok) {
      fail('E20 draft 非空：空闲 3.4s 也不显示', '未创建控制器')
      return
    }
    const rec = spy.controllers[spy.controllers.length - 1]
    const ctrl = r.ctrl()
    const root = r.rootEl()
    const t0 = rec.t
    await r.pump(Math.max(0, t0 + 3400 - clock.now))
    {
      const shownF = spy.freezes.filter((x) => x.ctrl === ctrl && x.UD > 0.02).length
      if (root.style.display === 'none' && ctrl.UD === 0 && shownF === 0) {
        pass('E20 draft 非空：空闲 3.4s 也不显示（display=none、UD=0、无渐显）', `display=${root.style.display} UD=${ctrl.UD} 渐显类 freeze=${shownF}`)
      } else {
        fail('E20 draft 非空：空闲 3.4s 也不显示（display=none、UD=0、无渐显）', `display=${root.style.display} UD=${round(ctrl.UD)} 渐显类 freeze=${shownF}`)
      }
    }
    {
      const tClear = clock.now
      r.setInput({ draft: '' })
      await r.pump(3400)
      const fRise = spy.freezes.find((x) => x.ctrl === ctrl && x.t > tClear && x.UD > 0.02)
      const onset = fRise ? fRise.t - tClear : null
      if (onset != null && onset >= 2700 && onset <= 3600 && root.style.display === 'block' && ctrl.UD > 0.02) {
        pass('E21 清空 draft 后按空闲 3s 起算渐显', `onset≈${Math.round(onset)}ms display=${root.style.display} UD=${round(ctrl.UD)}`)
      } else {
        fail('E21 清空 draft 后按空闲 3s 起算渐显', `onset=${onset == null ? '无' : Math.round(onset) + 'ms'} display=${root.style.display} UD=${round(ctrl.UD)}`)
      }
    }
    {
      await r.waitUntil(() => ctrl.UD >= 0.99 && ctrl.ZC <= 0.001, 8000)
      const tDraft = clock.now
      r.setInput({ draft: 'x' })
      await r.pump(150)
      const zMid = ctrl.ZC
      await r.pump(900)
      const after = spy.freezes.filter((x) => x.ctrl === ctrl && x.t > tDraft)
      const zRise = after.find((x) => x.ZC > 0.02)
      const zEnd = zRise ? after.find((x) => x.t > zRise.t && x.UD <= 0.001 && x.ZC <= 0.001) : null
      const ramp = zRise && zEnd ? zEnd.t - zRise.t : null
      if (zMid > 0.05 && zMid < 0.9 && root.style.display === 'none' && ctrl.UD <= 0.001 && ctrl.ZC <= 0.001 && ramp != null && ramp >= 650 && ramp <= 950) {
        pass('E22 可见态 draft 变非空：立即渐隐（约 800ms）并隐藏', `+150ms ZC=${round(zMid)}；ramp≈${Math.round(ramp)}ms；结束 display=${root.style.display}`)
      } else {
        fail('E22 可见态 draft 变非空：立即渐隐（约 800ms）并隐藏', `+150ms ZC=${round(zMid)}；ramp=${ramp == null ? '无' : Math.round(ramp) + 'ms'}；结束 display=${root.style.display} UD=${round(ctrl.UD)} ZC=${round(ctrl.ZC)}`)
      }
    }
    r.unmount()
    await r.pump(30)
  })

  // ---- E23 资格判定 · phase ----
  await block('E23 资格判定 · phase', async () => {
    resetCard()
    dom.setComputedBorderRadius(null)
    const { r, ok } = await mountRunner({ sessionId: 'verify-ux-phase2', input: { draft: '', phase: undefined, attachmentIds: [] } })
    if (!ok) {
      fail('E23 phase=undefined 视为空闲可显示', '未创建控制器')
      return
    }
    const rec = spy.controllers[spy.controllers.length - 1]
    const ctrl = r.ctrl()
    const root = r.rootEl()
    await r.pump(Math.max(0, rec.t + 3400 - clock.now))
    const a = root.style.display === 'block' && ctrl.UD > 0.02
    r.setInput({ phase: 'submitted' })
    await r.pump(1100)
    const b = root.style.display === 'none' && ctrl.UD <= 0.001 && ctrl.ZC <= 0.001
    await r.pump(3200)
    const c = root.style.display === 'none' && ctrl.UD <= 0.001
    r.setInput({ phase: 'claimed' })
    await r.pump(3400)
    const d = root.style.display === 'block' && ctrl.UD > 0.02
    if (a && b && c && d) {
      pass('E23 phase=undefined 视为空闲可显示；submitted 渐隐隐藏且保持；claimed 重新 3s 渐显', `undefined→显示=${a}；submitted→隐藏=${b}；3.2s 后仍隐藏=${c}；claimed→重显=${d}`)
    } else {
      fail('E23 phase=undefined 视为空闲可显示；submitted 渐隐隐藏且保持；claimed 重新 3s 渐显', `undefined→显示=${a}；submitted→隐藏=${b}；3.2s 后仍隐藏=${c}；claimed→重显=${d}（display=${root.style.display} UD=${round(ctrl.UD)} ZC=${round(ctrl.ZC)}）`)
    }
    r.unmount()
    await r.pump(30)
  })

  // ---- E24 资格判定 · 附件 ----
  await block('E24 资格判定 · 附件', async () => {
    resetCard()
    dom.setComputedBorderRadius(null)
    const { r, ok } = await mountRunner({ sessionId: 'verify-ux-attach', input: { draft: '', phase: 'plain', attachmentIds: [] } })
    if (!ok) {
      fail('E24 附件增删：有附件渐隐保持隐藏，移除后 3s 渐显', '未创建控制器')
      return
    }
    const rec = spy.controllers[spy.controllers.length - 1]
    const ctrl = r.ctrl()
    const root = r.rootEl()
    await r.pump(Math.max(0, rec.t + 3400 - clock.now))
    const a = root.style.display === 'block' && ctrl.UD > 0.02
    r.setInput({ attachmentIds: ['file-1'] })
    await r.pump(100)
    const zMid = ctrl.ZC
    await r.pump(1000)
    const b = root.style.display === 'none' && ctrl.UD <= 0.001 && ctrl.ZC <= 0.001
    await r.pump(3200)
    const c = root.style.display === 'none' && ctrl.UD <= 0.001
    const tRm = clock.now
    r.setInput({ attachmentIds: [] })
    await r.pump(3400)
    const d = root.style.display === 'block' && ctrl.UD > 0.02 && spy.freezes.some((x) => x.ctrl === ctrl && x.t > tRm && x.UD > 0.02)
    if (a && zMid > 0.05 && zMid < 0.9 && b && c && d) {
      pass('E24 有附件：立即渐隐并保持隐藏；移除附件后 3s 渐显', `初始显示=${a}；+100ms ZC=${round(zMid)}；隐藏=${b}；3.2s 后仍隐藏=${c}；移除后重显=${d}`)
    } else {
      fail('E24 有附件：立即渐隐并保持隐藏；移除附件后 3s 渐显', `初始显示=${a}；+100ms ZC=${round(zMid)}；隐藏=${b}；3.2s 后仍隐藏=${c}；移除后重显=${d}（display=${root.style.display} UD=${round(ctrl.UD)}）`)
    }
    r.unmount()
    await r.pump(30)
  })

  // ---- E25-E29 reduced-motion ----
  await block('E25-E29 reduced-motion', async () => {
    resetCard()
    dom.setComputedBorderRadius(null)
    const mq = sandbox.matchMedia(REDUCED_QUERY)
    mq.matches = true
    const rendersBefore = spy.renders.length
    const stepsBefore = spy.steps
    const { r, ok } = await mountRunner({ sessionId: 'verify-ux-reduced' })
    if (!ok) {
      mq.matches = false
      fail('E25 reduced-motion：opts.El=true；空闲 3s 后静态显示（UD=1，无 rAF）', '未创建控制器')
      return
    }
    const rec = spy.controllers[spy.controllers.length - 1]
    const ctrl = r.ctrl()
    const root = r.rootEl()
    const t0 = rec.t
    const el0 = rec.opts ? rec.opts.El : undefined
    await r.pump(Math.max(0, t0 + IDLE_MS + 200 - clock.now))
    {
      const rDelta = spy.renders.length - rendersBefore
      const sDelta = spy.steps - stepsBefore
      const tr0 = root.style.transition || ''
      const staticOk = root.style.display === 'block' && root.style.opacity === '1' && tr0 === 'none' && ctrl.UD === 1 && ctrl.ZC === 0 && rDelta === 1 && sDelta === 0 && scheduler.rafPending === 0 && root.style.width === '800px' && root.style.height === '120px'
      if (el0 === true && staticOk) {
        pass('E25 reduced-motion：opts.El=true；空闲 3s 后直接 UD=1/ZC=0，仅 1 次静态 render，无 rAF/step；display=block、opacity=1、无过渡', `renders=${rDelta} steps=${sDelta} display=${root.style.display} opacity=${root.style.opacity} transition=${JSON.stringify(tr0)} UD=${ctrl.UD} width=${root.style.width} height=${root.style.height}`)
      } else {
        fail('E25 reduced-motion：opts.El=true；空闲 3s 后直接 UD=1/ZC=0，仅 1 次静态 render，无 rAF/step；display=block、opacity=1、无过渡', `El=${JSON.stringify(el0)} renders=${rDelta} steps=${sDelta} display=${root.style.display} opacity=${JSON.stringify(root.style.opacity)} transition=${JSON.stringify(tr0)} UD=${round(ctrl.UD)} ZC=${round(ctrl.ZC)} raf=${scheduler.rafPending} width=${root.style.width} height=${root.style.height}`)
      }
    }
    await r.pump(1000)
    {
      const rDelta = spy.renders.length - rendersBefore
      const sDelta = spy.steps - stepsBefore
      if (rDelta === 1 && sDelta === 0 && scheduler.rafPending === 0) {
        pass('E26 静态态持续 1s 不产生新 render/step/rAF', `renders=${rDelta} steps=${sDelta} raf=${scheduler.rafPending}`)
      } else {
        fail('E26 静态态持续 1s 不产生新 render/step/rAF', `renders=${rDelta} steps=${sDelta} raf=${scheduler.rafPending}`)
      }
    }
    // 关闭 reduced：恢复 rAF
    {
      const rM = spy.renders.length
      const sM = spy.steps
      const oM = spy.setOptions.length
      mq.matches = false
      mq.dispatchEvent({ type: 'change' })
      await r.pump(150)
      const elOff = spy.setOptions.slice(oM).some((x) => x.opts && x.opts.El === false)
      if (elOff && spy.steps > sM && spy.renders.length > rM && scheduler.rafPending >= 1) {
        pass('E27 reduced-motion 关闭（change 事件）：setOptions({El:false}) 并恢复 rAF 动画（step/render 继续）', `+150ms step ${spy.steps - sM} 次、render ${spy.renders.length - rM} 次、rafPending=${scheduler.rafPending}`)
      } else {
        fail('E27 reduced-motion 关闭（change 事件）：setOptions({El:false}) 并恢复 rAF 动画', `setOptions(El:false)=${elOff} step=${spy.steps - sM} render=${spy.renders.length - rM} raf=${scheduler.rafPending}`)
      }
    }
    // 动画中切回 reduced：收敛为静态 1 帧
    {
      await r.pump(300)
      const rM = spy.renders.length
      mq.matches = true
      mq.dispatchEvent({ type: 'change' })
      await r.pump(100)
      const one = spy.renders.length - rM
      if (one === 1 && ctrl.UD === 1 && ctrl.ZC === 0 && scheduler.rafPending === 0 && root.style.opacity === '1') {
        pass('E28 动画中切到 reduced：收敛为 1 帧静态可见（UD=1，无 rAF），opacity 目标值=1', `render=${one} UD=${ctrl.UD} opacity=${root.style.opacity} transition=${JSON.stringify(root.style.transition)} raf=${scheduler.rafPending}`)
      } else {
        fail('E28 动画中切到 reduced：收敛为 1 帧静态可见（UD=1，无 rAF），opacity 目标值=1', `render=${one} UD=${round(ctrl.UD)} ZC=${round(ctrl.ZC)} opacity=${JSON.stringify(root.style.opacity)} raf=${scheduler.rafPending}`)
      }
      console.log(`  NOTE E28：setReduced(true) 在 in/visible 相位走 renderStatic()→onPhase(true)，把 root.style.transition 改写成 ${JSON.stringify(root.style.transition)}、opacity=${root.style.opacity}（内联样式层面已打断浏览器已启动的 opacity 过渡；像素级 CSS 过渡仍只能在真实浏览器验证）`)
    }
    // reduced 下资格判定：draft 非空 → 渐隐（无 step）；清空 → 3s 后静态显示
    {
      r.setInput({ draft: 'x' })
      await r.pump(150)
      const zMid = ctrl.ZC
      const midStyle = root.style.display === 'block' && root.style.opacity === '0' && (root.style.transition || '') === 'none'
      const sM = spy.steps
      await r.pump(900)
      const hidden = root.style.display === 'none' && root.style.opacity === '0' && ctrl.UD <= 0.001 && ctrl.ZC <= 0.001
      r.setInput({ draft: '' })
      await r.pump(3400)
      const shown = root.style.display === 'block' && root.style.opacity === '1' && (root.style.transition || '') === 'none' && ctrl.UD === 1 && ctrl.ZC === 0 && scheduler.rafPending === 0
      const stepsDuring = spy.steps - sM
      if (zMid > 0.05 && zMid < 0.9 && midStyle && hidden && shown && stepsDuring === 0) {
        pass('E29 reduced-motion 下渐隐仍生效（800ms、无 step、无 CSS 过渡，隐藏计时 860ms），清空后 3s 静态显示（UD=1，无 rAF，opacity=1、无过渡）', `+150ms ZC=${round(zMid)} display=${root.style.display} opacity=${root.style.opacity} transition=${JSON.stringify(root.style.transition)}；steps=${stepsDuring}；display=${root.style.display}`)
      } else {
        fail('E29 reduced-motion 下渐隐仍生效（800ms、无 step、无 CSS 过渡），清空后 3s 静态显示', `+150ms ZC=${round(zMid)} midStyle=${midStyle} hidden=${hidden} shown=${shown} steps=${stepsDuring} display=${root.style.display} opacity=${JSON.stringify(root.style.opacity)} transition=${JSON.stringify(root.style.transition)} UD=${round(ctrl.UD)} raf=${scheduler.rafPending}`)
      }
    }
    r.unmount()
    await r.pump(30)
    mq.matches = false
  })

  // ---- E30-E32 主题同步 ----
  await block('E30-E32 主题同步', async () => {
    resetCard()
    dom.setComputedBorderRadius(null)
    const body = dom.document.body
    body.setAttribute('data-ds-dark-theme', '')
    const { r, ok } = await mountRunner({ sessionId: 'verify-ux-theme' })
    if (!ok) {
      body.removeAttribute('data-ds-dark-theme')
      fail('E30 初始主题跟随 body[data-ds-dark-theme]', '未创建控制器')
      return
    }
    const rec = spy.controllers[spy.controllers.length - 1]
    const ctrl = r.ctrl()
    {
      const initTheme = rec.opts ? rec.opts.theme : undefined
      const rootStyle = r.rootEl().style
      if (initTheme === 'dark' && ctrl.theme === 'dark' && rootStyle.background === 'transparent' && rootStyle.backdropFilter === 'none') {
        pass("E30 body[data-ds-dark-theme] 存在时 opts.theme='dark'，控制器 theme=dark，隐藏态 backdropFilter='none'", `opts.theme=${initTheme} ctrl.theme=${ctrl.theme} background=${rootStyle.background} backdropFilter=${rootStyle.backdropFilter}`)
      } else {
        fail("E30 body[data-ds-dark-theme] 存在时 opts.theme='dark'，控制器 theme=dark，隐藏态 backdropFilter='none'", `opts.theme=${JSON.stringify(initTheme)} ctrl.theme=${JSON.stringify(ctrl.theme)} background=${JSON.stringify(rootStyle.background)} backdropFilter=${JSON.stringify(rootStyle.backdropFilter)}`)
      }
    }
    {
      const tM = spy.themes.length
      body.removeAttribute('data-ds-dark-theme')
      r.notifyMutations('data-ds-dark-theme')
      r.handle.flush()
      await r.pump(34)
      const set1 = spy.themes.slice(tM).map((x) => x.theme)
      const rootStyle = r.rootEl().style
      if (set1.includes('light') && ctrl.theme === 'light' && rootStyle.background === 'transparent' && rootStyle.backdropFilter === 'none') {
        pass("E31 MutationObserver 感知属性移除：ctrl.setTheme('light')，隐藏态 backdropFilter='none'", `setTheme 调用=${set1.join(',')} ctrl.theme=${ctrl.theme} backdropFilter=${rootStyle.backdropFilter}`)
      } else {
        fail("E31 MutationObserver 感知属性移除：ctrl.setTheme('light')，隐藏态 backdropFilter='none'", `setTheme 调用=${JSON.stringify(set1)} ctrl.theme=${JSON.stringify(ctrl.theme)} backdropFilter=${JSON.stringify(rootStyle.backdropFilter)}`)
      }
    }
    {
      const obs = [...dom.mutationObservers][0]
      const tgt = obs && obs.__targets ? obs.__targets[0] : null
      const f = tgt && tgt.options ? tgt.options.attributeFilter : null
      const obsOk = !!obs && !!tgt && tgt.target === body && Array.isArray(f) && f.includes('data-ds-dark-theme') && f.includes('class') && f.includes('style')
      body.setAttribute('data-ds-dark-theme', '')
      r.notifyMutations('data-ds-dark-theme')
      r.handle.flush()
      await r.pump(34)
      const darkBack = ctrl.theme === 'dark'
      body.removeAttribute('data-ds-dark-theme')
      r.notifyMutations('class')
      r.handle.flush()
      await r.pump(34)
      const classSync = ctrl.theme === 'light'
      if (darkBack && obsOk && classSync) {
        pass('E32 MutationObserver 观察 body，attributeFilter 含 data-ds-dark-theme/class/style；加回属性→dark，class 变化也同步→light', `darkBack=${darkBack} classSync=${classSync} filter=${JSON.stringify(f)}`)
      } else {
        fail('E32 MutationObserver 观察 body，attributeFilter 含 data-ds-dark-theme/class/style', `darkBack=${darkBack} obsOk=${obsOk} classSync=${classSync} filter=${JSON.stringify(f)} targetIsBody=${!!tgt && tgt.target === body}`)
      }
    }
    r.unmount()
    await r.pump(30)
    body.removeAttribute('data-ds-dark-theme')
  })

  // ---- E33-E35 卸载清理 ----
  await block('E33-E35 卸载清理', async () => {
    resetCard()
    dom.setComputedBorderRadius(null)
    const mq = sandbox.matchMedia(REDUCED_QUERY)
    mq.matches = false
    const { r, ok } = await mountRunner({ sessionId: 'verify-ux-cleanup' })
    if (!ok) {
      fail('E33-E35 卸载清理', '未创建控制器')
      return
    }
    const rec = spy.controllers[spy.controllers.length - 1]
    const ctrl = r.ctrl()
    await r.pump(Math.max(0, rec.t + IDLE_MS + 500 - clock.now))
    const dBefore = spy.disposes.length
    const tUn = clock.now
    const rCount = spy.renders.length
    r.unmount()
    await r.pump(40)
    const dl = dom.document.__listeners
    const cap = dom.document.__captureTypes
    {
      const leftDoc = ACTIVE_EVENTS.filter((t) => dl.get(t) && dl.get(t).size > 0)
      const leftCap = [...cap].filter((t) => dl.get(t) && dl.get(t).size > 0)
      const resizeLeft = (dom.windowRef.__listeners.get('resize') || new Set()).size
      if (leftDoc.length === 0 && leftCap.length === 0 && resizeLeft === 0) {
        pass('E33 卸载：7 类 document 监听与 window resize 监听全部移除，capture 标记一并清除', `残留 document=${leftDoc.length} capture=${leftCap.length} window resize=${resizeLeft}`)
      } else {
        fail('E33 卸载：7 类 document 监听与 window resize 监听全部移除', `残留 document=${leftDoc.join(',') || '无'} capture=${leftCap.join(',') || '无'} window resize=${resizeLeft}`)
      }
    }
    {
      if (dom.resizeObservers.size === 0 && dom.mutationObservers.size === 0 && mq.__listenerCount === 0) {
        pass('E34 卸载：ResizeObserver / MutationObserver / matchMedia 监听全部断开', `RO=${dom.resizeObservers.size} MO=${dom.mutationObservers.size} mqListeners=${mq.__listenerCount}`)
      } else {
        fail('E34 卸载：ResizeObserver / MutationObserver / matchMedia 监听全部断开', `RO=${dom.resizeObservers.size} MO=${dom.mutationObservers.size} mqListeners=${mq.__listenerCount}`)
      }
    }
    {
      const disposed = spy.disposes.length - dBefore === 1
      const lateVisible = spy.renders.slice(rCount).filter((x) => x.t > tUn + 10 && x.visible).length
      const rafLeft = scheduler.rafPending
      const timersLeft = scheduler.timerPending
      if (disposed && rafLeft === 0 && timersLeft === 0 && lateVisible === 0) {
        pass('E35 卸载：scene.dispose → controller.dispose（1 次）、rAF/定时器清零、无残留可见帧', `dispose=${spy.disposes.length - dBefore} raf=${rafLeft} timers=${timersLeft} 卸载后可见帧=${lateVisible} 控制器 disposed=${!!ctrl.disposed}`)
      } else {
        fail('E35 卸载：scene.dispose → controller.dispose（1 次）、rAF/定时器清零、无残留可见帧', `dispose=${spy.disposes.length - dBefore} raf=${rafLeft} timers=${timersLeft} 卸载后可见帧=${lateVisible}`)
      }
    }
    void mq
  })

  // ---- F1-F12 折射滤镜层（SVG filter 原语 + backdrop-filter 冰霜折射） ----
  const fClamp = (v) => (v < 0 ? 0 : v > 1 ? 1 : v)
  const fLerp = (a, b, t) => a + (b - a) * t
  const fSmooth = (a, b, t) => {
    if (a === b) return t < a ? 0 : 1
    const x = fClamp((t - a) / (b - a))
    return x * x * (3 - 2 * x)
  }
  const fEase = (v) => {
    const x = 1 - fClamp(v)
    return 1 - x * x * x
  }
  const fRound2 = (v) => Number(v.toFixed(2))
  // 独立按契约公式复算期望值（不复用 client.js 的 frostParams），用于精确断言
  function frostExpected(ud, zc, theme = 'light', reduced = false) {
    const dark = theme === 'dark'
    const freeze = fClamp(ud)
    const thaw = 1 - fEase(fClamp(fClamp(zc) / 0.22))
    const intensity = fSmooth(0.42, 0.96, freeze) * thaw
    if (intensity <= 0.004) return { active: false }
    const amp = fSmooth(0.6, 1, freeze) * thaw
    const dispAmp = reduced ? 0 : amp
    const disp = fRound2(2.8 * 0.75 * dispAmp)
    const second = fRound2(0.12 * 0.5 * dispAmp)
    const drb = fRound2(disp + second)
    const Zqb = disp
    const Yqb = fRound2(Math.max(0, disp - second))
    const efa = fRound2(1.4 * amp)
    const strength = fClamp(intensity * 0.78)
    if (drb === 0 && efa === 0 && strength <= 0.004) return { active: false }
    const rGain = dark ? fLerp(1, 0.88, strength) : fLerp(1, 0.86, strength)
    const gGain = dark ? fLerp(1, 1.08, strength) : fLerp(1, 0.96, strength)
    const bGain = dark ? fLerp(1, 1.18, strength) : fLerp(1, 0.98, strength)
    const rOff = dark ? fLerp(0, -0.102, strength) : fLerp(0, -0.105, strength)
    const gOff = dark ? fLerp(0, -0.04, strength) : fLerp(0, -0.055, strength)
    const bOff = dark ? fLerp(0, 0.02, strength) : fLerp(0, -0.002, strength)
    const sat = dark ? fLerp(1, 1.05, strength) : fLerp(1, 1.04, strength)
    const r1c = `${rGain.toFixed(4)} 0 0 0 ${rOff.toFixed(4)}  0 ${gGain.toFixed(4)} 0 0 ${gOff.toFixed(4)}  0 0 ${bGain.toFixed(4)} 0 ${bOff.toFixed(4)}  0 0 0 1 0`
    return { active: true, drb, Zqb, Yqb, efa, strength, Zzc: Number(sat.toFixed(3)), r1c }
  }
  function frostBackdrop(p, filterId, supported) {
    if (!p.active) return 'none'
    return supported
      ? `url(#${filterId}) blur(${p.efa}px) saturate(${p.Zzc})`
      : `blur(${(p.efa * 1.25).toFixed(2)}px) saturate(${p.Zzc})`
  }
  const FROST_LIGHT_FULL = '0.8908 0 0 0 -0.0819  0 0.9688 0 0 -0.0429  0 0 0.9844 0 -0.0016  0 0 0 1 0'
  const FROST_DARK_FULL = '0.9064 0 0 0 -0.0796  0 1.0624 0 0 -0.0312  0 0 1.1404 0 0.0156  0 0 0 1 0'
  const MAT_R = '1 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 0 1 0'
  const MAT_G = '0 0 0 0 0  0 1 0 0 0  0 0 0 0 0  0 0 0 1 0'
  const MAT_B = '0 0 0 0 0  0 0 0 0 0  0 0 1 0 0  0 0 0 1 0'
  const MAT_IDX = '1 0 0 0 0  0 1 0 0 0  0 0 1 0 0  0 0 0 1 0'

  await block('F1-F12 折射滤镜层', async () => {
    resetCard()
    dom.setComputedBorderRadius(null)
    const seenIds = []
    function inspectF(r) {
      const hosts = r.hosts()
      const root = hosts.find((el) => el.hasAttribute('data-lake-decoration')) || null
      const svg = hosts.find((el) => el.hasAttribute('data-lake-defs')) || null
      const defs = svg && svg.children[0] ? svg.children[0] : null
      const filter = defs && defs.children[0] ? defs.children[0] : null
      const prims = filter ? filter.children.slice() : []
      const byTag = (tag) => prims.filter((el) => el.tagName === tag)
      const disps = byTag('FEDISPLACEMENTMAP')
      const mats = byTag('FECOLORMATRIX')
      const feImage = byTag('FEIMAGE')[0] || null
      const attr = (el, k) => (el ? el.getAttribute(k) : null)
      return {
        hosts, root, svg, defs, filter, prims, feImage, disps, mats,
        blends: byTag('FEBLEND'),
        id: attr(filter, 'id'),
        bf: root ? root.style.backdropFilter : null,
        wbf: root ? root.style.webkitBackdropFilter : null,
        scales: disps.map((el) => el.getAttribute('scale')),
        matrix: mats.length ? attr(mats[mats.length - 1], 'values') : null,
        attr,
      }
    }
    const eq = (d, el, pairs) => !!el && pairs.every(([k, v]) => d.attr(el, k) === v)

    // F1 初始隐藏与整体结构
    {
      resetCard()
      const { r, ok } = await mountRunner({ sessionId: 'verify-ux-frost-struct' })
      if (!ok) {
        fail('F1 初始结构：无 clip / root 三子节点 / filter 基础属性 / 隐藏态 backdropFilter=none', '未创建控制器')
      } else {
        const d = inspectF(r)
        seenIds.push(d.id)
        const rootTags = d.root ? d.root.children.map((c) => c.tagName) : []
        const cond = {
          '不含 data-lake-clip': d.hosts.every((el) => !el.hasAttribute('data-lake-clip')),
          '主机节点数=16': d.hosts.length === 16,
          'root 子节点=[SVG,CANVAS,CANVAS]': rootTags.length === 3 && rootTags[0] === 'SVG' && rootTags[1] === 'CANVAS' && rootTags[2] === 'CANVAS',
          'svg 含 aria-hidden/focusable 且为 data-lake-defs': !!d.svg && d.svg.getAttribute('aria-hidden') === 'true' && d.svg.getAttribute('focusable') === 'false' && d.svg.hasAttribute('data-lake-defs'),
          'svg > defs > filter': !!d.defs && d.defs.tagName === 'DEFS' && !!d.filter && d.filter.tagName === 'FILTER',
          '隐藏态 display=none 且 opacity=0': !!d.root && d.root.style.display === 'none' && d.root.style.opacity === '0',
          "隐藏态 backdropFilter/webkitBackdropFilter='none'": d.bf === 'none' && d.wbf === 'none',
          'filter id 形如 ai-studio-lake-refract-<N>': /^ai-studio-lake-refract-\d+$/.test(String(d.id)),
          'filter x/y=0': eq(d, d.filter, [['x', '0'], ['y', '0']]),
          'filterUnits=userSpaceOnUse': d.attr(d.filter, 'filterUnits') === 'userSpaceOnUse',
          'colorInterpolationFilters=sRGB': d.attr(d.filter, 'colorInterpolationFilters') === 'sRGB',
          'feImage x/y=0 且 preserveAspectRatio=none/result=map': eq(d, d.feImage, [['x', '0'], ['y', '0'], ['preserveAspectRatio', 'none'], ['result', 'map']]),
        }
        const bad = Object.keys(cond).filter((k) => !cond[k])
        if (bad.length === 0) {
          pass('F1 初始结构：无 clip、root 三子节点(svg+2 canvas)、filter 基础属性、隐藏态 backdropFilter=none', `hosts=${d.hosts.length} id=${d.id} children=[${rootTags.join(',')}]`)
        } else {
          fail('F1 初始结构：无 clip、root 三子节点(svg+2 canvas)、filter 基础属性、隐藏态 backdropFilter=none', `不满足：${bad.join('；')}；id=${JSON.stringify(d.id)} children=[${rootTags.join(',')}] hosts=${d.hosts.length}`)
        }
        r.unmount()
        await r.pump(30)
      }
    }

    // F2 filter 10 个原语顺序与属性
    {
      const { r, ok } = await mountRunner({ sessionId: 'verify-ux-frost-order' })
      if (!ok) {
        fail('F2 filter 10 个原语顺序与属性', '未创建控制器')
      } else {
        const d = inspectF(r)
        seenIds.push(d.id)
        const order = d.prims.map((el) => el.tagName)
        const want = ['FEIMAGE', 'FEDISPLACEMENTMAP', 'FECOLORMATRIX', 'FEDISPLACEMENTMAP', 'FECOLORMATRIX', 'FEDISPLACEMENTMAP', 'FECOLORMATRIX', 'FEBLEND', 'FEBLEND', 'FECOLORMATRIX']
        const dispAttrs = (result) => [['in', 'SourceGraphic'], ['in2', 'map'], ['xChannelSelector', 'R'], ['yChannelSelector', 'G'], ['result', result]]
        const matAttrs = (input, result, values) => [['in', input], ['type', 'matrix'], ['result', result], ['values', values]]
        const cond = {
          '10 个原语且顺序正确': order.length === 10 && want.every((t, i) => order[i] === t),
          'dispR(in/in2/xChannelSelector/yChannelSelector/result)': eq(d, d.disps[0], dispAttrs('dispR')),
          'dispG(...)': eq(d, d.disps[1], dispAttrs('dispG')),
          'dispB(...)': eq(d, d.disps[2], dispAttrs('dispB')),
          'disp 初始 scale=0': eq(d, d.disps[0], [['scale', '0']]) && eq(d, d.disps[1], [['scale', '0']]) && eq(d, d.disps[2], [['scale', '0']]),
          'colorMatrix chanR = R-only 矩阵': eq(d, d.mats[0], matAttrs('dispR', 'chanR', MAT_R)),
          'colorMatrix chanG = G-only 矩阵': eq(d, d.mats[1], matAttrs('dispG', 'chanG', MAT_G)),
          'colorMatrix chanB = B-only 矩阵': eq(d, d.mats[2], matAttrs('dispB', 'chanB', MAT_B)),
          'blend screen: chanR+chanG→chanRG': eq(d, d.blends[0], [['in', 'chanR'], ['in2', 'chanG'], ['mode', 'screen'], ['result', 'chanRG']]),
          'blend screen: chanRG+chanB→chanRGB': eq(d, d.blends[1], [['in', 'chanRG'], ['in2', 'chanB'], ['mode', 'screen'], ['result', 'chanRGB']]),
          '末位 colorMatrix in=chanRGB 且初始为单位矩阵': eq(d, d.mats[3], [['in', 'chanRGB'], ['type', 'matrix'], ['values', MAT_IDX]]),
        }
        const bad = Object.keys(cond).filter((k) => !cond[k])
        if (bad.length === 0) {
          pass('F2 filter 10 个原语顺序与属性（feImage→3×feDisplacementMap→3×feColorMatrix→2×feBlend→feColorMatrix）', `order=${order.join(',')}`)
        } else {
          fail('F2 filter 10 个原语顺序与属性', `不满足：${bad.join('；')}；order=${order.join(',')}`)
        }
        r.unmount()
        await r.pump(30)
      }
    }

    // F3 挂载/测量：width/height 与位移贴图 href
    {
      const mapsMark = spy.maps.length
      const { r, ok } = await mountRunner({ sessionId: 'verify-ux-frost-measure' })
      if (!ok) {
        fail('F3 挂载测量：filter/feImage 800×120，Yfb 已调用并写入 href', '未创建控制器')
      } else {
        const d = inspectF(r)
        seenIds.push(d.id)
        const cond = {
          'filter width/height=800/120': eq(d, d.filter, [['width', '800'], ['height', '120']]),
          'feImage width/height=800/120': eq(d, d.feImage, [['width', '800'], ['height', '120']]),
          'Yfb 已调用': spy.maps.length > mapsMark,
          'feImage href=FAKE-MAP data URL': d.attr(d.feImage, 'href') === 'data:image/png;base64,FAKE-MAP',
        }
        const bad = Object.keys(cond).filter((k) => !cond[k])
        if (bad.length === 0) {
          pass('F3 挂载测量：filter/feImage width/height=800/120，Yfb() 写入 feImage href=data:image/png;base64,FAKE-MAP', `Yfb 调用=${spy.maps.length - mapsMark} 次 href=${d.attr(d.feImage, 'href')}`)
        } else {
          fail('F3 挂载测量：filter/feImage 800×120，Yfb 调用并写入 href', `不满足：${bad.join('；')}；filter=${d.attr(d.filter, 'width')}×${d.attr(d.filter, 'height')} feImage=${d.attr(d.feImage, 'width')}×${d.attr(d.feImage, 'height')} href=${JSON.stringify(d.attr(d.feImage, 'href'))}`)
        }

        // F4 卡片尺寸变化：filter/feImage 更新且重新拉取贴图
        const mapsMark2 = spy.maps.length
        const resMark = spy.resizes.length
        setCardRect(640, 200)
        dom.notifyResizeObservers()
        r.handle.flush()
        await r.pump(34)
        const d2 = inspectF(r)
        const cond2 = {
          'resize 到 640×200': spy.resizes.slice(resMark).some((x) => x.w === 640 && x.h === 200),
          'filter width/height=640/200': eq(d2, d2.filter, [['width', '640'], ['height', '200']]),
          'feImage width/height=640/200': eq(d2, d2.feImage, [['width', '640'], ['height', '200']]),
          'Yfb 再次调用': spy.maps.length > mapsMark2,
          'href 仍为 FAKE-MAP': d2.attr(d2.feImage, 'href') === 'data:image/png;base64,FAKE-MAP',
        }
        const bad2 = Object.keys(cond2).filter((k) => !cond2[k])
        if (bad2.length === 0) {
          pass('F4 尺寸变化：filter/feImage 更新为 640×200，并再次调用 Yfb() 刷新位移贴图', `Yfb 调用=${spy.maps.length - mapsMark2} 次 filter=${d2.attr(d2.filter, 'width')}×${d2.attr(d2.filter, 'height')}`)
        } else {
          fail('F4 尺寸变化：filter/feImage 更新为 640×200，并再次调用 Yfb() 刷新位移贴图', `不满足：${bad2.join('；')}；Yfb 调用=${spy.maps.length - mapsMark2} 次 filter=${d2.attr(d2.filter, 'width')}×${d2.attr(d2.filter, 'height')}`)
        }
        resetCard()
        r.unmount()
        await r.pump(30)
      }
    }

    // F5-F7 半冻结 → 全冻结精确值 → 解冻回退
    {
      resetCard()
      const { r, ok } = await mountRunner({ sessionId: 'verify-ux-frost-anim' })
      if (!ok) {
        fail('F5-F7 半冻结/全冻结/解冻', '未创建控制器')
      } else {
        const ctrl = r.ctrl()
        const d0 = inspectF(r)
        const id = d0.id
        seenIds.push(id)

        // F5 半冻结
        await r.waitUntil(() => ctrl.UD >= 0.72, 8000)
        const udMid = ctrl.UD
        const zcMid = ctrl.ZC
        const dMid = inspectF(r)
        const pMid = frostExpected(udMid, zcMid, 'light', false)
        const condMid = {
          'ud 位于 (0.42, 0.96)': udMid > 0.42 && udMid < 0.96,
          '期望参数 active 且 drb/Zqb/Yqb/efa>0': pMid.active && pMid.drb > 0 && pMid.Zqb > 0 && pMid.Yqb > 0 && pMid.efa > 0,
          'dispR/dispG/dispB scale 匹配公式': dMid.scales[0] === String(pMid.drb) && dMid.scales[1] === String(pMid.Zqb) && dMid.scales[2] === String(pMid.Yqb),
          'matrix values 匹配公式': dMid.matrix === pMid.r1c,
          'backdropFilter = url(#id) blur(efa) saturate(Zzc)': dMid.bf === frostBackdrop(pMid, id, true),
          'webkitBackdropFilter 同步': dMid.wbf === dMid.bf,
          '以 url(#id) blur( 开头且含 saturate(': String(dMid.bf).startsWith(`url(#${id}) blur(`) && String(dMid.bf).includes('saturate('),
        }
        const badMid = Object.keys(condMid).filter((k) => !condMid[k])
        if (badMid.length === 0) {
          pass('F5 半冻结：scale/矩阵/backdropFilter 随公式变化（url(#id) blur(…) saturate(…)）', `ud=${round(udMid)} scales=[${dMid.scales.join(',')}] efa=${pMid.efa} backdrop=${dMid.bf}`)
        } else {
          fail('F5 半冻结：scale/矩阵/backdropFilter 随公式变化', `不满足：${badMid.join('；')}；ud=${round(udMid)} scales=[${dMid.scales.join(',')}] matrix=${JSON.stringify(dMid.matrix)}（期望 ${JSON.stringify(pMid.r1c)}）backdrop=${JSON.stringify(dMid.bf)}（期望 ${JSON.stringify(frostBackdrop(pMid, id, true))}）`)
        }

        // F6 全冻结精确值
        await r.waitUntil(() => ctrl.UD >= 1, 4000)
        const dFull = inspectF(r)
        const condFull = {
          'UD=1': ctrl.UD === 1 && ctrl.ZC === 0,
          'dispR/dispG/dispB scale=2.16/2.1/2.04': dFull.scales[0] === '2.16' && dFull.scales[1] === '2.1' && dFull.scales[2] === '2.04',
          '浅色矩阵=0.8908…-0.0819…': dFull.matrix === FROST_LIGHT_FULL,
          'backdropFilter=url(#id) blur(1.4px) saturate(1.031)': dFull.bf === `url(#${id}) blur(1.4px) saturate(1.031)`,
          'webkitBackdropFilter 同步': dFull.wbf === dFull.bf,
          '可见态 display=block/opacity=1': dFull.root.style.display === 'block' && dFull.root.style.opacity === '1',
        }
        const badFull = Object.keys(condFull).filter((k) => !condFull[k])
        if (badFull.length === 0) {
          pass('F6 全冻结精确值（浅色）：scale=2.16/2.1/2.04，矩阵 0.8908…，backdropFilter=url(#id) blur(1.4px) saturate(1.031)', `scales=[${dFull.scales.join(',')}] matrix=${dFull.matrix} backdrop=${dFull.bf}`)
        } else {
          fail('F6 全冻结精确值（浅色）', `不满足：${badFull.join('；')}；UD=${round(ctrl.UD)} scales=[${dFull.scales.join(',')}] matrix=${JSON.stringify(dFull.matrix)} backdrop=${JSON.stringify(dFull.bf)}`)
        }

        // F7 解冻：数值下降，zc≥0.22 后与隐藏后 backdropFilter=none
        r.dispatch('input')
        await r.waitUntil(() => ctrl.ZC >= 0.08, 3000)
        const zcThaw = ctrl.ZC
        const dThaw = inspectF(r)
        const pThaw = frostExpected(1, zcThaw, 'light', false)
        const condThaw1 = {
          'zc 位于 (0.08, 0.22)': zcThaw >= 0.08 && zcThaw < 0.22,
          '期望参数仍 active 且小于全冻结': pThaw.active && pThaw.drb < 2.16 && pThaw.efa < 1.4,
          'scale 匹配解冻公式（下降）': dThaw.scales[0] === String(pThaw.drb) && dThaw.scales[1] === String(pThaw.Zqb) && dThaw.scales[2] === String(pThaw.Yqb),
          'matrix 匹配解冻公式': dThaw.matrix === pThaw.r1c,
          'backdropFilter 匹配解冻公式': dThaw.bf === frostBackdrop(pThaw, id, true),
        }
        const badThaw1 = Object.keys(condThaw1).filter((k) => !condThaw1[k])
        await r.waitUntil(() => ctrl.ZC >= 0.23, 1000)
        const dZero = inspectF(r)
        const condThaw2 = {
          'zc≥0.23 时 backdropFilter=none': dZero.bf === 'none' && dZero.wbf === 'none',
        }
        const badThaw2 = Object.keys(condThaw2).filter((k) => !condThaw2[k])
        await r.waitUntil(() => dZero.root.style.display === 'none' && ctrl.UD === 0 && ctrl.ZC === 0, 3000)
        const hiddenOk = r.rootEl().style.display === 'none' && r.rootEl().style.opacity === '0' && ctrl.ZC === 0 && inspectF(r).bf === 'none' && inspectF(r).wbf === 'none'
        if (badThaw1.length === 0 && badThaw2.length === 0 && hiddenOk) {
          pass('F7 解冻：输入后 scale/矩阵/backdropFilter 随 zc 下降；zc≥0.23 时与隐藏后 backdropFilter=none', `zc=${round(zcThaw)} drb=${pThaw.drb}（全冻结 2.16）backdrop=${dThaw.bf} → zc≥0.23:${dZero.bf} → 隐藏:${inspectF(r).bf}`)
        } else {
          fail('F7 解冻：输入后数值下降；zc≥0.22 与隐藏后 backdropFilter=none', `不满足：${[...badThaw1, ...badThaw2, ...(hiddenOk ? [] : ['隐藏态不满足'])] .join('；')}；zc=${round(zcThaw)} scales=[${dThaw.scales.join(',')}]（期望 [${pThaw.drb},${pThaw.Zqb},${pThaw.Yqb}]）backdrop=${JSON.stringify(dThaw.bf)} zc≥0.23 bf=${JSON.stringify(dZero.bf)} display=${r.rootEl().style.display}`)
        }
        r.unmount()
        await r.pump(30)
      }
    }

    // F8 不支持 backdrop-filter:url(#x) 时的回落路径
    {
      resetCard()
      sandbox.__verify.setCssSupports(false)
      const { r, ok } = await mountRunner({ sessionId: 'verify-ux-frost-fallback' })
      if (!ok) {
        fail('F8 回落：CSS.supports=false → blur(1.75px) saturate(1.031)，filter 属性仍更新', '未创建控制器')
      } else {
        const ctrl = r.ctrl()
        const d0 = inspectF(r)
        const id = d0.id
        seenIds.push(id)
        await r.waitUntil(() => ctrl.UD >= 1, 8000)
        const d = inspectF(r)
        const cond = {
          'backdropFilter=blur(1.75px) saturate(1.031)': d.bf === 'blur(1.75px) saturate(1.031)',
          'webkitBackdropFilter 同步': d.wbf === d.bf,
          '不含 url(#': !String(d.bf).includes('url(#'),
          'disp scale 仍为 2.16/2.1/2.04': d.scales[0] === '2.16' && d.scales[1] === '2.1' && d.scales[2] === '2.04',
          'matrix 仍为浅色全冻结值': d.matrix === FROST_LIGHT_FULL,
        }
        const bad = Object.keys(cond).filter((k) => !cond[k])
        if (bad.length === 0) {
          pass('F8 回落：CSS.supports=false 时全冻结 backdropFilter=blur(1.75px) saturate(1.031)，filter 原语属性仍按公式更新', `backdrop=${d.bf} scales=[${d.scales.join(',')}]`)
        } else {
          fail('F8 回落：CSS.supports=false 时全冻结 backdropFilter=blur(1.75px) saturate(1.031)，filter 属性仍更新', `不满足：${bad.join('；')}；backdrop=${JSON.stringify(d.bf)} scales=[${d.scales.join(',')}] matrix=${JSON.stringify(d.matrix)}`)
        }
        r.unmount()
        await r.pump(30)
      }
      sandbox.__verify.setCssSupports(true)
    }

    // F9 深色主题全冻结
    {
      resetCard()
      const body = dom.document.body
      body.setAttribute('data-ds-dark-theme', '')
      const { r, ok } = await mountRunner({ sessionId: 'verify-ux-frost-dark' })
      if (!ok) {
        body.removeAttribute('data-ds-dark-theme')
        fail('F9 深色主题全冻结：Zzc=1.039 与深色矩阵', '未创建控制器')
      } else {
        const ctrl = r.ctrl()
        const d0 = inspectF(r)
        const id = d0.id
        seenIds.push(id)
        await r.waitUntil(() => ctrl.UD >= 1, 8000)
        const d = inspectF(r)
        const p = frostExpected(1, 0, 'dark', false)
        const cond = {
          // 深色 sat=lerp(1,1.05,strength=0.78)=1.039（不是 1.05，见 formula）
          'backdropFilter=url(#id) blur(1.4px) saturate(1.039)': d.bf === `url(#${id}) blur(1.4px) saturate(1.039)`,
          '期望 Zzc=1.039': p.Zzc === 1.039,
          '深色矩阵=0.9064…-0.0796…': d.matrix === FROST_DARK_FULL && d.matrix === p.r1c,
          'disp scale=2.16/2.1/2.04': d.scales[0] === '2.16' && d.scales[1] === '2.1' && d.scales[2] === '2.04',
        }
        const bad = Object.keys(cond).filter((k) => !cond[k])
        if (bad.length === 0) {
          pass('F9 深色主题全冻结：backdropFilter saturate(1.039)，矩阵 0.9064 0 0 0 -0.0796  0 1.0624 0 0 -0.0312  0 0 1.1404 0 0.0156  0 0 0 1 0', `backdrop=${d.bf}`)
        } else {
          fail('F9 深色主题全冻结：Zzc=1.039 与深色矩阵', `不满足：${bad.join('；')}；backdrop=${JSON.stringify(d.bf)} matrix=${JSON.stringify(d.matrix)} scales=[${d.scales.join(',')}]`)
        }
        r.unmount()
        await r.pump(30)
      }
      body.removeAttribute('data-ds-dark-theme')
    }

    // F10 reduced-motion：位移为 0，但模糊/饱和度仍保留
    {
      resetCard()
      const mqRed = sandbox.matchMedia(REDUCED_QUERY)
      mqRed.matches = true
      const { r, ok } = await mountRunner({ sessionId: 'verify-ux-frost-reduced' })
      if (!ok) {
        mqRed.matches = false
        fail('F10 reduced-motion：disp scale=0，efa=1.4，backdropFilter 含 blur(1.4px) saturate(1.031)', '未创建控制器')
      } else {
        const d0 = inspectF(r)
        const id = d0.id
        seenIds.push(id)
        const shown = await r.waitUntil(() => r.rootEl().style.display === 'block', 6000)
        const d = inspectF(r)
        const p = frostExpected(1, 0, 'light', true)
        const cond = {
          '已显示 display=block/opacity=1': shown && d.root.style.display === 'block' && d.root.style.opacity === '1',
          '期望 reduced 参数：drb/Zqb/Yqb=0、efa=1.4': p.active && p.drb === 0 && p.Zqb === 0 && p.Yqb === 0 && p.efa === 1.4,
          'disp scale 全为 0': d.scales[0] === '0' && d.scales[1] === '0' && d.scales[2] === '0',
          'matrix 为浅色全冻结值': d.matrix === FROST_LIGHT_FULL,
          'backdropFilter=url(#id) blur(1.4px) saturate(1.031)': d.bf === `url(#${id}) blur(1.4px) saturate(1.031)`,
        }
        const bad = Object.keys(cond).filter((k) => !cond[k])
        if (bad.length === 0) {
          pass('F10 reduced-motion：disp scale=0，efa=1.4，backdropFilter 仍为 url(#id) blur(1.4px) saturate(1.031)', `scales=[${d.scales.join(',')}] backdrop=${d.bf} transition=${JSON.stringify(d.root.style.transition)}`)
        } else {
          fail('F10 reduced-motion：disp scale=0，efa=1.4，backdropFilter 含 blur(1.4px) saturate(1.031)', `不满足：${bad.join('；')}；shown=${shown} scales=[${d.scales.join(',')}] matrix=${JSON.stringify(d.matrix)} backdrop=${JSON.stringify(d.bf)}`)
        }
        r.unmount()
        await r.pump(30)
      }
      mqRed.matches = false
    }

    // F11 playWithContent=true + draft 非空：可见但 backdropFilter=none；清空后恢复
    {
      resetCard()
      const { r, ok } = await mountRunner({ sessionId: 'verify-ux-frost-content', playWithContent: true, input: { draft: 'hello' } })
      if (!ok) {
        fail('F11 playWithContent + draft：可见但 backdropFilter=none；清空 draft 后恢复 url(#id)', '未创建控制器')
      } else {
        const ctrl = r.ctrl()
        const d0 = inspectF(r)
        const id = d0.id
        seenIds.push(id)
        await r.waitUntil(() => ctrl.UD >= 1, 8000)
        const dDim = inspectF(r)
        const condDim = {
          '动画可见 display=block/opacity=1': dDim.root.style.display === 'block' && dDim.root.style.opacity === '1' && ctrl.UD === 1,
          "'backdropFilter 被压制为 none'": dDim.bf === 'none' && dDim.wbf === 'none',
          'filter 属性仍更新（scale 2.16/2.1/2.04）': dDim.scales[0] === '2.16' && dDim.scales[1] === '2.1' && dDim.scales[2] === '2.04',
          'matrix 仍为浅色全冻结值': dDim.matrix === FROST_LIGHT_FULL,
        }
        const badDim = Object.keys(condDim).filter((k) => !condDim[k])
        r.setInput({ draft: '' })
        const dClear = inspectF(r)
        const condClear = {
          '清空 draft 后 backdropFilter=url(#id) blur(1.4px) saturate(1.031)': dClear.bf === `url(#${id}) blur(1.4px) saturate(1.031)`,
          'webkitBackdropFilter 同步': dClear.wbf === dClear.bf,
        }
        const badClear = Object.keys(condClear).filter((k) => !condClear[k])
        if (badDim.length === 0 && badClear.length === 0) {
          pass('F11 playWithContent=true + draft 非空：动画可见（display=block）但 backdropFilter=none，滤镜属性仍更新；清空 draft 后恢复 url(#id) blur(1.4px) saturate(1.031)', `draft 非空: ${dDim.bf}（scales=[${dDim.scales.join(',')}]）；清空后: ${dClear.bf}`)
        } else {
          fail('F11 playWithContent=true + draft 非空：可见但 backdropFilter=none；清空 draft 后恢复 url(#id)', `不满足：${[...badDim, ...badClear].join('；')}；UD=${round(ctrl.UD)} display=${dDim.root.style.display} bf=${JSON.stringify(dDim.bf)} scales=[${dDim.scales.join(',')}] 清空后=${JSON.stringify(dClear.bf)}`)
        }
        r.unmount()
        await r.pump(30)
      }
    }

    // F12 filter id 每个挂载点唯一且递增
    {
      resetCard()
      const { r, ok } = await mountRunner({ sessionId: 'verify-ux-frost-id' })
      if (!ok) {
        fail('F12 filter id 每挂载唯一递增', '未创建控制器')
      } else {
        const id = inspectF(r).id
        const prev = seenIds[seenIds.length - 1]
        const prevNum = Number(String(prev).replace('ai-studio-lake-refract-', ''))
        const num = Number(String(id).replace('ai-studio-lake-refract-', ''))
        const cond = {
          'id 形如 ai-studio-lake-refract-<N>': /^ai-studio-lake-refract-\d+$/.test(String(id)),
          '与上次挂载不同且递增': !seenIds.includes(id) && Number.isFinite(prevNum) && Number.isFinite(num) && num === prevNum + 1,
          'filterRef 指向的元素 id 一致': inspectF(r).filter && inspectF(r).filter.getAttribute('id') === id,
        }
        const bad = Object.keys(cond).filter((k) => !cond[k])
        if (bad.length === 0) {
          pass('F12 filter id 每挂载唯一递增（ai-studio-lake-refract-<N>）', `上次=${prev} 本次=${id} 共记录 ${seenIds.length + 1} 个`)
        } else {
          fail('F12 filter id 每挂载唯一递增', `不满足：${bad.join('；')}；上次=${JSON.stringify(prev)} 本次=${JSON.stringify(id)} seen=${seenIds.join(',')}`)
        }
        seenIds.push(id)
        r.unmount()
        await r.pump(30)
      }
    }

    resetCard()
    dom.setComputedBorderRadius(null)
    sandbox.devicePixelRatio = 1
    sandbox.__verify.setCssSupports(true)
    dom.document.body.removeAttribute('data-ds-dark-theme')
    sandbox.matchMedia(REDUCED_QUERY).matches = false
  })

  resetCard()
  dom.setComputedBorderRadius(null)
  sandbox.devicePixelRatio = 1
  dom.document.body.removeAttribute('data-ds-dark-theme')
  const mqEnd = sandbox.matchMedia(REDUCED_QUERY)
  mqEnd.matches = false
  void px
}

function eventId(ctrl) {
  try {
    if (!ctrl || ctrl.disposed) return null
    const ev = ctrl.J && ctrl.J.active ? ctrl.J.active : null
    if (!ev) return null
    return ev.instance?.definition?.id ?? ev.definition?.id ?? ev.id ?? 'active'
  } catch {
    return null
  }
}

function firstTime(arr, pred, fallback = undefined) {
  for (const item of arr) if (pred(item)) return item.t
  return fallback ?? null
}
function round(v) {
  return typeof v === 'number' ? Math.round(v * 1000) / 1000 : v
}
function formatTime(t, base) {
  return t == null ? '?' : `${Math.round(t - base)}ms`
}

function fireInteraction({ dom, ctx, ctxEventHandlers, clock, scheduler, hostEls = [] }) {
  const target = dom.inputEl || dom.document.querySelector('[data-composer-input]')
  const elements = new Set([
    dom.document,
    dom.document.head,
    dom.document.body,
    ...dom.selectorCache.values(),
    ...hostEls,
  ])
  const targets = [...elements, dom.windowRef].filter(Boolean)
  const sequence = [
    ['pointerdown', { button: 0 }],
    ['focusin', {}],
    ['beforeinput', { inputType: 'insertText', data: 'a' }],
    ['input', { inputType: 'insertText', data: 'a', value: 'a' }],
    ['keydown', { key: 'a', code: 'KeyA', isComposing: false }],
    ['keyup', { key: 'a', code: 'KeyA' }],
    ['paste', { clipboardData: { getData: () => 'a' } }],
    ['input', { inputType: 'insertFromPaste', data: 'a', value: 'aa' }],
  ]
  for (const [type, extra] of sequence) {
    for (const t of targets) {
      const ev = dom.makeEvent(type, { ...extra, target })
      try {
        t.dispatchEvent(ev)
      } catch (err) {
        scheduler.recordError('event', err)
      }
    }
    for (const h of ctxEventHandlers) {
      if (/input|key|change|send|focus|type|draft|submit|paste/i.test(h.name)) {
        try {
          h.fn(dom.makeEvent(type, { ...extra, target }))
        } catch (err) {
          scheduler.recordError('ctx-event', err)
        }
      }
    }
  }
}

function collectListenerSummary(dom) {
  const summary = []
  const push = (prefix, el) => {
    for (const [type, set] of el.__listeners || []) if (set && set.size) summary.push(`${prefix}:${type}`)
  }
  for (const [sel, el] of dom.selectorCache) push(sel, el)
  push('document', dom.document)
  push('window', dom.windowRef)
  return summary
}

function reportRuntimeDiagnostics(scheduler, mini, dom, spy, coverage = null) {
  const diag = scheduler.diagnostics
  if (mini.errors.length) {
    note(`组件运行时错误 ${mini.errors.length} 条（前 ${Math.min(3, mini.errors.length)} 条）：`)
    for (const e of mini.errors.slice(0, 3)) note(`  - ${e && e.message ? e.message : e}`)
  }
  for (const [label, list] of [
    ['rAF 回调异常', diag.rafErrors],
    ['定时器异常', diag.timerErrors],
    ['事件/脚本/微任务异常', diag.declaredErrors],
  ]) {
    if (list.length) {
      note(`${label} ${list.length} 条（截断）：`)
      for (const e of list.slice(0, 3)) note(`  - @${Math.round(e.t)} t=${e.kind}: ${e.message}`)
    }
  }
  // 监听器覆盖情况
  const listenerSummary = coverage ? coverage.listeners : collectListenerSummary(dom)
  if (listenerSummary.length) note(`已注册监听器：${listenerSummary.slice(0, 12).join(', ')}${listenerSummary.length > 12 ? ' …' : ''}`)
  else note('未在 document/window/查询元素上观察到 DOM 监听器（可能使用了 React props 或 ctx 服务）')
  const roCount = coverage ? coverage.resizeObservers : dom.resizeObservers.size
  if (roCount === 0) note('未观察到 ResizeObserver 订阅（组件可能用 rAF/getBoundingClientRect 取尺寸）')
  else note(`ResizeObserver 订阅 ${roCount} 个`)
  void spy
}

function finish(consoleErrors, consoleWarns, fetched, scheduler, mini) {
  if (consoleErrors.length) {
    console.log('\n-- client console.error（截断） --')
    for (const e of consoleErrors.slice(0, 5)) console.log(`   ${e}`)
  }
  if (consoleWarns.length) {
    console.log('\n-- client console.warn（截断） --')
    for (const w of consoleWarns.slice(0, 5)) console.log(`   ${w}`)
  }
  if (fetched.length) {
    console.log(`\n-- client fetch 调用：${fetched.slice(0, 5).join(', ')}${fetched.length > 5 ? ' …' : ''}`)
  }
  section('汇总')
  const fails = results.filter((r) => r.kind === 'FAIL')
  const skips = results.filter((r) => r.kind === 'SKIP')
  console.log(`PASS ${passCount}  FAIL ${failCount}  SKIP ${skipCount}`)
  if (fails.length) {
    console.log('FAIL 明细：')
    for (const f of fails) console.log(`  - ${f.name}${f.detail ? `：${f.detail}` : ''}`)
  }
  if (skips.length) {
    console.log('SKIP 明细：')
    for (const s of skips) console.log(`  - ${s.name}${s.reason ? `：${s.reason}` : ''}`)
  }
  if (failCount > 0) {
    console.log('结论：FAIL（exit 1）')
    process.exitCode = 1
  } else if (skipCount > 0) {
    console.log('结论：PASS（含 SKIP；exit 0）')
  } else {
    console.log('结论：全部 PASS（exit 0）')
  }
  void scheduler
  void mini
}

await main()
