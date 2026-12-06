// 备份与恢复的进度跟踪：纯内存、单进程、不跨线程、不持久化。
// 每个任务对象独立；完成后的快照由调用方保留有限时间（设置层按需 60 秒）。
export function createProgress() {
  let phase = ''
  let total = 0
  let done = 0
  let percent = 0
  let message = ''
  let active = false
  let finishedAt = 0

  const recompute = () => {
    percent = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0
  }

  return {
    // 开始或复用一次进度。相同总量的再次 begin 只刷新阶段与消息，不清零已完成量。
    begin(totalCount, { phase: nextPhase, message: nextMessage } = {}) {
      const nextTotal = Number.isFinite(totalCount) ? Math.max(0, Math.trunc(totalCount)) : 0
      if (active && nextTotal === total) {
        if (nextPhase !== undefined) phase = nextPhase
        if (nextMessage !== undefined) message = nextMessage
        recompute()
        return
      }
      total = nextTotal
      done = 0
      active = true
      finishedAt = 0
      phase = nextPhase !== undefined ? nextPhase : phase
      message = nextMessage !== undefined ? nextMessage : message
      recompute()
    },

    step(n = 1) {
      if (!active) return
      const increment = Number.isFinite(n) ? Math.max(0, Math.trunc(n)) : 0
      done = Math.min(total, done + increment)
      recompute()
    },

    finish(nextMessage) {
      active = false
      finishedAt = Date.now()
      done = total
      percent = 100
      if (nextMessage !== undefined) message = nextMessage
    },

    state() {
      return { phase, total, done, percent, message }
    },
  }
}
