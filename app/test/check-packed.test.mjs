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
