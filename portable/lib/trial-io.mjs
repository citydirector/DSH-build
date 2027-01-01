// Apply edits(target, quote) with applyManagedEdits to the managed49 ASAR text.
// Count logical file traffic to distinguish it from page expansion. Reads include
// overlap and retries. Writes count the encoded payload after sync, including
// synced temporary writes even if publication fails. These are cumulative bytes.
// Decode inputs count attempts and outputs count successful decoder results.
// The tail may reuse a decoded indexed frame, which is charged only at its origin.
// DSH_DESKTOP_DIAGNOSTICS=1 enables counting. DSH_HISTORY_IO=1 enables geometric
// growth for compressed headers while retaining the original read and scan bounds.
export const targets = ['session-persistence-jsonl']

export function edits(target, _quote) {
  if (target !== targets[0]) throw Error(`unknown I/O target ${target}`)
  const lines = (...rows) => rows.join('\n')
  const count = (key, bytes) => `if (dshTrialIoDiagnostics) dshPageCount('${key}', ${bytes})`
  const edit = (name, from, to) => ({ name, from, to })
  const after = (name, from, indent, statement) => edit(name, from, lines(from, indent + statement))
  const before = (name, from, indent, statement) => edit(name, from, lines(indent + statement, from))
  const stable = 'async function readStableSnapshot(path, signal, fs) {'
  const indexedRead = '          used += part.bytesRead'
  const indexedInflate = '        raw = await inflate(bytes)'
  const tailInflate = '          decoded = decodeFrame(frameBytes)'
  const materializeSync = lines('\t\t\tawait handle.writeFile(content);', '\t\t\tawait handle.sync();')
  const appendSync = lines('\t\t\t\tawait handle.writeFile(content);', '\t\t\t\tawait handle.sync();')
  const headerInit = lines('\t\t\tlet content = Buffer.alloc(0);', '\t\t\tconst chunk = Buffer.alloc(8192);')
  const headerAppend = '\t\t\t\tcontent = Buffer.concat([content, chunk.subarray(0, bytesRead)]);'
  return [
    before('gate history I/O counters', stable, '', "const dshTrialIoDiagnostics = process.env.DSH_DESKTOP_DIAGNOSTICS === '1';"),
    after('count each stable snapshot read', '\t\tconst bytes = await fs.readFile(path, signal);', '\t\t', count('ioStableReadBytes', 'bytes.length') + ';'),
    after('count reads of Zstandard streams', '        const { bytesRead } = await file.read(bytes, used, Math.min(block, target - used), offset + used)', '        ', count('ioZstdReadBytes', 'bytesRead')),
    before('count validated indexed-frame reads', indexedRead, '          ', count('ioIndexedReadBytes', 'part.bytesRead')),
    edit('count indexed decompression input and output', indexedInflate, lines(
      '        ' + count('ioIndexedInflateInputBytes', 'bytes.length'), indexedInflate,
      '        ' + count('ioIndexedInflateOutputBytes', 'raw?.byteLength ?? 0'),
    )),
    after('count fully synced materialization bytes', materializeSync, '\t\t\t', count('ioMaterializeSyncBytes', 'Buffer.byteLength(content)') + ';'),
    after('count fully synced append bytes', appendSync, '\t\t\t\t', count('ioAppendSyncBytes', 'Buffer.byteLength(content)') + ';'),
    after('count plaintext header reads', '\t\t\t\tconst { bytesRead } = await handle.read(buf, 0, buf.length, null);', '\t\t\t\t', count('ioPlainHeaderReadBytes', 'bytesRead') + ';'),
    after('count compressed header reads', '\t\t\t\tconst { bytesRead } = await handle.read(chunk, 0, chunk.length, null);', '\t\t\t\t', count('ioZstdHeaderReadBytes', 'bytesRead') + ';'),
    before('count validated tail reads', '        done += result.bytesRead', '        ', count('ioTailReadBytes', 'result.bytesRead')),
    edit('count new tail decompressions before frame validation', tailInflate, lines(
      '          ' + count('ioTailInflateInputBytes', 'frameBytes.length'), tailInflate,
      '          ' + count('ioTailInflateOutputBytes', 'decoded instanceof Uint8Array ? decoded.byteLength : 0'),
    )),
    after('count preview header reads', '    const { bytesRead } = await handle.read(prefix, used, Math.min(16384, prefix.length - used), used)', '    ', count('ioPreviewHeaderReadBytes', 'bytesRead')),
    after('keep optional compressed header capacity apart from used bytes', headerInit, '\t\t\t', lines(
      "const grow = process.env.DSH_HISTORY_IO === '1';",
      '\t\t\tlet storage = content;',
    )),
    edit('grow compressed header capacity geometrically', headerAppend, lines(
      '\t\t\t\tif (grow) {',
      '\t\t\t\t\tconst used = content.length;',
      '\t\t\t\t\tconst needed = used + bytesRead;',
      '\t\t\t\t\tif (storage.length < needed) {',
      '\t\t\t\t\t\tconst capacity = Math.max(needed, chunk.length, storage.length * 2);',
      '\t\t\t\t\t\tlet next;',
      '\t\t\t\t\t\ttry {',
      '\t\t\t\t\t\t\tnext = Buffer.allocUnsafe(capacity);',
      '\t\t\t\t\t\t} catch (error) {',
      '\t\t\t\t\t\t\tif (capacity === needed || !(error instanceof RangeError)) throw error;',
      '\t\t\t\t\t\t\tnext = Buffer.allocUnsafe(needed);',
      '\t\t\t\t\t\t}',
      '\t\t\t\t\t\tcontent.copy(next);',
      '\t\t\t\t\t\tstorage = next;',
      '\t\t\t\t\t}',
      '\t\t\t\t\tchunk.copy(storage, used, 0, bytesRead);',
      '\t\t\t\t\tcontent = storage.subarray(0, needed);',
      '\t\t\t\t} else {',
      '\t' + headerAppend,
      '\t\t\t\t}',
    )),
  ]
}
