// Startup produksi tanpa shell. Dipanggil sebagai CMD saat ENTRYPOINT image = node.
// Menjalankan API Express dan nginx, lalu seed demo opsional setelah API sehat.
import { spawn } from 'node:child_process'

const children = new Set()
let shuttingDown = false
let exitCode = 0

function start(command, args) {
  const child = spawn(command, args, { stdio: 'inherit' })
  children.add(child)
  child.on('exit', (code, signal) => {
    children.delete(child)
    if (!shuttingDown) {
      exitCode = code ?? (signal ? 1 : 0)
      shutdown(exitCode)
    }
    if (shuttingDown && children.size === 0) process.exit(exitCode)
  })
  return child
}

function shutdown(code = 0) {
  if (shuttingDown) return
  shuttingDown = true
  exitCode = code
  for (const child of children) child.kill('SIGTERM')
  const force = setTimeout(() => process.exit(code), 5000)
  force.unref()
}

process.on('SIGTERM', () => shutdown(0))
process.on('SIGINT', () => shutdown(0))

start('su-exec', ['node', 'node', 'server/index.js'])
start('nginx', ['-g', 'daemon off;'])

if (String(process.env.SEED_DEMO_ACCOUNTS || '').toLowerCase() === 'true') {
  waitForApi().then(() => {
    const seed = spawn('su-exec', ['node', 'node', 'server/seed-demo.js'], { stdio: 'inherit' })
    seed.on('exit', (code) => {
      if (code) console.error('[entrypoint] Seed akun demo gagal.')
    })
  })
}

async function waitForApi() {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    try {
      const response = await fetch('http://127.0.0.1:3001/api/health')
      if (response.ok) return
    } catch { /* API belum siap */ }
    await new Promise((resolve) => setTimeout(resolve, 1000))
  }
}
