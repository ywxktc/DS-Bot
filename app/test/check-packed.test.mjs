import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { createContext, runInContext, runInNewContext } from 'node:vm'
import { build } from 'esbuild'
import { createElement as h } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterPack } from '../scripts/after-pack.mjs'
import { collectMacAppExecutables, deriveMachOUuid, formatUuid, LC_UUID, readMachOUuids } from '../scripts/macho-uuid.mjs'
import { APP_ID } from '../src/legacy.mjs'

const source = readFileSync(new URL('../scripts/check-packed.mjs', import.meta.url), 'utf8')
const chatSource = source.slice(source.indexOf('async function chat(cdp)'), source.indexOf('async function checkComputerHelper('))

// delivery says what the page does with the Enter press:
//   sent      the press sends the message
//   second    the first press is dropped, the second sends
//   unfocused the window starts without focus until the mouse click lands on the composer
//   dropped   the press never reaches the page
//   composing an IME owns the key, so the press sends nothing
//   busy      the first press disables the send button while sending
// mode: 'contenteditable' (DSH legacy) or 'textarea' (DS Bot own-frontend composer).
async function runChat(delivery, mode = 'textarea') {
  let now = 0
  let reply = ''
  let presses = 0
  let clicks = 0
  let focused = delivery !== 'unfocused'
  const keys = []
  const timers = []
  const listeners = new Map()
  const button = { disabled: true, getAttribute: () => 'Send message' }
  const field = mode === 'textarea'
    ? {
      tagName: 'TEXTAREA', isContentEditable: false, value: '', innerText: '',
      hasAttribute: () => false, querySelector: () => null,
      contains: node => node === field,
      getBoundingClientRect: () => ({ x: 100, y: 500, width: 400, height: 40, toJSON: () => ({ x: 100, y: 500, width: 400, height: 40 }) }),
      parentElement: { querySelector: () => button },
    }
    : {
      tagName: 'DIV', isContentEditable: true, innerText: '',
      hasAttribute: () => false, querySelector: () => null,
      contains: node => node === field,
      getBoundingClientRect: () => ({ x: 100, y: 500, width: 400, height: 40, toJSON: () => ({ x: 100, y: 500, width: 400, height: 40 }) }),
      parentElement: { querySelector: () => button },
    }
  const control = { click() {} }
  const document = {
    activeElement: field, visibilityState: 'visible', hasFocus: () => focused,
    elementFromPoint: () => field,
    body: { get innerText() { return '先让团队帮你做哪块 ' + (mode === 'textarea' ? '' : field.innerText) + ' ' + reply } },
    querySelector: selector => selector === '[role=listbox]' ? null : control,
    querySelectorAll: selector => selector === '[role=dialog] button' ? [] : [field],
  }
  const page = createContext({
    document, performance: { now: () => now }, setTimeout: callback => timers.push(callback),
    fetch: async () => ({ json: async () => ({ value: { mainBotId: 'chief' } }) }),
    addEventListener: (type, listener) => listeners.set(type, listener),
    innerWidth: 1280, innerHeight: 800, outerWidth: 1280, outerHeight: 800,
    screen: { width: 1280, height: 800 }, devicePixelRatio: 1,
  })
  page.window = page
  const chat = runInNewContext(chatSource + '\nchat', {
    Date: { now: () => now }, sleep: async ms => { now += ms },
    frameSheets: [], process: { platform: 'linux' }, console: { log() {} },
  })
  const error = await chat({ call: async (method, params = {}) => {
    if (method === 'Runtime.enable' || method === 'Log.enable' || method === 'Page.bringToFront') return {}
    if (method === 'Runtime.evaluate') return { result: { value: await runInContext(params.expression, page) } }
    if (method === 'Input.dispatchMouseEvent') {
      if (params.type === 'mouseReleased') { clicks += 1; focused = true }
      return {}
    }
    if (method === 'Input.insertText') {
      assert.equal(focused, true, 'must not insert text before the window holds focus')
      assert.ok(clicks >= 1, 'must click through the input pipeline before typing even if bare focus() held')
      if (mode === 'textarea') field.value = params.text
      else field.innerText = params.text
      button.disabled = false
      return {}
    }
    assert.equal(method, 'Input.dispatchKeyEvent', 'the check must send through the keyboard')
    keys.push(params)
    const type = params.type === 'keyDown' ? 'keydown' : 'keyup'
    if (type === 'keydown') presses += 1
    if (delivery === 'dropped' || (delivery === 'second' && presses < 2)) return {}
    const event = {
      type, key: params.key, code: params.code, keyCode: params.windowsVirtualKeyCode,
      target: field, isComposing: delivery === 'composing', repeat: false,
      shiftKey: false, ctrlKey: false, altKey: false, metaKey: false, defaultPrevented: false,
    }
    listeners.get(type)?.(event)
    if (type === 'keydown') {
      event.defaultPrevented = true
      if (delivery === 'sent' || delivery === 'unfocused' || (delivery === 'second' && presses >= 2)) {
        if (mode === 'textarea') field.value = ''
        else field.innerText = ''
        reply = '收到：packaged app check'
      }
      if (delivery === 'busy') button.disabled = true
    }
    for (const callback of timers.splice(0)) callback()
    return {}
  } }).then(() => undefined, error => error)
  return { error, keys, presses, clicks, trace: page.__packedEnter }
}

