// Used by the desktop build after the managed48 patches.
// LocalJobRegistry.readJob hands the result out once but keeps its reference
// until the job is removed. With DSH_JOBS_RELEASE=1, release that reference
// once the read response owns it. Offset readers use the separate output ring.

export const targets = ['jobs-local']

export function edits(target, q = '"') {
  if (target !== 'jobs-local') return []
  return [{
    name: 'release the job result after assembling its consuming read',
    from: [
      '	readJob(job) {',
      '		const read = job.ring.readFrom(job.modelCursor);',
      '		job.modelCursor = job.ring.total;',
      '		const result = isTerminal(job.status) && !job.resultDelivered ? job.result : void 0;',
      '		if (result !== void 0) job.resultDelivered = true;',
      '		if (isTerminal(job.status)) job.ring.trim(this.settledRetainBytes);',
      '		return {',
      '			chunks: read.chunks,',
      '			lossy: read.lossy,',
      '			...result !== void 0 ? { result } : {},',
      '			job: this.view(job)',
      '		};',
      '	}',
    ].join('\n'),
    to: [
      '	readJob(job) {',
      '		const read = job.ring.readFrom(job.modelCursor);',
      '		job.modelCursor = job.ring.total;',
      '		const result = isTerminal(job.status) && !job.resultDelivered ? job.result : void 0;',
      `		const releaseResult = result !== void 0 && process.env.DSH_JOBS_RELEASE === ${q}1${q};`,
      '		if (result !== void 0 && !releaseResult) job.resultDelivered = true;',
      '		if (isTerminal(job.status)) job.ring.trim(this.settledRetainBytes);',
      '		const response = {',
      '			chunks: read.chunks,',
      '			lossy: read.lossy,',
      '			...result !== void 0 ? { result } : {},',
      '			job: this.view(job)',
      '		};',
      '		if (releaseResult) {',
      '			job.resultDelivered = true;',
      '			job.result = void 0;',
      '			try {',
      `				process[Symbol.for(${q}dsh-build.desktop.health${q})]?.count?.(${q}jobsReleased${q}, 1);`,
      '			} catch {}',
      '		}',
      '		return response;',
      '	}',
    ].join('\n'),
  }]
}
