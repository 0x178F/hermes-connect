import fs from 'node:fs'
import path from 'node:path'

const MAX_DIAG_LOG_BYTES = 5 * 1024 * 1024
const DIAG_BURST_WINDOW_MS = 1000
const DIAG_BURST_MAX_LINES = 40

function sanitizeDiagMessage(msg) {
  return String(msg ?? '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/[\x00-\x1f\x7f]/g, '')
    .slice(0, 1024)
}

function diagLogPathFor(statePath) {
  return path.join(path.dirname(statePath), 'gatekeeper-e2e.log')
}

export function rotateDiagLogIfNeeded(statePath, { keepTwo = false } = {}) {
  const logPath = diagLogPathFor(statePath)
  try {
    if (!fs.existsSync(logPath)) return false
    const st = fs.statSync(logPath)
    if (st.size <= MAX_DIAG_LOG_BYTES) return false
    if (keepTwo) {
      try {
        fs.rmSync(`${logPath}.2`, { force: true })
      } catch {}
      try {
        fs.renameSync(`${logPath}.1`, `${logPath}.2`)
      } catch {}
    }
    fs.renameSync(logPath, `${logPath}.1`)
    try {
      fs.chmodSync(`${logPath}.1`, 0o600)
    } catch {}
    return true
  } catch {
    return false
  }
}

export function appendDiagLine(statePath, msg) {
  const logPath = diagLogPathFor(statePath)
  try {
    fs.appendFileSync(
      logPath,
      `${new Date().toISOString()} ${sanitizeDiagMessage(msg)}\n`,
      { mode: 0o600 },
    )
  } catch {}
}

export function createDiagLogger(statePath, { rotateOnWrite = false } = {}) {
  const logPath = diagLogPathFor(statePath)
  let windowStart = 0
  let linesInWindow = 0
  let writesSinceRotateCheck = 0
  return msg => {
    const now = Date.now()
    if (now - windowStart >= DIAG_BURST_WINDOW_MS) {
      windowStart = now
      linesInWindow = 0
    }
    if (linesInWindow >= DIAG_BURST_MAX_LINES) return
    linesInWindow += 1
    try {
      fs.appendFileSync(
        logPath,
        `${new Date(now).toISOString()} ${sanitizeDiagMessage(msg)}\n`,
        { mode: 0o600 },
      )
      if (rotateOnWrite) {
        writesSinceRotateCheck += 1
        if (writesSinceRotateCheck >= 32) {
          writesSinceRotateCheck = 0
          try {
            const st = fs.statSync(logPath)
            if (st.size > MAX_DIAG_LOG_BYTES && rotateDiagLogIfNeeded(statePath)) {
              fs.appendFileSync(
                logPath,
                `${new Date().toISOString()} rotated at ${st.size} bytes\n`,
                { mode: 0o600 },
              )
            }
          } catch {}
        }
      }
    } catch {}
  }
}
