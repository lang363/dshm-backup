// 备份与恢复的进度跟踪：纯内存、单进程、不跨线程、不持久化。
// 支持按字节或按文件计数；自动计算速度与预计剩余时间。
export function createProgress() {
  let phase = ''
  let total = 0
  let done = 0
  let unit = 'files'
  let message = ''
  let active = false
  let startedAt = 0
  let lastAt = 0
  let lastDone = 0
  let speed = 0

  const clamp = n => (Number.isFinite(n) ? Math.max(0, Math.trunc(n)) : 0)

  const recompute = () => {
    const now = Date.now()
    if (active) {
      const deltaT = now - lastAt
      const deltaD = done - lastDone
      if (deltaT > 0 && deltaD > 0) {
        const instant = (deltaD * 1000) / deltaT
        // 指数平滑，避免速度数字来回跳
        speed = speed > 0 ? speed * 0.7 + instant * 0.3 : instant
        lastAt = now
        lastDone = done
      }
    }
  }

  return {
    begin(totalCount, { phase: nextPhase, message: nextMessage, unit: nextUnit } = {}) {
      const nextTotal = clamp(totalCount)
      if (active && nextTotal === total) {
        if (nextPhase !== undefined) phase = nextPhase
        if (nextMessage !== undefined) message = nextMessage
        if (nextUnit !== undefined) unit = nextUnit
        return
      }
      total = nextTotal
      done = 0
      active = true
      speed = 0
      startedAt = Date.now()
      lastAt = startedAt
      lastDone = 0
      if (nextUnit !== undefined) unit = nextUnit
      if (nextPhase !== undefined) phase = nextPhase
      if (nextMessage !== undefined) message = nextMessage
    },

    step(n = 1) {
      if (!active) return
      done = Math.min(total || Number.MAX_SAFE_INTEGER, done + clamp(n))
      recompute()
    },

    set(doneCount, { phase: nextPhase, message: nextMessage, unit: nextUnit } = {}) {
      if (!active) return
      done = Math.min(total || Number.MAX_SAFE_INTEGER, clamp(doneCount))
      if (nextPhase !== undefined) phase = nextPhase
      if (nextMessage !== undefined) message = nextMessage
      if (nextUnit !== undefined) unit = nextUnit
      recompute()
    },

    finish(nextMessage) {
      active = false
      done = total
      speed = 0
      if (nextMessage !== undefined) message = nextMessage
    },

    state() {
      const percent = total > 0 ? Math.min(100, Math.max(0, Math.round((done / total) * 1000) / 10)) : 0
      const remaining = total > 0 ? Math.max(0, total - done) : 0
      const etaMs = active && speed > 0 && remaining > 0 ? Math.min(24 * 3600 * 1000, Math.round((remaining / speed) * 1000)) : 0
      return {
        phase, total, done, unit, message,
        percent,
        speed: active ? Math.round(speed) : 0,
        etaMs,
        elapsedMs: startedAt ? Date.now() - startedAt : 0,
      }
    },
  }
}