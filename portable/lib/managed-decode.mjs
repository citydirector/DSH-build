// Used by the managed desktop build after the managed48 persistence edits.
// The private Zstd decoder copied full chunks before assembling a large frame,
// and readZstdPrefix scanned a whole frame in one turn. DSH_HISTORY_SLICE=1
// bounds the direct output allocation and adds yield points between raw chunks.

export const targets = ['session-persistence-jsonl']

export function edits(target, q = '"') {
  if (!targets.includes(target)) return []

  const chunkSize = 'const DECODE_CHUNK_SIZE = 1024 * 1024;'
  const frameHeader = '\t\toffset += remainingHeaderBytes;\n\t\tfor (;;) {'
  const frameRange = '\t\tframes.push({\n\t\t\tstart,\n\t\t\tend: offset\n\t\t});'
  const decodeFrame = '\tdecodeFrame(input) {'
  const chunkList = '\t\tconst fullChunks = [];\n\t\tfor (;;) {'
  const keepChunk = '\t\t\tfullChunks.push(Buffer.from(this.output));'
  const deadline = '\t\tlet yieldDeadline = performance.now() + ZSTD_DECODE_YIELD_INTERVAL_MS;'
  const finishFrame = `\t\t\tif (outputAfter !== 0) {\n\t\t\t\t/* v8 ignore next -- structurally scanned ranges contain exactly one complete frame and no trailing bytes. */\n\t\t\t\tif (inputAfter !== 0) throw new Error(${q}Zstandard frame decoder left trailing input${q});\n\t\t\t\tconst finalChunk = this.output.subarray(0, produced);`
  const writeFrame = [
    '\t\t\t\tscanner.write(plaintext);',
    '\t\t\t\tremainingFrames -= 1;',
    '\t\t\t\tif (remainingFrames > 0 && performance.now() >= yieldDeadline) {',
    '\t\t\t\t\tawait scheduler.yield();',
    '\t\t\t\t\tsignal?.throwIfAborted();',
    '\t\t\t\t\tyieldDeadline = performance.now() + ZSTD_DECODE_YIELD_INTERVAL_MS;',
    '\t\t\t\t}'
  ].join('\n')

  return [
    {
      name: 'Enable bounded frame decoding and scanning',
      from: chunkSize,
      to: [
        chunkSize,
        `const dshSliceFrames = process.env.DSH_HISTORY_SLICE === ${q}1${q};`,
        'const DSH_DIRECT_FRAME_LIMIT = 32 * 1024 * 1024;',
        'const DSH_FRAME_SLICE_BYTES = 256 * 1024;',
        'const DSH_FRAME_SLICE_MS = 4;',
        'const dshFrameContentBytes = Symbol();',
        'function dshReserveDirectFrame(bytes) {',
        '\tconst stats = dshPool?.stats();',
        '\tif (!stats) return;',
        '\t// Match the foreground preview reservation and allow the pool to evict its cache.',
        '\tconst previewBytes = Math.min(128 * 1024 * 1024, Math.floor(stats.limit / 4));',
        '\tconst available = stats.limit - (dshPool.pageHeadroom ?? 0) - (stats.used - stats.cache) - previewBytes;',
        `\tif (bytes <= available) return dshPool.reserve(${q}io${q}, bytes);`,
        '}',
        'function dshCountFrameWork(name, delta) {',
        `\ttry { process[Symbol.for(${q}dsh-build.desktop.health${q})]?.count?.(name, delta); } catch { /* diagnostics cannot interrupt restore */ }`,
        '}'
      ].join('\n')
    },
    {
      name: 'Read content size from a structurally scanned frame',
      from: frameHeader,
      to: [
        '\t\t// Only use the four-byte size form without a dictionary after checking the header bounds.',
        '\t\tconst contentBytes = dshSliceFrames && contentSizeBytes === 4 && dictionaryFlag === 0',
        '\t\t\t? buffer.readUInt32LE(offset + remainingHeaderBytes - contentSizeBytes) : undefined;',
        frameHeader
      ].join('\n')
    },
    {
      name: 'Expose content size only for complete frames',
      from: frameRange,
      to: [
        '\t\tconst frame = { start, end: offset };',
        '\t\tif (contentBytes !== undefined) frame[dshFrameContentBytes] = contentBytes;',
        '\t\tframes.push(frame);'
      ].join('\n')
    },
    {
      name: 'Hold the direct frame reservation through consumption',
      from: '\t\t\t\tyield this.decodeFrame(source.subarray(frame.start, frame.end));',
      to: [
        '\t\t\t\tconst size = frame[dshFrameContentBytes];',
        '\t\t\t\tif (dshSliceFrames && size > this.output.length && size <= DSH_DIRECT_FRAME_LIMIT) {',
        '\t\t\t\t\tthis.releaseFrameOutput = dshReserveDirectFrame(size);',
        '\t\t\t\t}',
        '\t\t\t\tconst destination = this.releaseFrameOutput ? Buffer.allocUnsafeSlow(size) : undefined;',
        '\t\t\t\ttry {',
        '\t\t\t\t\tconst plaintext = this.decodeFrame(source.subarray(frame.start, frame.end), destination);',
        `\t\t\t\t\tif (destination) dshCountFrameWork(${q}directFrames${q}, 1);`,
        '\t\t\t\t\tyield plaintext;',
        '\t\t\t\t} finally {',
        '\t\t\t\t\tthis.releaseOutput();',
        '\t\t\t\t}'
      ].join('\n')
    },
    {
      name: 'Pair direct frame budget release with decoder closure',
      from: '\t\tthis.stream.close();\n\t}\n};',
      to: [
        '\t\tthis.releaseOutput();',
        '\t\tthis.stream.close();',
        '\t}',
        '\treleaseOutput() {',
        '\t\tconst release = this.releaseFrameOutput;',
        '\t\tthis.releaseFrameOutput = undefined;',
        '\t\trelease?.();',
        '\t}',
        '};'
      ].join('\n')
    },
    {
      name: 'Accept a preallocated buffer in the private decoder',
      from: decodeFrame,
      to: '\treleaseFrameOutput;\n\tdecodeFrame(input, destination) {'
    },
    {
      name: 'Keep the native chunk list when direct output is unavailable',
      from: chunkList,
      to: '\t\tconst fullChunks = destination ? undefined : [];\n\t\tfor (;;) {'
    },
    {
      name: 'Validate the total produced before returning direct output',
      from: finishFrame,
      to: [
        '\t\t\t// Continue native validation after a length mismatch without writing outside the buffer.',
        '\t\t\tif (destination && produced > 0 && outputBytes <= destination.length) {',
        '\t\t\t\tthis.output.copy(destination, outputBytes - produced, 0, produced);',
        '\t\t\t}',
        '\t\t\tif (outputAfter !== 0) {',
        '\t\t\t\t/* v8 ignore next -- structurally scanned ranges contain exactly one complete frame and no trailing bytes. */',
        `\t\t\t\tif (inputAfter !== 0) throw new Error(${q}Zstandard frame decoder left trailing input${q});`,
        '\t\t\t\tif (destination) {',
        `\t\t\t\t\tif (outputBytes !== destination.length) throw new Error(${q}Zstandard frame output differs from its declared content size${q});`,
        '\t\t\t\t\treturn destination;',
        '\t\t\t\t}',
        '\t\t\t\tconst finalChunk = this.output.subarray(0, produced);'
      ].join('\n')
    },
    {
      name: 'Avoid full chunk copies when output is preallocated',
      from: keepChunk,
      to: '\t\t\tfullChunks?.push(Buffer.from(this.output));'
    },
    {
      name: 'Share one deadline across frames and scanner chunks',
      from: deadline,
      to: [
        '\t\tconst decodeInterval = dshSliceFrames ? DSH_FRAME_SLICE_MS : ZSTD_DECODE_YIELD_INTERVAL_MS;',
        '\t\tlet yieldDeadline = performance.now() + decodeInterval;'
      ].join('\n')
    },
    {
      name: 'Scan bounded raw slices at the frame consumer',
      from: writeFrame,
      to: [
        '\t\t\t\tif (!dshSliceFrames) scanner.write(plaintext);',
        '\t\t\t\telse {',
        `\t\t\t\t\tdshCountFrameWork(${q}frameBytes${q}, plaintext.length);`,
        '\t\t\t\t\tif (plaintext.length <= DSH_FRAME_SLICE_BYTES) {',
        '\t\t\t\t\t\tscanner.write(plaintext);',
        `\t\t\t\t\t\tdshCountFrameWork(${q}frameSlices${q}, 1);`,
        '\t\t\t\t\t} else {',
        '\t\t\t\t\t\tfor (let start = 0; start < plaintext.length;) {',
        '\t\t\t\t\t\t\tlet end = Math.min(start + DSH_FRAME_SLICE_BYTES, plaintext.length);',
        '\t\t\t\t\t\t\tif (end < plaintext.length) {',
        '\t\t\t\t\t\t\t\t// Limit the newline search to this window. The scanner already preserves split rows as bytes.',
        '\t\t\t\t\t\t\t\tconst newline = plaintext.subarray(start, end).lastIndexOf(10);',
        '\t\t\t\t\t\t\t\tif (newline >= 0) end = start + newline + 1;',
        '\t\t\t\t\t\t\t}',
        '\t\t\t\t\t\t\tscanner.write(plaintext.subarray(start, end));',
        '\t\t\t\t\t\t\tstart = end;',
        `\t\t\t\t\t\t\tdshCountFrameWork(${q}frameSlices${q}, 1);`,
        '\t\t\t\t\t\t\tif (start < plaintext.length && performance.now() >= yieldDeadline) {',
        `\t\t\t\t\t\t\t\tdshCountFrameWork(${q}frameYields${q}, 1);`,
        '\t\t\t\t\t\t\t\tawait scheduler.yield();',
        '\t\t\t\t\t\t\t\tsignal?.throwIfAborted();',
        '\t\t\t\t\t\t\t\tyieldDeadline = performance.now() + decodeInterval;',
        '\t\t\t\t\t\t\t}',
        '\t\t\t\t\t\t}',
        '\t\t\t\t\t}',
        '\t\t\t\t}',
        '\t\t\t\tremainingFrames -= 1;',
        '\t\t\t\tif (remainingFrames > 0 && performance.now() >= yieldDeadline) {',
        `\t\t\t\t\tif (dshSliceFrames) dshCountFrameWork(${q}frameYields${q}, 1);`,
        '\t\t\t\t\tawait scheduler.yield();',
        '\t\t\t\t\tsignal?.throwIfAborted();',
        '\t\t\t\t\tyieldDeadline = performance.now() + decodeInterval;',
        '\t\t\t\t}'
      ].join('\n')
    },
  ]
}
