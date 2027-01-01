// Validate both sides so a partial runtime patch cannot pass a subsequent build.
import { applyEditsToText, countOccurrences } from './apply-edits.mjs'

export function applyManagedEdits(text, edits, label, reverse = false) {
  if (!edits.length || edits.some(e => !e.name || typeof e.from !== 'string' || !e.from ||
      typeof e.to !== 'string' || !e.to || e.from === e.to)) throw Error(`${label}: invalid edits`)
  const crlf = text.includes('\r\n')
  const normalized = text.replaceAll('\r\n', '\n')
  const marked = edits.some(e => normalized.includes(e.to))
  if (reverse && !marked) throw Error(`${label}: missing patch`)
  const undo = input => edits.reduceRight((s, e) => {
    if (countOccurrences(s, e.to) !== 1) throw Error(`${label}: ${e.name}: missing or duplicate replacement`)
    return s.replace(e.to, () => e.from)
  }, input)
  const original = marked ? undo(normalized) : normalized
  const out = applyEditsToText(original, edits, label)
  if (out.applied.length !== edits.length || undo(out.text) !== original || (marked && out.text !== normalized)) {
    throw Error(`${label}: partial or overlapping patch`)
  }
  const result = reverse ? original : out.text
  return crlf ? result.replaceAll('\n', '\r\n') : result
}
