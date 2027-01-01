// 用法: node portable/patch-desktop-persistence.mjs <upstream-root>
// Why: 桌面宿主启动时，session-data-persisted 在 ctx.sessionPersistence 缺失时会静默退化成
// 无句柄的内存会话；插件迟到、服务被替换或在异步创建/恢复途中消失时，会话看似正常却不会落盘。
// 这里只在真实桌面宿主中要求持久化服务存在且稳定，并在发布创建/恢复结果前复核句柄与服务身份。
// 不选其它修法: 不在后端或调用方补判空，避免每个调用点各自为政；不改非桌面模式，也不拦截
// 不使用 PersistedSessionDataService 的自定义实现。关闭开关: DSH_DESKTOP_REQUIRE_PERSISTENCE=0。
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { applyEditsToText, countOccurrences } from './lib/apply-edits.mjs'

// Embedded into dsh-session-data-persisted/lib/index.js. Keep it self-contained:
// it is serialized with Function.prototype.toString and must not capture outer names.
export function dshDesktopPersistence(proc) {
  const inactive = {
    active: false,
    health() {},
    arm() {},
    check() { return 'ok' },
    error() { return new Error('desktop persistence guard is inactive') },
    call(target, method, ...args) { return target[method](...args) },
  }
  if (!proc || !proc.versions?.electron || !proc.connected || !proc.env?.DSH_HOME ||
      !/[\\/]dsh-desktop-host[\\/]lib[\\/]index[.]js$/i.test(proc.argv?.[1] ?? '') ||
      proc.env.DSH_DESKTOP_REQUIRE_PERSISTENCE === '0') return inactive
  let reported = false
  let armed
  const canonical = service => service === undefined || service === null ? service : (service[Symbol.for('cordis.original')] ?? service)
  const health = state => {
    if (reported) return
    reported = true
    try { proc[Symbol.for('dsh-build.desktop.health')]?.writer?.(state) } catch {}
  }
  const detail = state => state === 'missing'
    ? 'sessionPersistence is unavailable'
    : state === 'changed'
      ? 'sessionPersistence changed or disappeared before publication'
      : 'sessionPersistence returned an invalid or closed handle'
  return {
    active: true,
    health,
    arm(service) {
      try { armed = canonical(service) } catch { armed = service }
    },
    async call(target, method, ...args) {
      try { return await target[method](...args) } catch (error) { health('failed'); throw error }
    },
    check(current, handle) {
      try {
        if (current === undefined || current === null || canonical(current) !== armed) return 'changed'
        if (handle === null || typeof handle !== 'object' ||
            typeof handle.append !== 'function' || typeof handle.close !== 'function') return 'invalid'
        // The bundled JSONL writer exposes its mode and close promise. Other
        // providers may implement the write contract without either property.
        if (handle.access === 'read' || typeof handle.closeCompletion?.then === 'function') return 'invalid'
        if (handle.closed === true || handle.state === 'closed' || handle.isClosed === true) return 'invalid'
        if (typeof handle.isClosed === 'function' && handle.isClosed() === true) return 'invalid'
        return 'ok'
      } catch { return 'invalid' }
    },
    error(operation, id, state, fork = false) {
      if (fork) {
        return new Error('Desktop cannot confirm creation of fork "' + id + '" because ' + detail(state) +
          '. The session may already be stored. Check the session list before retrying.')
      }
      return new Error('Desktop session persistence is required: cannot ' + operation + ' session "' + id +
        '" because ' + detail(state) + '. Set DSH_DESKTOP_REQUIRE_PERSISTENCE=0 to allow in-memory sessions.')
    },
  }
}

const lines = (...rows) => rows.join('\n')

