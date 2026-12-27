// Usage: node portable/patch-recovery-card.mjs <upstream-root>
//        node portable/patch-recovery-card.mjs --check <@deepseek-ai directory>
// RecoveryCard locks every button behind a single frame identity. A slow Host
// also leaves a previous run looking like the result of the current decision.
// Keep the existing decision API, theme and translations. Refresh only the
// read-only subscription; replaying a decision could continue work twice.
// An accepted call is confirmed by affected rows or fails after a bounded wait;
// losing the view marks unconfirmed calls failed so they can be retried by hand.
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { applyEditsToText, countOccurrences } from './lib/apply-edits.mjs'

const label = 'patch-recovery-card'
const dir = 'packages/experimental/session-auto-resume/src/client'
const actions = readFileSync(new URL('./lib/recovery-actions.ts', import.meta.url), 'utf8').replaceAll('\r\n', '\n').trimEnd()

const oldSubmit = `  // The view a decision was sent from; controls stay disabled until the next frame replaces it or the call fails.
  const [sentFrom, setSentFrom] = useState<SessionAutoResumeView | null>(null)
  const panel = useRef<HTMLElement>(null)
  const progressHeading = useRef<HTMLHeadingElement>(null)
  // After a decision, focus follows the frame that shows its effect, because the pressed control may be gone.
  const focusAfter = useRef<SessionAutoResumeView | null>(null)
  useEffect(() => {
    if (focusAfter.current === null || focusAfter.current === view) return
    focusAfter.current = null
    const target = progressHeading.current ?? panel.current
    target?.focus()
  })
  const send = useCallback((decision: SessionAutoResumeDecision): void => {
    setSentFrom(view)
    focusAfter.current = view
    void decide(decision).then((accepted) => {
      if (accepted) return
      focusAfter.current = null
      setSentFrom(null)
    })
  }, [view, decide])
  if (view === null || (view.items.length === 0 && view.earlierRuns.length === 0)) return null
  const pending = sentFrom === view`

const submit = `  const [actions] = useState(createRecoveryActions)
  const [{ waiting, failed }, update] = useState(actions.snapshot)
  const panel = useRef<HTMLElement>(null)
  const progressHeading = useRef<HTMLHeadingElement>(null)
  useEffect(() => {
    actions.attach()
    return () => { actions.dispose() }
  }, [actions])
  useEffect(() => {
    if (view === null) {
      if (actions.suspend()) update(actions.snapshot())
      return
    }
    if (!actions.reconcile(view)) return
    const next = actions.snapshot()
    update(next)
    if (waiting.has('ask') && !next.waiting.has('ask')) {
      const target = progressHeading.current ?? panel.current
      target?.focus()
    }
  }, [view, actions, waiting])
  const submit = useCallback((scope: string, decision: SessionAutoResumeDecision): void => {
    const action = actions.start(scope, decision)
    if (!action) return
    update(actions.snapshot())
    const fail = (): void => { if (actions.fail(action)) update(actions.snapshot()) }
    void decide(decision).then(accepted => {
      if (!accepted) { fail(); return }
      actions.accepted(action, () => { update(actions.snapshot()) })
    }, fail)
  }, [actions, decide])
  const ask = useCallback<Send>(decision => { submit('ask', decision) }, [submit])
  const closeProgress = useCallback<Send>(decision => { submit('progress', decision) }, [submit])
  const closeReport = useCallback<Send>(decision => {
    const id = decision.acknowledge?.[0]
    if (id !== undefined) submit('report:' + id, decision)
  }, [submit])
  if (view === null) return null
  const reports = view.earlierRuns.filter(run => !waiting.has('report:' + run.runId))
  if (view.items.length === 0 && reports.length === 0) return null`

