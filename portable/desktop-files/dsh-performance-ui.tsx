/** Desktop-only section. The running host never consumes the editable draft. */
import { useId } from 'react'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { Button, SegmentedControl } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import { performanceController, type Panel } from './dsh-performance-controller.ts'
import { groups, options, resolveFlags, samePreference, type Mode, type PerformanceBridge } from './dsh-performance-policy.ts'
import layout from './GeneralSection.module.css'
import css from './dsh-performance-ui.module.css'

/** One source per plugin instance, disposed with its registrations. */
export function createPerformanceSource(bridge: PerformanceBridge) {
  const store = createSnapshotStore<Panel>({ status: 'loading' })
  const controller = performanceController(bridge, next => { store.set(next) })
  return { start: controller.start, injected: { hooks: { performance: store }, ...controller.actions } }
}
type Props = PropsRuntime<'settings.section'> & PropsLocale<'settings'> &
  InjectFace<ReturnType<typeof createPerformanceSource>['injected']>
const modes = ['official', 'fast', 'custom'] as const
const choices = [['follow', undefined], ['enable', true], ['disable', false]] as const

/** Display saved, running and edited flags, including inactive overrides. */
export function PerformanceSection({ usePerformance, choose, base, setOption, commit, retry, t }: Props) {
  const id = useId()
  const { data, draft, status } = usePerformance(state => state)
  if (!data || !draft) return (
    <div className={layout.section}>
      <h2 className={layout.title}>{t('performance.nav')}</h2>
      {status === 'loadFailed' ? <div role="alert">{t('performance.loadFailed')}
        <Button onClick={retry}>{t('performance.retry')}</Button></div> : <span role="status">{t('performance.loading')}</span>}
    </div>
  )
  const locked = status === 'saving' || status === 'restarting'
  const dirty = !samePreference(data.saved, draft)
  const pending = !samePreference(data.current, data.saved)
  const current = resolveFlags(data.current)
  const saved = resolveFlags(data.saved)
  const preview = resolveFlags(draft)
  const mark = (value: boolean | undefined) => t(value ? 'performance.on' : 'performance.off')
  const describe = (mode: Mode) => t(`performance.${mode}`)
  const message = status === 'saved' ? t('performance.success') : status === 'ready' ? '' : t(`performance.${status}`)
  return (
    <div className={layout.section}>
      <h2 className={layout.title}>{t('performance.nav')}</h2>
      <section className={layout.group} aria-labelledby={`${id}-mode`}>
        <h3 id={`${id}-mode`} className={layout.groupTitle}>{t('performance.mode')}</h3>
        <div className={layout.card}>
          <div className={css.settings}>
            <SegmentedControl id={id} value={draft.mode} label={t('performance.mode')} disabled={locked}
              options={modes.map(value => ({ value, label: describe(value) }))} onChange={choose} className={css.modes} />
            <div role="tabpanel" id={`${id}-${draft.mode}-panel`} aria-labelledby={`${id}-${draft.mode}`}>
              <p className={css.help}>{t(`performance.${draft.mode}Help`)}</p>
              {draft.mode === 'custom' && <div className={css.base}>
                <span>{t('performance.base')}</span>
                {(['official', 'fast'] as const).map(value => <label key={value}>
                  <input type="radio" name={`${id}-base`} disabled={locked} checked={draft.base === value}
                    onChange={() => { base(value) }} /> {describe(value)}
                </label>)}
              </div>}
            </div>
            <dl className={css.summary}>
              <div><dt>{t('performance.current')}</dt><dd>{describe(data.current.mode)}</dd></div>
              <div><dt>{t('performance.saved')}</dt><dd>{describe(data.saved.mode)}</dd></div>
            </dl>
            {data.temporary && <p className={css.help}>{t('performance.temporary')}</p>}
            {data.warning && <p role="alert" className={css.notice}>{t('performance.warning')}</p>}
            {pending && <p className={css.help}>{t('performance.pending')}</p>}
          </div>
        </div>
      </section>
      <section className={layout.group} aria-labelledby={`${id}-advanced`}>
        <h3 id={`${id}-advanced`} className={layout.groupTitle}>{t('performance.advanced')}</h3>
        <p className={css.help}>{t('performance.info')}</p>
        <div className={layout.card}>
          {groups.map(group => {
            const rows = options.filter(row => row.group === group)
            const active = rows.filter(row => preview.get(row.key)).length
            return <details className={css.group} key={group}>
              <summary>{t(`performance.${group}`)}<span>{active} / {rows.length}</span></summary>
              {rows.map(({ key, requires, fast }) => {
                const value = draft.overrides[key]
                const requested = value ?? (draft.base === 'fast' && fast)
                const missing = requires.filter(dep => !preview.get(dep))
                const title = t(`performance.${key}`)
                return <div key={key} className={css.row}>
                  <div className={css.heading}>
                    <span>{title}</span>
                    <div className={css.choices} role="radiogroup" aria-label={title}>
                      {choices.map(([label, enabled]) => <label key={label}>
                        <input type="radio" name={`${id}-${key}`} checked={value === enabled} disabled={locked}
                          onChange={() => { setOption(key, enabled) }} />
                        <span>{t(`performance.${label}`)}</span>
                      </label>)}
                    </div>
                  </div>
                  <p className={css.help}>{t(`performance.${key}.help`)}</p>
                  <code className={css.variable}>{key}</code>
                  <div className={css.states}>
                    <span>{t('performance.current')} {mark(current.get(key))}</span>
                    <span>{t('performance.saved')} {mark(saved.get(key))}</span>
                    {dirty && <span>{t('performance.draft')} {mark(preview.get(key))}</span>}
                  </div>
                  {requested && missing.length > 0 && <p className={css.notice}>
                    {t('performance.needs')} {missing.map(dep => t(`performance.${dep}`)).join(' / ')}
                  </p>}
                </div>
              })}
            </details>
          })}
        </div>
      </section>
      <div className={css.footer}>
        <div aria-live="polite" className={css.help}>
          {message || (dirty ? t('performance.dirty') : '')}
        </div>
        <div className={css.actions}>
          <Button disabled={locked} onClick={() => { choose('official') }}>{t('performance.defaults')}</Button>
          <Button variant="outline" disabled={locked || (!dirty && !data.warning)}
            onClick={() => { void commit(false) }}>{t('performance.save')}</Button>
          <Button variant="primary" disabled={locked || (!dirty && !data.warning && !pending)}
            onClick={() => { void commit(true) }}>{t(dirty || data.warning ? 'performance.saveRestart' : 'performance.restart')}</Button>
        </div>
      </div>
    </div>
  )
}
