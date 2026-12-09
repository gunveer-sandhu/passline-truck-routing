import { PlannerError, request } from './planner'
import type { Plan, PlanRequest } from './types'

export type LiveStage = 'starting' | 'routing' | 'weather' | 'ranking'
type Job = { id: string } & (
  | { status: Exclude<LiveStage, 'starting'> }
  | { status: 'complete'; plan: Plan }
  | { status: 'failed'; error: { message: string; code?: string } }
  | { status: 'cancelled' }
)

const RUN_TIMEOUT_MS = 26_000
const REQUEST_TIMEOUT_MS = 5_000
const POLL_MS = 450

function wait(signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    signal.throwIfAborted()
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal.reason)
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, POLL_MS)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

const isActive = (job: Job) => job.status === 'routing' || job.status === 'weather' || job.status === 'ranking'
const jobUrl = (id: string) => `/api/plans/${encodeURIComponent(id)}`

export async function planLiveTrip(input: PlanRequest, stopped: AbortSignal, onStage: (stage: LiveStage) => void) {
  const deadline = AbortSignal.timeout(RUN_TIMEOUT_MS)
  const work = AbortSignal.any([stopped, deadline])
  let job: Job | undefined
  let stage: LiveStage = 'starting'
  try {
    // Let admission return its ID after a local cancel so the server job can be stopped.
    job = await request<Job>('/api/plans', {
      method: 'POST',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    })
    while (true) {
      work.throwIfAborted()
      switch (job.status) {
        case 'complete': return job.plan
        case 'failed': throw new PlannerError(job.error.message, job.error.code)
        case 'cancelled': throw new Error('Live planning was canceled.')
        case 'routing':
        case 'weather':
        case 'ranking':
          if (job.status !== stage) {
            stage = job.status
            onStage(stage)
          }
          break
        default: throw new Error('The planner returned an unexpected job state.')
      }
      await wait(work)
      job = await request<Job>(jobUrl(job.id), {
        signal: AbortSignal.any([work, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
      })
    }
  } catch (error) {
    if (deadline.aborted || (error instanceof DOMException && error.name === 'TimeoutError')) {
      throw new Error('The planner took too long to respond. Please try again.')
    }
    if (error instanceof TypeError) throw new Error('The planner could not be reached. Check your connection and try again.')
    throw error
  } finally {
    if (job && isActive(job)) {
      void fetch(jobUrl(job.id), {
        method: 'DELETE',
        keepalive: true,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      }).catch(() => {})
    }
  }
}