test('even when bare JS focus already reports true, chat clicks the composer once through the input pipeline and sends on Enter', async () => {
  const { error, keys, presses, clicks } = await runChat('sent')
  assert.equal(error, undefined)
  assert.equal(clicks, 1)
  assert.deepEqual(keys.map(key => key.type), ['keyDown', 'keyUp'])
  assert.equal(presses, 1)
})

test('an unfocused window is clicked through the input pipeline until document.hasFocus() holds before typing', async () => {
  const { error, presses, clicks } = await runChat('unfocused')
  assert.equal(error, undefined)
  assert.equal(clicks, 1)
  assert.equal(presses, 1)
})

test('a dropped Enter under Xvfb re-focuses and sends on the second press, without re-pressing an in-flight send', async () => {
  const second = await runChat('second')
  assert.equal(second.error, undefined)
  assert.equal(second.presses, 2)
  assert.equal(second.clicks, 2)
  const busy = await runChat('busy')
  assert.equal(busy.presses, 1)
})

test('every press being dropped stops after three tries and reports the empty key trace', async () => {
  const { error, keys, presses, trace } = await runChat('dropped')
  assert.match(error.message, /timed out waiting for Enter to send the message/)
  assert.equal(presses, 3)
  assert.equal(keys.length, 6)
  assert.equal(trace.events.length, 0)
  const state = JSON.parse(error.message.split('; composer: ')[1])
  assert.equal(state.focused, true)
  assert.equal(state.draft, 'packaged app check')
  assert.equal(state.send.disabled, false)
  assert.deepEqual(state.enter.events, [])
})

test('an IME holding the key stops after three tries and reports composing and prevented state', async () => {
  const { error, keys, presses, trace } = await runChat('composing')
  assert.match(error.message, /timed out waiting for Enter to send the message/)
  assert.equal(presses, 3)
  assert.equal(keys.length, 6)
  assert.equal(trace.events.length, 6)
  const state = JSON.parse(error.message.split('; composer: ')[1])
  assert.deepEqual([...state.enter.events].map(event => event.type), ['keydown', 'keyup', 'keydown', 'keyup', 'keydown', 'keyup'])
  assert.equal(state.enter.events[0].target, 'TEXTAREA')
  assert.equal(state.enter.events[0].composing, true)
  assert.equal(state.enter.events[0].prevented, true)
  const legacy = await runChat('sent', 'contenteditable')
  assert.equal(legacy.error, undefined)
})

test('the script waits for the start window to close and leave one visible window before running chat', () => {
  const revealIdx = source.indexOf('BrowserWindow.getAllWindows().length === 1')
  const chatCallIdx = source.indexOf('const chatError = await chat(cdp)')
  assert.ok(revealIdx > 0 && revealIdx < chatCallIdx)
})

test('macOS check and dev Electron scripts pass mockKeychainArgs and verify runtime isolation', () => {
  for (const rel of [
    '../scripts/check-packed.mjs',
    '../scripts/check-update.mjs',
    '../scripts/check-lifecycle.mjs',
    '../scripts/shot.mjs',
    '../scripts/icon.mjs',
  ]) {
    const script = readFileSync(new URL(rel, import.meta.url), 'utf8')
    assert.match(script, /import\s+\{[^}]*\bmockKeychainArgs\b[^}]*\}\s+from\s+'\.\.\/src\/legacy\.mjs'/u, rel)
    assert.match(script, /\.\.\.(?:macArgs|mockKeychainArgs\(\))/u, rel)
  }
  const spawns = [...source.matchAll(/spawn\(packedApp,\s*\[([^\]]+)\]/gu)]
  assert.equal(spawns.length, 2)
  for (const [, args] of spawns) assert.match(args, /\.\.\.macArgs/u)
  assert.match(source, /app\.commandLine\.hasSwitch\('use-mock-keychain'\)/u)
  const lifecycleMain = readFileSync(new URL('./electron/lifecycle-main.mjs', import.meta.url), 'utf8')
  assert.match(lifecycleMain, /appendSwitch\('use-mock-keychain'\)/u)
  assert.match(lifecycleMain, /hasSwitch\('use-mock-keychain'\)/u)
})

