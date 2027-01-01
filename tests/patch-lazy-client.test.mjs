import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { clientEdits, desktopSubmissionEdits, patchClientText } from '../portable/patch-lazy-client.mjs'

const upstream = process.env.DSH_TEST_CLIENT_UPSTREAM ?? process.env.UI_LOCATE_UPSTREAM

test('only desktop edits the draft ownership and retry paths', () => {
  const session = 'packages/api/session-controller/src/client/sessions/session.ts'
  const service = 'packages/client/ui-conversation/src/client/service.ts'
  const desktopEdits = [...clientEdits, ...desktopSubmissionEdits]
  const fixture = file => desktopEdits.filter(edit => edit.file === file).map(edit => edit.from).join('\n// separator\n')
  assert.equal(clientEdits.some(edit => edit.file === service), false)
  const source = fixture(session)
  const portable = patchClientText(session, source)
  const desktop = patchClientText(session, source, { desktop: true })
  assert.match(portable, /void this[.]dshOpenHistory[(][)]/)
  assert.match(desktop, /void this[.]dshOpenHistory[(][)]/)
  assert.doesNotMatch(portable, /dshRetry/)
  assert.match(desktop, /dshRetry/)
  assert.throws(() => patchClientText(session, desktop), /desktop lazy client edits/)
  assert.throws(() => patchClientText(session, portable, { desktop: true }), /partial lazy client/)
  assert.match(patchClientText(service, fixture(service), { desktop: true }), /confirmed = true/)
})

for (const desktop of [false, true]) {
  const mode = desktop ? 'desktop' : 'portable'
  const edits = desktop ? [...clientEdits, ...desktopSubmissionEdits] : clientEdits
  test(`${mode} upstream sources accept every edit and reject drift or duplication`, { skip: !upstream }, () => {
    for (const file of new Set(edits.map(edit => edit.file))) {
      const raw = readFileSync(join(upstream, file), 'utf8')
      const patch = source => patchClientText(file, source, { desktop })
      const output = patch(raw)
      assert.notEqual(output, raw, file)
      assert.equal(patch(output), output, file)
      const newline = raw.includes('\r\n') ? '\r\n' : '\n'
      for (const edit of edits.filter(edit => edit.file === file)) {
        const anchor = edit.from.replaceAll('\n', newline)
        const injected = edit.to.replaceAll('\n', newline)
        assert.throws(() => patch(raw.replace(anchor, '/* drift */')), undefined, edit.name)
        assert.throws(() => patch(raw + newline + anchor), undefined, edit.name)
        assert.throws(() => patch(output.replace(injected, '/* half patched */')), undefined, edit.name)
      }
    }
  })
}
