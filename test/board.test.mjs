import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { createInterface } from 'node:readline'
import { connect } from 'node:net'
import { test } from 'node:test'

const spec = JSON.parse(await readFile('data/board.json', 'utf8'))
const book = JSON.parse(await readFile('data/shift.json', 'utf8'))
const initial = await readFile('data/initial.bin')

test('台架的地址和历史来件可读', () => {
  assert.equal(initial.length, spec.ram + spec.flash)
  assert.ok(spec.flash % spec.page === 0)
  assert.equal(new Set(book.requests.map(row => row.id)).size, book.requests.length)
  assert.ok(book.events.every(row => Number.isInteger(row.at) && typeof row.device === 'string'))
})

test('独立进程的串口替身、寄存器、页编程及掉电读回', { timeout: 10000 }, async () => {
  const child = spawn(process.execPath, ['bench/board.mjs', '0'], { stdio: ['ignore', 'pipe', 'inherit'] })
  const stdout = createInterface({ input: child.stdout })
  let socket
  let input
  try {
    const [line] = await once(stdout, 'line', { signal: AbortSignal.timeout(3000) })
    const { port } = JSON.parse(line)
    socket = connect(port, '127.0.0.1')
    await once(socket, 'connect', { signal: AbortSignal.timeout(2000) })
    input = createInterface({ input: socket })
    let id = 0
    async function send(op, fields = {}) {
      const request = JSON.stringify({ id: ++id, op, ...fields }) + '\n'
      const reply = once(input, 'line', { signal: AbortSignal.timeout(2000) })
      socket.write(request.slice(0, 4))
      socket.write(request.slice(4))
      const result = JSON.parse((await reply)[0])
      assert.equal(result.id, id)
      return result
    }
    const key = Object.keys(spec.regs)[0]
    assert.equal((await send('reg-read', { name: key })).value, spec.regs[key])
    assert.equal((await send('reg-write', { name: key, value: 37 })).value, 37)
    assert.equal((await send('advance', { delta: 7 })).tick, 7)
    for (const name of spec.clear) {
      await send('inject', { name, value: 1 })
      assert.equal((await send('reg-read', { name })).value, 1)
      assert.equal((await send('reg-read', { name })).value, 0)
    }
    const sector = spec.sector ?? spec.page * 2
    const offset = Math.floor((spec.flash - sector) / sector) * sector
    assert.equal((await send('erase', { offset })).erased, sector)
    const interrupted = await send('write', { area: 'flash', offset, bytes: [17, 9, 3, 2], cutAfter: 2 })
    assert.equal(interrupted.written, 2)
    assert.equal(interrupted.powered, false)
    assert.equal((await send('read', { area: 'flash', offset, count: 4 })).error, 'board-off')
    assert.equal((await send('power-on')).boot, 2)
    assert.deepEqual((await send('read', { area: 'flash', offset, count: 4 })).bytes, [17, 9, 255, 255])
    assert.equal((await send('reg-read', { name: key })).value, spec.regs[key])
  } finally {
    input?.close()
    socket?.destroy()
    stdout.close()
    if (child.exitCode === null) {
      const stop = once(child, 'exit')
      child.kill()
      await stop
    }
  }
})
