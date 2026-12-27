// Inlined into RecoveryCard.tsx. Actions finish when the affected rows change,
// not when an unrelated watch frame arrives or the RPC merely accepts a call.
// An accepted call gets one bounded confirmation window; losing the view makes
// every unconfirmed action retryable instead of leaving it stuck.
const RECOVERY_CONFIRM_MS = 30_000 // Keep equal to RETRY_MAX_MS in mount.ts.
type RecoveryAction = {
  readonly decision: SessionAutoResumeDecision
  readonly scope: string
  readonly affected: ReadonlySet<SessionId>
  failed: boolean
  timer: ReturnType<typeof setTimeout> | undefined
}

function createRecoveryActions(
  schedule: (callback: () => void, ms: number) => ReturnType<typeof setTimeout> = (callback, ms) => setTimeout(callback, ms),
  cancel: (timer: ReturnType<typeof setTimeout>) => void = timer => clearTimeout(timer),
) {
  const active = new Map<string, RecoveryAction>()
  let disposed = false
  function disarm(action: RecoveryAction): void {
    if (action.timer === undefined) return
    cancel(action.timer)
    action.timer = undefined
  }
  function start(scope: string, decision: SessionAutoResumeDecision): RecoveryAction | undefined {
    const previous = active.get(scope)
    if (previous && !previous.failed) return undefined
    if (previous) disarm(previous)
    const affected = new Set([...decision.resume, ...decision.dismiss])
    const action: RecoveryAction = { decision, scope, affected, failed: false, timer: undefined }
    active.set(scope, action)
    return action
  }
  function fail(action: RecoveryAction): boolean {
    if (active.get(action.scope) !== action || action.failed) return false
    disarm(action)
    action.failed = true
    return true
  }
  function accepted(action: RecoveryAction, onTimeout: () => void = () => {}): boolean {
    if (disposed || active.get(action.scope) !== action || action.failed || action.timer !== undefined) return false
    action.timer = schedule(() => {
      action.timer = undefined
      if (active.get(action.scope) !== action || action.failed) return
      action.failed = true
      onTimeout()
    }, RECOVERY_CONFIRM_MS)
    return true
  }
  function suspend(): boolean {
    let changed = false
    for (const action of active.values()) {
      if (action.failed) continue
      disarm(action)
      action.failed = true
      changed = true
    }
    return changed
  }
  function reconcile(frame: SessionAutoResumeView): boolean {
    let changed = false
    for (const [scope, action] of active) {
      const report = action.decision.acknowledge?.[0]
      const unchanged = report !== undefined
        ? frame.earlierRuns.some(run => run.runId === report)
        : frame.items.some(item => action.affected.has(item.sessionId)
          && (scope === 'ask' ? item.status === 'awaiting-decision' : item.status !== 'awaiting-decision'))
      if (unchanged) continue
      disarm(action)
      active.delete(scope)
      changed = true
    }
    return changed
  }
  function snapshot() {
    const waiting = new Set<string>()
    const failed = new Set<string>()
    for (const [scope, action] of active) (action.failed ? failed : waiting).add(scope)
    return { waiting, failed }
  }
  function attach(): void { disposed = false }
  function dispose(): void {
    disposed = true
    for (const action of active.values()) disarm(action)
  }
  return { start, fail, accepted, suspend, reconcile, snapshot, attach, dispose }
}