function buildSyntheticMachOArm64(uuidHex = '4C4C44AF55553144A1E77E571B4F50E9') {
  const header = Buffer.alloc(32)
  header.writeUInt32BE(0xcffaedfe, 0) // MH_MAGIC_64 LE
  header.writeUInt32LE(0x0100000c, 4) // CPU_TYPE_ARM64
  header.writeUInt32LE(0x00000000, 8) // CPU_SUBTYPE_ALL
  header.writeUInt32LE(0x2, 12) // MH_EXECUTE
  header.writeUInt32LE(1, 16) // ncmds
  header.writeUInt32LE(24, 20) // sizeofcmds
  const cmd = Buffer.alloc(24)
  cmd.writeUInt32LE(LC_UUID, 0)
  cmd.writeUInt32LE(24, 4)
  Buffer.from(uuidHex, 'hex').copy(cmd, 8)
  return Buffer.concat([header, cmd, Buffer.from('CODE')])
}

test('verifyMacMachOUuids reuses collectMacAppExecutables and verifies main + all expected Helpers', async (t) => {
  assert.match(source, /collectMacAppExecutables\(/u)
  const fnSource = source.slice(
    source.indexOf('const EXPECTED_MAC_HELPER_SUFFIXES'),
    source.indexOf('\nconst root ='),
  )
  const verifyMacMachOUuids = runInNewContext(fnSource + '\nverifyMacMachOUuids', {
    APP_ID,
    basename,
    resolve,
    readFileSync,
    collectMacAppExecutables,
    deriveMachOUuid,
    formatUuid,
    readMachOUuids,
  })

  const work = mkdtempSync(join(tmpdir(), 'dsb-check-packed-uuid-'))
  t.after(() => rmSync(work, { recursive: true, force: true }))

  const appPath = join(work, 'DS Bot.app')
  const mainExe = join(appPath, 'Contents', 'MacOS', 'DS Bot')
  const helperNames = ['DS Bot Helper', 'DS Bot Helper (GPU)', 'DS Bot Helper (Plugin)', 'DS Bot Helper (Renderer)']
  mkdirSync(join(appPath, 'Contents', 'MacOS'), { recursive: true })
  writeFileSync(mainExe, buildSyntheticMachOArm64())
  for (const name of helperNames) {
    const dir = join(appPath, 'Contents', 'Frameworks', `${name}.app`, 'Contents', 'MacOS')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, name), buildSyntheticMachOArm64())
  }

  // Fails when unpatched (stock Electron UUID on main/helpers).
  assert.throws(() => verifyMacMachOUuids(mainExe), /LC_UUID is/u)

  // Patch main + all Helpers via afterPack -> verification passes across all 5 executables.
  await afterPack({
    electronPlatformName: 'darwin',
    appOutDir: work,
    packager: { appInfo: { id: APP_ID, productFilename: 'DS Bot', version: '0.4.2' } },
  }, { info() {} })
  const verified = verifyMacMachOUuids(mainExe)
  assert.equal(verified.length, 5)

  // Fails if a Helper is reverted to an unpatched UUID even when main is valid.
  const gpuHelper = join(appPath, 'Contents', 'Frameworks', 'DS Bot Helper (GPU).app', 'Contents', 'MacOS', 'DS Bot Helper (GPU)')
  const savedGpu = readFileSync(gpuHelper)
  writeFileSync(gpuHelper, buildSyntheticMachOArm64())
  assert.throws(() => verifyMacMachOUuids(mainExe), /DS Bot Helper \(GPU\).*LC_UUID is/u)
  writeFileSync(gpuHelper, savedGpu)

  // Fails if an expected Helper bundle is missing.
  rmSync(join(appPath, 'Contents', 'Frameworks', 'DS Bot Helper (Renderer).app'), { recursive: true, force: true })
  assert.throws(() => verifyMacMachOUuids(mainExe), /missing expected macOS executables.*DS Bot Helper \(Renderer\)/u)
})

