// Bounded reverse reader for independently framed Zstandard session logs.
//
// The caller owns the already-open FileHandle, its permission/revision checks
// and closing. decodeRow, parseFrames and decodeFrame are injected so this
// function can be embedded in the built Host without importing runtime symbols.
// Malformed frames or rows, sequence gaps, torn tails, uncertain boundaries and
// exhausted budgets return null. Cancellation always throws.
export async function readHistoryTail({ handle, size, beforeSeq, maxMessages, turnWindow, signal, decodeRow, parseFrames, decodeFrame, deadlineMs, boundary, firstFrame, workBytes = 128 * 1024 * 1024 }) {
  const CHUNK = 128 * 1024
  const MAX_READ = Math.min(32 * 1024 * 1024, Math.floor(workBytes / 4))
  const MAX_DECODED = Math.min(96 * 1024 * 1024, workBytes - MAX_READ)
  const MAX_FRAMES = 65536
  const MAX_LINES = 300000
  const MAX_CANDIDATES = 131072
  const YIELD_MS = 4
  const DEFAULT_DEADLINE_MS = 5000
  const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
  const BUDGET = { budget: true }

  const abortError = () => {
    const error = new Error('The operation was aborted')
    error.name = 'AbortError'
    return error
  }
  const throwIfCancelled = () => {
    if (!signal || !signal.aborted) return
    if (typeof signal.throwIfAborted === 'function') signal.throwIfAborted()
    throw abortError()
  }
  const now = () => (typeof performance !== 'undefined' && performance && typeof performance.now === 'function' ? performance.now() : Date.now())
  const cpuTotalMs = () => {
    try {
      if (typeof process !== 'undefined' && process && typeof process.cpuUsage === 'function') {
        const usage = process.cpuUsage()
        if (usage && Number.isFinite(usage.user) && Number.isFinite(usage.system)) return (usage.user + usage.system) / 1000
      }
    } catch {}
    return 0
  }

  const startedAt = now()
  const cpuStart = cpuTotalMs()
  let lastYield = startedAt

  try {
    throwIfCancelled()
    if (!handle || typeof handle.read !== 'function') return null
    if (!Number.isSafeInteger(size) || size < 0) return null
    if (typeof decodeRow !== 'function' || typeof parseFrames !== 'function' || typeof decodeFrame !== 'function') return null
    if (maxMessages === undefined) maxMessages = 50
    if (!Number.isSafeInteger(maxMessages) || maxMessages <= 0) return null
    if (beforeSeq !== undefined && (!Number.isSafeInteger(beforeSeq) || beforeSeq < 0 || Object.is(beforeSeq, -0))) return null
    if (turnWindow !== undefined) {
      if (turnWindow === null || typeof turnWindow !== 'object' || Array.isArray(turnWindow)) return null
      if (!Number.isSafeInteger(turnWindow.minMessages) || turnWindow.minMessages <= 0 || turnWindow.minMessages > maxMessages) return null
      if (!Number.isSafeInteger(turnWindow.minTurns) || turnWindow.minTurns <= 0) return null
    }
    const effectiveDeadlineMs = deadlineMs === undefined ? DEFAULT_DEADLINE_MS : deadlineMs
    if (typeof effectiveDeadlineMs !== 'number' || !Number.isFinite(effectiveDeadlineMs) || effectiveDeadlineMs <= 0) return null
    if (size === 0) return null
    const deadlineAt = startedAt + effectiveDeadlineMs
    const budgetOk = () => now() < deadlineAt && cpuTotalMs() - cpuStart <= effectiveDeadlineMs

    let storage = Buffer.alloc(0)
    let cap = 0
    let dataOff = 0
    let dataLen = 0
    let bufStart = size
    let frameEnd = size
    let searchedFromAbs = null
    let totalRead = 0
    let totalDecoded = 0
    let framesDecoded = 0
    let linesDecoded = 0
    let candidateChecks = 0

    let throughSeq = -1
    let endOffset = null
    let minSeqCollected = Infinity
    let cut = null
    let count = 0
    let turns = 0
    const chunks = []
    const decoder = new TextDecoder('utf-8', { fatal: true })

    const checkpoint = async (force = false) => {
      throwIfCancelled()
      if (!budgetOk()) throw BUDGET
      const t = now()
      if (force || t - lastYield >= YIELD_MS) {
        lastYield = t
        await new Promise(resolve => setImmediate(resolve))
        throwIfCancelled()
        if (!budgetOk()) throw BUDGET
      }
    }

    const readOnce = async (target, offset, length, position) => {
      if (!signal || typeof signal.addEventListener !== 'function') return await handle.read(target, offset, length, position)
      throwIfCancelled()
      let onAbort
      const aborted = new Promise((_, reject) => {
        onAbort = () => {
          try { throwIfCancelled() } catch (error) { reject(error); return }
          reject(abortError())
        }
        if (signal.aborted) onAbort()
        else signal.addEventListener('abort', onAbort, { once: true })
      })
      try {
        return await Promise.race([handle.read(target, offset, length, position), aborted])
      } finally {
        if (typeof signal.removeEventListener === 'function') signal.removeEventListener('abort', onAbort)
      }
    }

    const readInto = async (target, targetOff, length, position) => {
      let done = 0
      while (done < length) {
        await checkpoint()
        throwIfCancelled()
        if (!budgetOk()) throw BUDGET
        const result = await readOnce(target, targetOff + done, length - done, position + done)
        throwIfCancelled()
        if (!result || !Number.isInteger(result.bytesRead) || result.bytesRead <= 0 || result.bytesRead > length - done) throw BUDGET
        done += result.bytesRead
        totalRead += result.bytesRead
        if (totalRead > MAX_READ) throw BUDGET
      }
    }

    const prepend = async len => {
      const position = bufStart - len
      if (dataLen === 0) {
        if (cap < len) { storage = Buffer.allocUnsafe(len); cap = len }
        dataOff = cap
      } else if (dataOff < len) {
        const needed = dataLen + len
        let nextCap = cap
        while (nextCap < needed) nextCap = nextCap > 0 ? Math.min(needed, nextCap * 2) : needed
        const next = Buffer.allocUnsafe(nextCap)
        storage.copy(next, nextCap - dataLen, dataOff, dataOff + dataLen)
        storage = next
        cap = nextCap
        dataOff = nextCap - dataLen
      }
      const readOff = dataOff - len
      await readInto(storage, readOff, len, position)
      dataOff = readOff
      dataLen += len
      bufStart = position
    }

    const validateHeader = decoded => {
      if (decoded.length === 0 || decoded[decoded.length - 1] !== 10) return false
      if (decoded.indexOf(10) !== decoded.length - 1) return false
      let header
      try {
        header = JSON.parse(decoder.decode(decoded.subarray(0, decoded.length - 1)))
      } catch {
        return false
      }
      if (header === null || typeof header !== 'object' || Array.isArray(header)) return false
      if (header.type !== 'session' || header.version !== 4) return false
      if (typeof header.id !== 'string') return false
      if (!Number.isSafeInteger(header.createdAt) || header.createdAt < 0 || Object.is(header.createdAt, -0)) return false
      if (typeof header.isSeeded !== 'boolean') return false
      if (!Number.isSafeInteger(header.delegationDepth) || header.delegationDepth < 0 || Object.is(header.delegationDepth, -0)) return false
      if (header.cwd !== undefined && typeof header.cwd !== 'string') return false
      if (header.parentSession !== undefined && typeof header.parentSession !== 'string') return false
      if (header.origin !== undefined && header.origin !== 'subagent' && header.origin !== 'side' && header.origin !== 'rewind') return false
      if (header.agentPreset !== undefined && typeof header.agentPreset !== 'string') return false
      return true
    }

    const consumeRows = async decoded => {
      if (decoded.length === 0) return []
      if (decoded[decoded.length - 1] !== 10) return null
      const rows = []
      let start = 0
      let lineNo = 0
      while (start < decoded.length) {
        const newline = decoded.indexOf(10, start)
        if (newline === -1) return null
        linesDecoded += 1
        if (linesDecoded > MAX_LINES) throw BUDGET
        if ((lineNo & 63) === 0) await checkpoint()
        else {
          throwIfCancelled()
          if (!budgetOk()) throw BUDGET
        }
        let event
        try {
          event = decodeRow(decoder.decode(decoded.subarray(start, newline)))
        } catch {
          return null
        }
        if (event === null || typeof event !== 'object' || Array.isArray(event) || typeof event.type !== 'string') return null
        if (!Number.isSafeInteger(event.seq) || event.seq < 0 || Object.is(event.seq, -0)) return null
        rows.push(event)
        start = newline + 1
        lineNo += 1
      }
      return rows
    }

    const findCandidate = async (minAbs, maxAbs) => {
      if (maxAbs < minAbs) return null
      const lowRel = dataOff + (minAbs - bufStart)
      const highRel = dataOff + (maxAbs - bufStart)
      let pos = storage.lastIndexOf(MAGIC, highRel)
      while (pos >= lowRel) {
        candidateChecks += 1
        if (candidateChecks > MAX_CANDIDATES) throw BUDGET
        await checkpoint()
        const absStart = bufStart + (pos - dataOff)
        const frameLen = frameEnd - absStart
        if (frameLen >= 8) {
          const slice = storage.subarray(pos, dataOff + dataLen)
          let parsed = null
          try {
            parsed = parseFrames(slice, 1)
          } catch {
            parsed = null
          }
          if (parsed && Array.isArray(parsed.frames) && parsed.frames.length === 1) {
            const frame = parsed.frames[0]
            const torn = parsed.tornStart
            if (frame && frame.start === 0 && frame.end === frameLen && (torn === undefined || torn === null)) {
              return { relStart: pos - dataOff, len: frameLen }
            }
          }
        }
        pos = pos > lowRel ? storage.lastIndexOf(MAGIC, pos - 1) : -1
      }
      return null
    }

    while (frameEnd > 0) {
      await checkpoint()
      let frameAbsStart, decoded
      if (firstFrame) {
        if (firstFrame.end !== frameEnd || !Number.isSafeInteger(firstFrame.start) ||
            firstFrame.start <= 0 || firstFrame.start >= frameEnd) return null
        decoded = firstFrame.raw
        frameAbsStart = firstFrame.start
        totalRead += frameEnd - frameAbsStart
        if (totalRead > MAX_READ) return null
        bufStart = frameAbsStart
        firstFrame = undefined
      } else {
        let found = null
        for (;;) {
          const minAbs = bufStart
          const maxAbs = searchedFromAbs === null ? frameEnd - 8 : Math.min(frameEnd - 8, searchedFromAbs - 1)
          if (maxAbs >= minAbs) {
            found = await findCandidate(minAbs, maxAbs)
            if (found) break
            searchedFromAbs = bufStart
          }
          if (bufStart === 0) return null
          const len = Math.min(CHUNK, bufStart)
          if (totalRead + len > MAX_READ) return null
          await prepend(len)
        }

        frameAbsStart = frameEnd - found.len
        const frameBytes = storage.subarray(dataOff + found.relStart, dataOff + found.relStart + found.len)
        try {
          decoded = decodeFrame(frameBytes)
        } catch {
          return null
        }
      }
      framesDecoded += 1
      if (framesDecoded > MAX_FRAMES) throw BUDGET
      if (!Buffer.isBuffer(decoded)) {
        if (decoded instanceof Uint8Array) decoded = Buffer.from(decoded.buffer, decoded.byteOffset, decoded.byteLength)
        else return null
      }
      totalDecoded += decoded.length
      if (totalDecoded > MAX_DECODED) throw BUDGET
      if (!budgetOk()) throw BUDGET

      if (frameAbsStart === 0) {
        if (!validateHeader(decoded)) return null
        if (minSeqCollected !== Infinity && minSeqCollected !== 0) return null
        if (cut === null) cut = 0
        frameEnd = 0
        dataLen = 0
        break
      }

      const rows = await consumeRows(decoded)
      if (rows === null) return null
      if (!budgetOk()) throw BUDGET
      if (rows.length > 0) {
        for (let i = 1; i < rows.length; i++) {
          if (rows[i].seq !== rows[i - 1].seq + 1) return null
        }
        if (minSeqCollected !== Infinity) {
          if (rows[rows.length - 1].seq + 1 !== minSeqCollected) return null
        } else {
          throughSeq = rows[rows.length - 1].seq
          endOffset = Math.min(throughSeq + 1, beforeSeq === undefined ? throughSeq + 1 : beforeSeq)
          if (endOffset <= 0) cut = 0
        }
        minSeqCollected = rows[0].seq
        chunks.push(rows)

        if (cut === null) {
          for (let i = rows.length - 1; i >= 0; i--) {
            const event = rows[i]
            if (event.seq >= endOffset) continue
            if (turnWindow !== undefined && event.type === 'turn/start') {
              turns += 1
              if (count >= turnWindow.minMessages && turns >= turnWindow.minTurns) {
                cut = event.seq
                break
              }
            }
            if (event.type !== 'user/message' && event.type !== 'assistant/message') continue
            if (event.surfaceOp !== 'append') continue
            count += 1
            let groupStart = event.seq
            if (event.sourceEventSeqs !== undefined) {
              const sources = event.sourceEventSeqs
              if (!Array.isArray(sources)) return null
              for (let si = 0; si < sources.length; si++) {
                const entry = sources[si]
                let source
                if (typeof entry === 'number') {
                  if (!Number.isSafeInteger(entry) || entry < 0) return null
                  source = entry
                } else if (Array.isArray(entry) && entry.length === 2) {
                  const first = entry[0]
                  const last = entry[1]
                  if (!Number.isSafeInteger(first) || first < 0 || !Number.isSafeInteger(last) || last < first) return null
                  source = first
                } else return null
                if (source < groupStart) groupStart = source
              }
            }
            if (count >= maxMessages) {
              cut = groupStart
              break
            }
          }
        }
        if (cut !== null && cut > 0 && minSeqCollected <= cut) {
          // A frame can contain rows on both sides of the requested page boundary.
          if (minSeqCollected === cut) boundary?.(frameAbsStart, cut - 1)
          else boundary?.(frameEnd, rows[rows.length - 1].seq)
        }
      }

      frameEnd = frameAbsStart
      dataLen = frameEnd - bufStart
      searchedFromAbs = null

      if (cut !== null && endOffset !== null) {
        if (cut >= endOffset) break
        if (cut > 0 && minSeqCollected <= cut) break
      }
    }

    if (throughSeq < 0) {
      throughSeq = -1
      endOffset = 0
      cut = 0
    }
    if (cut === null || endOffset === null) return null
    if (cut < 0 || cut > endOffset) return null

    const events = []
    for (let ci = chunks.length - 1; ci >= 0; ci--) {
      const rows = chunks[ci]
      for (let ri = 0; ri < rows.length; ri++) {
        const event = rows[ri]
        if (event.seq >= cut && event.seq < endOffset) events.push(event)
      }
    }
    if (events.length !== endOffset - cut) return null
    throwIfCancelled()
    if (!budgetOk()) return null
    return { events, hasMore: cut > 0, throughSeq }
  } catch (error) {
    if (signal && signal.aborted) throwIfCancelled()
    return null
  }
}