const translations = [
  ['{time} 重启后的恢复', '历史恢复记录', '上次启动：{time}', '等待会话状态更新…', '未能确认操作，请检查状态后重试。'],
  ['Restart at {time}', 'Recovery history', 'Previous startup: {time}', 'Waiting for session status…', 'Action not confirmed. Check the status before retrying.'],
  ['{time} の再起動', '復旧履歴', '以前の起動：{time}', 'セッションの更新を待っています…', '操作を確認できません。状態を確認して再試行してください。'],
  ['Reinicio del {time}', 'Historial de recuperación', 'Inicio anterior: {time}', 'Esperando el estado de la sesión…', 'Acción sin confirmar. Comprueba el estado antes de reintentar.'],
  ['Redémarrage du {time}', 'Historique de récupération', 'Démarrage précédent : {time}', 'En attente de la mise à jour…', 'Action non confirmée. Vérifiez l’état avant de réessayer.'],
  ['Neustart am {time}', 'Wiederherstellungsverlauf', 'Früherer Start: {time}', 'Warten auf den Sitzungsstatus…', 'Aktion nicht bestätigt. Vor dem Wiederholen den Status prüfen.'],
  ['Перезапуск {time}', 'Журнал восстановления', 'Предыдущий запуск: {time}', 'Ожидание обновления сеанса…', 'Операция не подтверждена. Проверьте статус перед повтором.'],
  ['Reinício em {time}', 'Histórico de recuperação', 'Inicialização anterior: {time}', 'Aguardando a atualização da sessão…', 'Ação não confirmada. Verifique o estado antes de tentar novamente.'],
]

const edit = (name, from, to) => ({ name, from, to })
export const edits = {
  'RecoveryCard.tsx': [
    edit('action tracker', 'type Send = (decision: SessionAutoResumeDecision) => void',
      `${actions}\n\ntype Send = (decision: SessionAutoResumeDecision) => void`),
    edit('independent submissions', oldSubmit, submit),
    edit('current request', 'pending={pending} send={send} t={t} />',
      `pending={waiting.has('ask')} send={ask} t={t} />`),
    edit('progress request', 'pending={pending} send={send} openSession={openSession} t={t} />\n      )}',
      `pending={waiting.has('progress')} send={closeProgress} openSession={openSession} t={t} />\n      )}`),
    edit('status', '<span className={css.visuallyHidden} role="status">{announced}</span>',
      `<span className={css.visuallyHidden} role="status">{announced}</span>
      {(waiting.has('ask') || waiting.has('progress')) && (
        <p className={css.hint} role="status" data-recovery-wait="current">{t('action.wait')}</p>
      )}
      {failed.size > 0 && <p className={css.hint} role="alert">{t('action.failed')}</p>}`),
    edit('visible reports', '{view.earlierRuns.length > 0 && (', '{reports.length > 0 && ('),
    edit('local close', '{view.earlierRuns.map(run => (', '{reports.map(run => ('),
    edit('report request', 'dateFormat={dateFormat} pending={pending} send={send}',
      'dateFormat={dateFormat} pending={false} send={closeReport}'),
    edit('previous run', `<h2 className={css.heading}>{t('earlier.title', { time: dateFormat.format(run.startedAt) })}</h2>`,
      `<h2 className={css.heading} data-recovery-history="previous">{t('earlier.title')}</h2>`),
    edit('previous time', '<p className={css.hint}>{summary(run.items, t)}</p>',
      `<p className={css.hint}>{t('earlier.time', { time: dateFormat.format(run.startedAt) })}</p>
      <p className={css.hint}>{summary(run.items, t)}</p>`),
  ],
  'locales.ts': translations.map(([old, title, time, wait, failure]) => edit(
    'history and status labels', `  'earlier.title': '${old}',`,
    `  'earlier.title': '${title}',\n  'earlier.time': '${time}',\n  'action.wait': '${wait}',\n  'action.failed': '${failure}',`,
  )),
  'RecoveryCard.module.css': [
    edit('keep close on one line', '.heading {\n  margin: 0;',
      `.header > :last-child:not(.heading) {
  flex: none;
  white-space: nowrap;
}

.heading {
  min-width: 0;
  overflow-wrap: anywhere;
  margin: 0;`),
  ],
  'mount.ts': [
    // If a successful command outruns its notification, one fresh watch yields
    // the current snapshot. Never replace a newer frame with an older stream.
    edit('refresh owner', 'let stopped = false',
      `let stopped = false
  let refresh: ReturnType<typeof setTimeout> | undefined
  const requested = new Set<SessionAutoResumeDecision>()
  let latest: SessionAutoResumeView | undefined`),
    edit('decision type', "import type { SessionAutoResumeView } from '../types.ts'",
      "import type { SessionAutoResumeDecision, SessionAutoResumeView } from '../types.ts'"),
    edit('track latest view', '        view.set(frame.value)',
      '        latest = frame.value\n        view.set(frame.value)'),
    edit('read-only refresh', '      return result.ok',
      `      if (result.ok && !stopped) requested.add(decision)
      if (result.ok && !stopped && refresh === undefined) {
        refresh = setTimeout(() => {
          refresh = undefined
          const current = stream
          const snapshot = latest
          const batch = [...requested]
          requested.clear()
          if (!current || stopped || !snapshot) return
          const unchanged = batch.some(request => {
            const resumed = new Set(request.resume), dismissed = new Set(request.dismiss)
            return snapshot.items.some(item => dismissed.has(item.sessionId)
              || (item.status === 'awaiting-decision' && resumed.has(item.sessionId)))
              || snapshot.earlierRuns.some(run => request.acknowledge?.includes(run.runId))
          })
          if (unchanged) current.restart()
        }, RETRY_BASE_MS)
      }
      return result.ok`),
    edit('cancel pending refresh', '    clearTimeout(timer)\n    card()',
      '    clearTimeout(timer)\n    clearTimeout(refresh)\n    card()'),
  ],
}