// #3130: a rule that only matches a lazily mounted view cannot be judged on the team first
// screen. It says so in a comment; the marker keeps that rule out of the browser check while
// ordinary comments in a rule body stay harmless.
test('frameRules keeps marked rules out of the page check and leaves ordinary comments alone', async (t) => {
  const fnSource = source.slice(
    source.indexOf('const FRAME_SKIP_MARKER'),
    source.indexOf('\nasync function chat(cdp)'),
  )
  const dir = mkdtempSync(join(tmpdir(), 'dsb-check-packed-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }))
  mkdirSync(join(dir, 'src'), { recursive: true })
  writeFileSync(join(dir, 'src', 'frame.css'), [
    '/* an ordinary comment above a rule */',
    '.plain, .also-plain { color: red; }',
    '.body-comment { /* an ordinary comment inside a body */ color: blue; }',
    '/* check-packed: skip-frame-check — needs another view */',
    '.lazy-only { color: green; }',
    'html:not([data-fullscreen]) .stripped::before { color: pink; }',
    'body { margin: 0; }',
  ].join('\n'))
  const frameRules = runInNewContext(fnSource + '\nframeRules', {
    readFileSync,
    join: (...parts) => join(dir, ...parts.slice(1)),
    root: dir,
  })
  const { rules, skipped } = frameRules('frame.css')
  // The values come from another realm, so compare them as plain data.
  const plain = value => JSON.parse(JSON.stringify(value))
  assert.deepEqual(plain(rules), [['.plain', '.also-plain'], ['.body-comment'], ['.stripped']], 'the comment inside a body does not skip the next rule')
  assert.deepEqual(plain(skipped), [['.lazy-only']], 'the marked rule is reported apart, not checked')
})

test('check-packed model-choice selector matches real DeepView ModelChoiceTail options and excludes setup/manage actions', async () => {
  assert.doesNotMatch(source, /\.bt-model-chip/, 'legacy pre-DeepView .bt-model-chip selector must not survive in check-packed.mjs')
  assert.match(source, /querySelector\('\.bt-model-choice \.bt-q-opt\[aria-label\]'\)/)
  assert.match(source, /querySelector\('\.bt-model-choice \.bt-q-opt\[aria-label\]:not\(:disabled\)'\)/)

  // Bundle ModelChoiceTail with app's single React instance so this contract test works both
  // locally and in standalone Desktop app profile CI (where ds-bot/node_modules is absent).
  const appDir = fileURLToPath(new URL('..', import.meta.url))
  const { outputFiles } = await build({
    entryPoints: [fileURLToPath(new URL('../../ds-bot/src/client/model-menu.js', import.meta.url))],
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    write: false,
    logLevel: 'silent',
    nodePaths: [join(appDir, 'node_modules')],
    external: ['react', 'react-dom'],
  })
  const appRequire = createRequire(import.meta.url)
  const mod = { exports: {} }
  runInNewContext(outputFiles[0].text, {
    module: mod,
    exports: mod.exports,
    require: appRequire,
    window: { addEventListener() {}, removeEventListener() {}, matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) },
    document: { addEventListener() {}, removeEventListener() {}, body: null },
    globalThis,
    URL,
    console,
    setTimeout,
    clearTimeout,
  })
  const { ModelChoiceTail } = mod.exports

  const renderDock = models => renderToStaticMarkup(h(ModelChoiceTail, {
    ctx: {
      sessionId: 'chief',
      actions: {
        updateBot: async () => {},
        openModels: () => {},
        canSignIn: () => true,
        signIn: () => {},
      },
      use: {
        roster: sel => sel({
          ready: true,
          defaultModel: 'mock/test-model',
          byId: { chief: { id: 'chief', name: 'Chief', sessionId: 'chief', model: '' } },
          models,
        }),
      },
    },
  }))

  const withModels = renderDock([
    { ref: 'mock/test-model', name: 'Test Model', provider: 'mock', providerName: 'Mock Provider', needsKey: false },
  ])
  assert.match(withModels, /<section[^>]*class="[^"]*\bbt-model-choice\b[^"]*"/)
  assert.match(withModels, /<button[^>]*class="[^"]*\bbt-q-opt\b[^"]*"[^>]*aria-label="Test Model · Mock Provider"/)
  const manageBtn = withModels.match(/<button[^>]*bt-model-manage-opt[^>]*>/)?.[0] ?? ''
  assert.notEqual(manageBtn, '', 'Manage models button is rendered')
  assert.doesNotMatch(manageBtn, /\baria-label=/, 'Manage models trailing row must not match the model-option selector')

  const setupOnly = renderDock([])
  assert.match(setupOnly, /<section[^>]*class="[^"]*\bbt-model-choice\b[^"]*"/)
  const setupBtns = setupOnly.match(/<button[^>]*class="[^"]*\bbt-q-opt\b[^"]*"[^>]*>/g) ?? []
  assert.ok(setupBtns.length > 0, 'setup choices render as .bt-q-opt buttons when catalog is empty')
  for (const btn of setupBtns) {
    assert.doesNotMatch(btn, /\baria-label=/, 'setup choice buttons must not match [aria-label] model selector')
  }
})

test('freePorts holds probe sockets simultaneously so debug ports never self-collide and cleans up on error', async () => {
  assert.match(source, /\[port,\s*mainPort\]\s*=\s*await\s+freePorts\(2\)/u)
  const portHelpersSource = source.slice(
    source.indexOf('async function freePorts('),
    source.indexOf('\n// The Host goes on'),
  )
  const { freePorts, createBindFailureWatcher, appPage } = runInNewContext(
    `${portHelpersSource}\n({ freePorts, createBindFailureWatcher, appPage })`,
    { createServer, fetch: async () => { throw new Error('unused') }, sleep, Date },
  )

  const ports = await freePorts(4)
  assert.equal(ports.length, 4)
  assert.equal(new Set(ports).size, 4, 'all allocated ports must be strictly distinct')
  for (const p of ports) {
    assert.ok(Number.isInteger(p) && p > 0 && p <= 65535, `valid port: ${String(p)}`)
    // Verify each probe server was closed before freePorts resolved.
    const probe = createServer()
    await new Promise((done, reject) => {
      probe.once('error', reject)
      probe.listen(p, '127.0.0.1', done)
    })
    await new Promise((done, reject) => { probe.close(err => err ? reject(err) : done()) })
  }

  // If a subsequent probe fails to bind, already-bound sockets are still closed in finally.
  let closedFirst = false
  let calls = 0
  const failingHelpers = runInNewContext(
    `${portHelpersSource}\n({ freePorts })`,
    {
      createServer() {
        calls += 1
        if (calls === 1) {
          return {
            once() {},
            listen(_port, _host, done) { done() },
            address() { return { port: 41001 } },
            close(cb) { closedFirst = true; cb() },
          }
        }
        return {
          once(ev, fn) { if (ev === 'error') this._onErr = fn },
          listen() { this._onErr(new Error('synthetic listen failure')) },
          address() { return null },
          close(cb) { cb() },
        }
      },
      fetch: async () => { throw new Error('unused') },
      sleep,
      Date,
    },
  )
  await assert.rejects(() => failingHelpers.freePorts(2), /synthetic listen failure/u)
  assert.equal(closedFirst, true, 'first probe server must be closed when a later listen fails')

  // Bind-failure watcher detects both Chromium DevTools and Node inspector EADDRINUSE across chunk splits.
  const cdpWatcher = createBindFailureWatcher()
  cdpWatcher.push('[3013:1219/190749:ERROR:net/socket/socket_posix.cc:175] bind() failed: Address already in use (98)\n')
  assert.equal(cdpWatcher.matched(), null)
  cdpWatcher.push('Cannot start http server ')
  assert.equal(cdpWatcher.matched(), null)
  cdpWatcher.push('for devtools.\n')
  assert.equal(await cdpWatcher.promise, 'Cannot start http server for devtools.')

  const inspectWatcher = createBindFailureWatcher()
  inspectWatcher.push('Starting inspector on 127.0.0.1:42481 ')
  inspectWatcher.push('failed: address already in use\n')
  assert.equal(await inspectWatcher.promise, 'Starting inspector on 127.0.0.1:42481 failed: address already in use')

  const quietWatcher = createBindFailureWatcher()
  quietWatcher.push('Debugger listening on ws://127.0.0.1:42481/abc\nDS Bot: start window shown\n')
  assert.equal(quietWatcher.matched(), null)

  // appPage aborts immediately when signal fires instead of waiting out the 120s deadline.
  const abortController = new AbortController()
  const startedAt = Date.now()
  setTimeout(() => abortController.abort(new Error('debug port bind failed')), 30)
  await assert.rejects(
    () => appPage(1, Date.now() + 120_000, false, abortController.signal),
    /debug port bind failed/u,
  )
  assert.ok(Date.now() - startedAt < 5000, 'appPage must abort immediately rather than polling until deadline')
})

test('verifyEndpointOwnership rejects foreign inspector PID, foreign/missing host-port, unmatched windows, and late stderr bind failures', async (t) => {
  const ownershipSource = source.slice(
    source.indexOf('function devtools('),
    source.indexOf('\n// material.css and macos.css'),
  )
  const loadHelpers = (overrides = {}) => runInNewContext(
    `${ownershipSource}\n({ devtools, createCollisionError, originOf, readHostPortFile, evaluateInspectorPid, readMainWindowUrls, verifyEndpointOwnership })`,
    {
      WebSocket: class UnusedWebSocket {},
      URL,
      readFileSync,
      sleep,
      Date,
      setTimeout,
      clearTimeout,
      ...overrides,
    },
  )
  const { evaluateInspectorPid, readMainWindowUrls, verifyEndpointOwnership } = loadHelpers()

  const dir = mkdtempSync(join(tmpdir(), 'dsb-check-packed-owner-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }))
  const hostPortFile = join(dir, 'host-port.json')

  // evaluateInspectorPid & readMainWindowUrls unpack inspector responses and surface exceptions.
  assert.equal(await evaluateInspectorPid({ call: async () => ({ result: { value: 4242 } }) }), 4242)
  await assert.rejects(
    () => evaluateInspectorPid({ call: async () => ({ exceptionDetails: { text: 'boom' } }) }),
    /boom/u,
  )
  assert.deepEqual(
    JSON.parse(JSON.stringify(await readMainWindowUrls({ call: async () => ({ result: { value: ['http://127.0.0.1:45555/'] } }) }))),
    ['http://127.0.0.1:45555/'],
  )

  // 1. Foreign main inspector PID -> retryable collision without touching windows.
  let readWindowsCalled = false
  await assert.rejects(
    () => verifyEndpointOwnership({
      expectedPid: 1001,
      pageUrl: 'http://127.0.0.1:45555/',
      hostPortFile,
      readPid: async () => 2002,
      readWindowUrls: async () => { readWindowsCalled = true; return [] },
      getBindFailure: () => null,
    }),
    err => err?.retryableCollision === true && /pid mismatch/u.test(err.message),
  )
  assert.equal(readWindowsCalled, false)

  // 2. Renderer target appeared before this attempt wrote host-port.json -> retryable collision.
  await assert.rejects(
    () => verifyEndpointOwnership({
      expectedPid: 1001,
      pageUrl: 'http://127.0.0.1:45555/',
      hostPortFile,
      readPid: async () => 1001,
      readWindowUrls: async () => ['http://127.0.0.1:45555/'],
      getBindFailure: () => null,
    }),
    err => err?.retryableCollision === true && /before this attempt wrote host-port\.json/u.test(err.message),
  )

  // 3. host-port.json port does not match renderer target origin -> retryable collision.
  writeFileSync(hostPortFile, JSON.stringify({ port: 46666 }) + '\n')
  await assert.rejects(
    () => verifyEndpointOwnership({
      expectedPid: 1001,
      pageUrl: 'http://127.0.0.1:45555/',
      hostPortFile,
      readPid: async () => 1001,
      readWindowUrls: async () => ['http://127.0.0.1:46666/'],
      getBindFailure: () => null,
    }),
    err => err?.retryableCollision === true && /origin mismatch/u.test(err.message),
  )

  // 4. Main BrowserWindow URLs never match expectedOrigin -> retryable collision after brief poll.
  await assert.rejects(
    () => verifyEndpointOwnership({
      expectedPid: 1001,
      pageUrl: 'http://127.0.0.1:46666/',
      hostPortFile,
      readPid: async () => 1001,
      readWindowUrls: async () => ['file:///start.html'],
      getBindFailure: () => null,
      windowMatchTimeoutMs: 60,
      pollIntervalMs: 15,
    }),
    err => err?.retryableCollision === true && /did not match renderer origin/u.test(err.message),
  )

  // 5. Late stderr bind failure arriving mid-verification rejects as retryable collision.
  let bindFailure = null
  let windowPolls = 0
  await assert.rejects(
    () => verifyEndpointOwnership({
      expectedPid: 1001,
      pageUrl: 'http://127.0.0.1:46666/',
      hostPortFile,
      readPid: async () => 1001,
      readWindowUrls: async () => {
        windowPolls += 1
        if (windowPolls === 1) bindFailure = 'Cannot start http server for devtools.'
        return ['http://127.0.0.1:46666/']
      },
      getBindFailure: () => bindFailure,
    }),
    err => err?.retryableCollision === true && /Cannot start http server for devtools\./u.test(err.message),
  )

  // 6. Invalid child pid fails without being misclassified as a retryable port collision.
  await assert.rejects(
    () => verifyEndpointOwnership({
      expectedPid: undefined,
      pageUrl: 'http://127.0.0.1:46666/',
      hostPortFile,
      readPid: async () => 1001,
      readWindowUrls: async () => ['http://127.0.0.1:46666/'],
      getBindFailure: () => null,
    }),
    err => err?.retryableCollision !== true && /invalid child pid/u.test(err.message),
  )

  // 7. Signal abort interrupts slow window polling immediately instead of waiting out the timeout.
  const verifyAbort = new AbortController()
  setTimeout(() => verifyAbort.abort(new Error('late bind failure abort')), 25)
  const abortStart = Date.now()
  await assert.rejects(
    () => verifyEndpointOwnership({
      expectedPid: 1001,
      pageUrl: 'http://127.0.0.1:46666/',
      hostPortFile,
      readPid: async () => 1001,
      readWindowUrls: async () => ['file:///start.html'],
      getBindFailure: () => null,
      signal: verifyAbort.signal,
      windowMatchTimeoutMs: 5_000,
      pollIntervalMs: 500,
    }),
    /late bind failure abort/u,
  )
  assert.ok(Date.now() - abortStart < 1000, 'verifyEndpointOwnership must abort immediately when signal fires')

  // 8. Healthy attempt: PID matches, host-port matches, and BrowserWindow commits on second poll.
  let commitChecks = 0
  await verifyEndpointOwnership({
    expectedPid: 1001,
    pageUrl: 'http://127.0.0.1:46666/team?token=abc',
    hostPortFile,
    readPid: async () => 1001,
    readWindowUrls: async () => {
      commitChecks += 1
      return commitChecks === 1 ? ['file:///start.html'] : ['file:///start.html', 'http://127.0.0.1:46666/']
    },
    getBindFailure: () => null,
    windowMatchTimeoutMs: 500,
    pollIntervalMs: 10,
  })
  assert.equal(commitChecks, 2)

  // Source contract: stderr bind-failure watcher is never gated off on `!attached`, and final
  // bind-failure check runs right before accepting the attempt and breaking out of retries.
  assert.doesNotMatch(source, /if\s*\(\s*!attached\s*\)\s*bindWatcher\.push/u)
  assert.match(source, /app\.stderr\.on\('data'[\s\S]*?bindWatcher\.push\(chunk\.toString\('utf8'\)\)/u)
  const finalCheckIdx = source.indexOf('const finalBindFailure = retryReason ?? bindWatcher.matched()')
  const assignProblemsIdx = source.indexOf('problems = attemptProblems')
  assert.ok(finalCheckIdx > 0 && assignProblemsIdx > finalCheckIdx)
})

test('devtools close removes message listener, rejects pending calls, and keeps attempt problems isolated', async () => {
  const devtoolsSource = source.slice(
    source.indexOf('function devtools('),
    source.indexOf('\nfunction createCollisionError('),
  )
  const createdSockets = []
  class FakeWebSocket {
    constructor(url) {
      this.url = url
      this.listeners = new Map()
      this.removed = []
      this.closed = false
      this.sent = []
      createdSockets.push(this)
    }
    addEventListener(type, fn) {
      const list = this.listeners.get(type) ?? []
      list.push(fn)
      this.listeners.set(type, list)
    }
    removeEventListener(type, fn) {
      this.removed.push([type, fn])
      const list = this.listeners.get(type) ?? []
      this.listeners.set(type, list.filter(item => item !== fn))
    }
    send(payload) {
      this.sent.push(payload)
    }
    close() {
      this.closed = true
    }
    emit(type, event) {
      for (const fn of (this.listeners.get(type) ?? []).slice()) fn(event)
    }
  }
  const devtools = runInNewContext(`${devtoolsSource}\ndevtools`, {
    WebSocket: FakeWebSocket,
    setTimeout,
    clearTimeout,
  })

  const attempt1Problems = []
  const client1 = devtools('ws://127.0.0.1:41001/page', attempt1Problems)
  const socket1 = createdSockets[0]
  const registeredMessageListener = socket1.listeners.get('message')?.[0]
  assert.equal(typeof registeredMessageListener, 'function')

  socket1.emit('open', {})
  await client1.opened
  socket1.emit('message', {
    data: JSON.stringify({
      method: 'Runtime.consoleAPICalled',
      params: { type: 'error', args: [{ value: 'attempt-1 error' }] },
    }),
  })
  assert.deepEqual(attempt1Problems, ['console.error: attempt-1 error'])

  const pendingCall = client1.call('Runtime.evaluate', { expression: '1' })
  client1.close()
  assert.equal(socket1.closed, true)
  assert.equal(socket1.removed.some(([type, fn]) => type === 'message' && fn === registeredMessageListener), true)
  assert.equal(socket1.listeners.get('message')?.length ?? 0, 0)
  await assert.rejects(() => pendingCall, /devtools socket closed/u)
  await assert.rejects(() => client1.call('Runtime.evaluate', { expression: '2' }), /devtools socket closed/u)

  // Even if a queued closing-handshake frame still invokes the original listener directly,
  // closed state prevents mutating diagnostics, and attempt 2 uses its own fresh array.
  registeredMessageListener({
    data: JSON.stringify({
      method: 'Log.entryAdded',
      params: { entry: { level: 'error', text: 'late frame after close' } },
    }),
  })
  assert.deepEqual(attempt1Problems, ['console.error: attempt-1 error'])

  const attempt2Problems = []
  const client2 = devtools('ws://127.0.0.1:41002/page', attempt2Problems)
  createdSockets[1].emit('open', {})
  await client2.opened
  assert.deepEqual(attempt2Problems, [])
  client2.close()

  // Source contract: retry loop uses per-attempt array instead of mutating a shared array.
  assert.doesNotMatch(source, /problems\.length\s*=\s*0/u)
  assert.match(source, /const attemptProblems = \[\]/u)
})

test('stopChild signals the POSIX process group first with ESRCH fallback, preserves Windows taskkill, and spawns app detached on non-Windows', () => {
  const stopSource = source.slice(
    source.indexOf('function stopChild('),
    source.indexOf('\nfunction stopChildren()'),
  )
  const loadStop = ({ platform, killImpl, spawnSyncImpl }) => runInNewContext(
    `${stopSource}\n({ stopChild, isProcessGroupAlive })`,
    {
      process: { platform, kill: killImpl },
      spawnSync: spawnSyncImpl,
    },
  )

  // POSIX: signals process group (-pid) first and skips child.kill when group signal succeeds.
  const posixGroupCalls = []
  const childKills = []
  const posix = loadStop({
    platform: 'linux',
    killImpl: (pid, sig) => { posixGroupCalls.push([pid, sig]) },
    spawnSyncImpl: () => { throw new Error('taskkill must not run on POSIX') },
  })
  posix.stopChild({ pid: 4242, exitCode: null, signalCode: null, kill: sig => childKills.push(sig) })
  assert.deepEqual(posixGroupCalls, [[-4242, 'SIGTERM']])
  assert.deepEqual(childKills, [])

  // POSIX SIGKILL fallback passes SIGKILL to the whole process group.
  posix.stopChild({ pid: 4242, exitCode: null, signalCode: null, kill: sig => childKills.push(sig) }, 'SIGKILL')
  assert.deepEqual(posixGroupCalls, [[-4242, 'SIGTERM'], [-4242, 'SIGKILL']])
  assert.deepEqual(childKills, [])

  // POSIX ESRCH fallback (e.g. non-detached child like mock) falls back to child.kill(signal).
  const fallbackKills = []
  const posixFallback = loadStop({
    platform: 'darwin',
    killImpl: () => { const err = new Error('no such process'); err.code = 'ESRCH'; throw err },
    spawnSyncImpl: () => { throw new Error('taskkill must not run on POSIX') },
  })
  posixFallback.stopChild({ pid: 5151, exitCode: null, signalCode: null, kill: sig => fallbackKills.push(sig) })
  assert.deepEqual(fallbackKills, ['SIGTERM'])
  assert.equal(posixFallback.isProcessGroupAlive(5151), false)

  // Already-exited child is a no-op (prevents signaling stale PIDs).
  let touched = false
  const posixNoop = loadStop({
    platform: 'linux',
    killImpl: () => { touched = true },
    spawnSyncImpl: () => { touched = true },
  })
  posixNoop.stopChild({ pid: 6161, exitCode: 0, signalCode: null, kill: () => { touched = true } })
  posixNoop.stopChild({ pid: 6162, exitCode: null, signalCode: 'SIGTERM', kill: () => { touched = true } })
  assert.equal(touched, false)

  // isProcessGroupAlive reports true when kill(-pid, 0) succeeds or returns EPERM.
  assert.equal(posix.isProcessGroupAlive(4242), true)
  const posixEperm = loadStop({
    platform: 'linux',
    killImpl: () => { const err = new Error('operation not permitted'); err.code = 'EPERM'; throw err },
    spawnSyncImpl: () => {},
  })
  assert.equal(posixEperm.isProcessGroupAlive(4242), true)

  // Windows preserves taskkill /T /F tree kill and skips POSIX process.kill.
  const winCalls = []
  const win = loadStop({
    platform: 'win32',
    killImpl: () => { throw new Error('process.kill must not run on win32') },
    spawnSyncImpl: (cmd, args, opts) => { winCalls.push([cmd, args, opts]) },
  })
  win.stopChild({ pid: 7272, exitCode: null, signalCode: null, kill: () => {} })
  assert.deepEqual(JSON.parse(JSON.stringify(winCalls)), [['taskkill', ['/pid', '7272', '/T', '/F'], { stdio: 'ignore' }]])
  assert.equal(win.isProcessGroupAlive(7272), false)

  // Source contract: both packedApp spawns pass detached on non-Windows and retry uses stopChild(..., 'SIGKILL').
  const detachedMatches = [...source.matchAll(/detached:\s*process\.platform\s*!==\s*'win32'/gu)]
  assert.equal(detachedMatches.length, 2)
  assert.match(source, /stopChild\(app,\s*'SIGKILL'\)/u)
  assert.doesNotMatch(source, /app\.kill\('SIGKILL'\)/u)
})