function editsFor(q) {
  const s = value => q + value + q
  const helper = dshDesktopPersistence.toString()
  const edits = [
    {
      name: 'embed desktop persistence guard',
      from: 'var PersistedSessionDataService = class extends SessionDataService {',
      to: lines(helper, 'var PersistedSessionDataService = class extends SessionDataService {'),
    },
    {
      name: 'require persistence for create',
      from: lines(
        '\t\tconst persistence = this.ctx.get(' + s('sessionPersistence') + ');',
        '\t\tif (persistence === void 0) return new PersistedSessionData(log, this);',
      ),
      to: lines(
        '\t\tconst persistence = this.ctx.get(' + s('sessionPersistence') + ');',
        '\t\tconst dshGuard = dshDesktopPersistence(globalThis.process);',
        '\t\tif (dshGuard.active && persistence === void 0) {',
        '\t\t\tdshGuard.health(' + s('missing') + ');',
        '\t\t\tthrow dshGuard.error(' + s('create') + ', header.id, ' + s('missing') + ');',
        '\t\t}',
        '\t\tif (persistence === void 0) return new PersistedSessionData(log, this);',
        '\t\tdshGuard.arm(persistence);',
      ),
    },
    {
      name: 'track create through the guard',
      from: 'const handle = await persistence.create(log.header, {',
      to: 'const handle = await dshGuard.call(persistence, ' + s('create') + ', log.header, {',
    },
    {
      name: 'verify handle and service before publishing created data',
      from: lines(
        '\t\treturn new PersistedSessionData(log, this, {',
        '\t\t\thandle,',
        '\t\t\tstoredCount: parentSource === void 0 ? 0 : log.events.length',
        '\t\t});',
      ),
      to: lines(
        '\t\tif (dshGuard.active) {',
        '\t\t\tconst dshState = dshGuard.check(this.ctx.get(' + s('sessionPersistence') + '), handle);',
        '\t\t\tif (dshState !== ' + s('ok') + ') {',
        '\t\t\t\tdshGuard.health(dshState === ' + s('changed') + ' ? ' + s('changed') + ' : ' + s('failed') + ');',
        '\t\t\t\ttry { await handle.close(); } catch {}',
        '\t\t\t\tthrow dshGuard.error(' + s('create') + ', header.id, dshState, parentSource !== void 0);',
        '\t\t\t}',
        '\t\t\tdshGuard.health(' + s('created') + ');',
        '\t\t}',
        '\t\treturn new PersistedSessionData(log, this, {',
        '\t\t\thandle,',
        '\t\t\tstoredCount: parentSource === void 0 ? 0 : log.events.length',
        '\t\t});',
      ),
    },
    {
      name: 'require stable persistence for resume',
      from: lines(
        '\tasync openWrite(id, signal) {',
        '\t\tconst handle = await this.openHandle(id, ' + s('write') + ', signal);',
        '\t\ttry {',
      ),
      to: lines(
        '\tasync openWrite(id, signal) {',
        '\t\tconst dshGuard = dshDesktopPersistence(globalThis.process);',
        '\t\tconst dshService = this.ctx.get(' + s('sessionPersistence') + ');',
        '\t\tif (dshGuard.active && dshService === void 0) {',
        '\t\t\tdshGuard.health(' + s('missing') + ');',
        '\t\t\tthrow dshGuard.error(' + s('resume') + ', id, ' + s('missing') + ');',
        '\t\t}',
        '\t\tdshGuard.arm(dshService);',
        '\t\tconst handle = await dshGuard.call(this, ' + s('openHandle') + ', id, ' + s('write') + ', signal);',
        '\t\ttry {',
        '\t\t\tif (dshGuard.active) {',
        '\t\t\t\tconst dshState = dshGuard.check(this.ctx.get(' + s('sessionPersistence') + '), handle);',
        '\t\t\t\tif (dshState !== ' + s('ok') + ') {',
        '\t\t\t\t\tdshGuard.health(dshState === ' + s('changed') + ' ? ' + s('changed') + ' : ' + s('failed') + ');',
        '\t\t\t\t\tthrow dshGuard.error(' + s('resume') + ', id, dshState);',
        '\t\t\t\t}',
        '\t\t\t}',
      ),
    },
    {
      name: 'verify handle and service before publishing resumed data',
      from: lines(
        '\t\t\tconst data = new PersistedSessionData(log, this, { handle, storedCount: log.events.length });',
        '\t\t\tif (dshManaged) validateSessionLog.dshWriters.add(data);',
        '\t\t\treturn data;',
      ),
      to: lines(
        '\t\t\tif (dshGuard.active) {',
        '\t\t\t\tconst dshState = dshGuard.check(this.ctx.get(' + s('sessionPersistence') + '), handle);',
        '\t\t\t\tif (dshState !== ' + s('ok') + ') {',
        '\t\t\t\t\tdshGuard.health(dshState === ' + s('changed') + ' ? ' + s('changed') + ' : ' + s('failed') + ');',
        '\t\t\t\t\tthrow dshGuard.error(' + s('resume') + ', id, dshState);',
        '\t\t\t\t}',
        '\t\t\t\tdshGuard.health(' + s('resumed') + ');',
        '\t\t\t}',
        '\t\t\tconst data = new PersistedSessionData(log, this, { handle, storedCount: log.events.length });',
        '\t\t\tif (dshManaged) validateSessionLog.dshWriters.add(data);',
        '\t\t\treturn data;',
      ),
    },
    {
      name: 'report failed resume before rethrowing',
      from: lines(
        '\t\t\tthrow error;',
        '\t\t}',
        '\t}',
      ),
      to: lines(
        '\t\t\tdshGuard.health(' + s('failed') + ');',
        '\t\t\tthrow error;',
        '\t\t}',
        '\t}',
      ),
    },
  ]
  const appendAnchor = '\t\t\tif (closers.length > 0) await handle.append(closers);'
  edits.push({
    name: 'verify handle and service before appending resume closers',
    from: appendAnchor,
    to: lines(
      '\t\t\tif (dshGuard.active) {',
      '\t\t\t\tconst dshState = dshGuard.check(this.ctx.get(' + s('sessionPersistence') + '), handle);',
      '\t\t\t\tif (dshState !== ' + s('ok') + ') {',
      '\t\t\t\t\tdshGuard.health(dshState === ' + s('changed') + ' ? ' + s('changed') + ' : ' + s('failed') + ');',
      '\t\t\t\t\tthrow dshGuard.error(' + s('resume') + ', id, dshState);',
      '\t\t\t\t}',
      '\t\t\t}',
      appendAnchor,
    ),
  })
  return edits
}

export function patchPersistence(source) {
  const text = source.replaceAll('\r\n', '\n')
  const q = text.includes('this.ctx.get("sessionPersistence")') ? '"' : "'"
  const edits = editsFor(q)
  let original = text
  if (text.includes('dshDesktopPersistence')) {
    for (const edit of edits) {
      if (countOccurrences(text, edit.to) !== 1) throw new Error('desktop persistence: incomplete ' + edit.name)
      original = original.replace(edit.to, () => edit.from)
    }
  }
  const result = applyEditsToText(original, edits, 'desktop persistence', 'session-data-persisted')
  if (result.applied.length !== edits.length || (original !== text && result.text !== text)) throw new Error('desktop persistence: partial patch')
  return source.includes('\r\n') ? result.text.replaceAll('\n', '\r\n') : result.text
}

export function verifyPersistence(source) {
  if (patchPersistence(source) !== source) throw new Error('missing desktop persistence patch')
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  if (!process.argv[2]) throw new Error('missing upstream root')
  const path = resolve(process.argv[2], 'packages/session/session-data-persisted/lib/index.js')
  const before = readFileSync(path, 'utf8')
  const after = patchPersistence(before)
  verifyPersistence(after)
  if (before !== after) writeFileSync(path, after)
}