export function patchRecoveryText(file, raw) {
  const steps = edits[file]
  if (!steps) throw new Error(`${label}: unknown target ${file}`)
  const text = raw.replaceAll('\r\n', '\n')
  if (steps.some(step => text.includes(step.to))) {
    const original = steps.reduceRight((s, step) => s.replace(step.to, () => step.from), text)
    if (steps.some(step => countOccurrences(text, step.to) !== 1 || countOccurrences(original, step.from) !== 1)) {
      throw new Error(`${label}: partial or duplicate patch in ${file}`)
    }
    return raw
  }
  const result = applyEditsToText(text, steps, label, file)
  if (result.applied.length !== steps.length) throw new Error(`${label}: mixed patch in ${file}`)
  return raw.includes('\r\n') ? result.text.replaceAll('\n', '\r\n') : result.text
}

export function patchRecovery(root) {
  const files = Object.keys(edits).map(file => {
    const path = join(root, dir, file)
    const raw = readFileSync(path, 'utf8')
    const text = patchRecoveryText(file, raw)
    return { path, raw, text }
  })
  const changed = files.filter(f => f.raw !== f.text)
  if (changed.length && changed.length !== files.length) throw new Error(`${label}: partially patched client`)
  for (const file of changed) writeFileSync(file.path, file.text)
  return changed.length
}

export function verifyRecoveryBundle(source) {
  for (const marker of ['data-recovery-history', 'data-recovery-wait', 'earlier.time', 'action.failed', 'report:']) {
    if (!source.includes(marker)) throw new Error(`${label}: missing ${marker} in client bundle`)
  }
}

if (import.meta.main) {
  const [, , first, second] = process.argv
  if (first === '--check' && second) {
    verifyRecoveryBundle(readFileSync(join(second, 'dsh-session-auto-resume/lib/client.js'), 'utf8'))
    console.log(`${label}: verified`)
  } else if (first && !first.startsWith('-')) console.log(`${label}: ${patchRecovery(first)} files patched`)
  else throw new Error(`${label}: expected an upstream root or --check <package directory>`)
}
