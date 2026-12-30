// Shared global test-worker pool with fair cross-job scheduling and slowest-first V3 ordering.
// Dependency-free so server.mjs and unit tests share the exact same scheduler logic.
import { V3_VERSION } from "./benchmark-config.mjs";

// Known long-running V3 outliers start first so multi-model batches never trap slow tests in the final wave.
export const V3_SLOWEST_FIRST_ORDER = Object.freeze([
  "nba-2k",
  "universe-video",
  "hollywood-parkour",
  "elden-ring",
  "cybersec-2026",
  "voice-editor",
  "drone-nyc",
  "gorilla-turtle",
  "banana-coffee"
]);

const V3_ORDER_RANK = new Map(V3_SLOWEST_FIRST_ORDER.map((id, index) => [id, index]));

function itemTestId(item) {
  return typeof item === "string" ? item : (item?.test?.id ?? item?.testId ?? item?.test_id ?? "");
}

export function orderPendingItems(items, benchmarkVersion) {
  const list = Array.isArray(items) ? items.slice() : [];
  if (list.length <= 1 || benchmarkVersion !== V3_VERSION) return list;
  // Array.prototype.sort is stable in Node, so any non-listed test IDs keep their relative order.
  return list.sort((a, b) => {
    const rankA = V3_ORDER_RANK.get(itemTestId(a)) ?? Infinity;
    const rankB = V3_ORDER_RANK.get(itemTestId(b)) ?? Infinity;
    return rankA - rankB;
  });
}

export function createGlobalTestPool(maxSlots = 9) {
  const limit = Math.max(1, maxSlots);
  let activeTotal = 0;
  const activeByJob = new Map();
  const waitersByJob = new Map();
  const jobOrder = [];
  let dispatchQueued = false;

  const activeFor = (jobId) => activeByJob.get(jobId) || 0;

  function pruneJob(jobId) {
    const queue = waitersByJob.get(jobId);
    if (queue && !queue.length) waitersByJob.delete(jobId);
    if (!activeFor(jobId) && !waitersByJob.has(jobId)) {
      const idx = jobOrder.indexOf(jobId);
      if (idx >= 0) jobOrder.splice(idx, 1);
    }
  }

  function nextFairJobId() {
    let bestId = null;
    let minActive = Infinity;
    for (const jobId of jobOrder) {
      if (!(waitersByJob.get(jobId)?.length > 0)) continue;
      const active = activeFor(jobId);
      if (active < minActive) {
        minActive = active;
        bestId = jobId;
      }
    }
    if (bestId == null) return null;
    // Rotate picked job to the back so equal-active jobs alternate fairly.
    const idx = jobOrder.indexOf(bestId);
    if (idx >= 0) {
      jobOrder.splice(idx, 1);
      jobOrder.push(bestId);
    }
    return bestId;
  }

  function scheduleDispatch() {
    if (dispatchQueued) return;
    dispatchQueued = true;
    queueMicrotask(dispatch);
  }

  function dispatch() {
    dispatchQueued = false;
    while (activeTotal < limit) {
      const jobId = nextFairJobId();
      if (jobId == null) break;
      const queue = waitersByJob.get(jobId);
      const waiter = queue.shift();
      if (!queue.length) waitersByJob.delete(jobId);
      activeTotal++;
      activeByJob.set(jobId, activeFor(jobId) + 1);
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        activeTotal = Math.max(0, activeTotal - 1);
        const next = activeFor(jobId) - 1;
        if (next > 0) activeByJob.set(jobId, next);
        else activeByJob.delete(jobId);
        pruneJob(jobId);
        scheduleDispatch();
      };
      waiter.resolve(release);
    }
  }

  function acquire(jobId) {
    return new Promise((resolve) => {
      if (!jobOrder.includes(jobId)) jobOrder.push(jobId);
      let queue = waitersByJob.get(jobId);
      if (!queue) {
        queue = [];
        waitersByJob.set(jobId, queue);
      }
      queue.push({ resolve });
      scheduleDispatch();
    });
  }

  function cancelWaiters(jobId) {
    const queue = waitersByJob.get(jobId);
    if (!queue) return;
    waitersByJob.delete(jobId);
    pruneJob(jobId);
    for (const waiter of queue) waiter.resolve(null);
  }

  function cancelAllWaiters() {
    for (const jobId of [...waitersByJob.keys()]) cancelWaiters(jobId);
  }

  function stats() {
    let waiting = 0;
    for (const queue of waitersByJob.values()) waiting += queue.length;
    return { limit, active: activeTotal, waiting, activeByJob: Object.fromEntries(activeByJob) };
  }

  return { limit, acquire, cancelWaiters, cancelAllWaiters, stats };
}

export async function runJobItemsWithPool({
  jobId,
  items,
  benchmarkVersion,
  perJobConcurrency,
  pool,
  isStopped,
  runItem
}) {
  const queue = orderPendingItems(items, benchmarkVersion);
  if (!queue.length) return;
  const width = Math.max(1, Math.min(perJobConcurrency, pool.limit, queue.length));
  let next = 0;
  let firstError = null;
  const stopped = () => Boolean(firstError) || Boolean(isStopped?.());

  const worker = async () => {
    while (!stopped()) {
      const item = queue[next++];
      if (!item) return;
      const release = await pool.acquire(jobId);
      if (!release) return;
      try {
        if (stopped()) return;
        await runItem(item);
      } catch (error) {
        if (!firstError) {
          firstError = error;
          pool.cancelWaiters(jobId);
        }
        return;
      } finally {
        release();
      }
    }
  };

  await Promise.all(Array.from({ length: width }, () => worker()));
  if (firstError) throw firstError;
}
