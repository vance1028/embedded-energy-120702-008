import { createServer } from 'node:net'
import { createInterface } from 'node:readline'
import { readFile } from 'node:fs/promises'

const port = Number(process.argv[2] ?? 0)
const directory = process.argv[3] ?? 'data'
const spec = JSON.parse(await readFile(directory + '/board.json', 'utf8'))
const memory = await readFile(directory + '/initial.bin')
if (memory.length !== spec.ram + spec.flash) throw new Error('内存大小和板卡描述不一致')
const ram = Buffer.from(memory.subarray(0, spec.ram))
const flash = Buffer.from(memory.subarray(spec.ram))
let registers = { ...spec.regs }
let boot = 1
let ticks = 0
let powered = true
const wear = new Map()

function integer(value, limit) {
  return Number.isInteger(value) && value >= 0 && value <= limit
}

function span(area, offset, size) {
  const region = area === 'ram' ? ram : area === 'flash' ? flash : null
  if (!region || !integer(offset, region.length) || !integer(size, region.length - offset)) return null
  return region.subarray(offset, offset + size)
}

function execute(request) {
  const { op, area, offset, count, name, value, bytes, cutAfter, delta } = request ?? {}
  if (op === 'power-on') {
    if (!powered) {
      boot += 1
      ticks = 0
      registers = { ...spec.regs }
      powered = true
    }
    return { powered }
  }
  if (op === 'power-off') {
    powered = false
    ram.fill(0, spec.retainRamBytes ?? 0)
    return { powered }
  }
  if (op === 'inspect') return { powered, ram: ram.length, flash: flash.length, wear: [...wear] }
  if (!powered) throw new Error('board-off')
  if (op === 'advance' && integer(delta, 1000000)) {
    ticks += delta
    return { tick: ticks }
  }
  if (op === 'reg-read' && Object.hasOwn(registers, name)) {
    const found = registers[name]
    if (spec.clear.includes(name)) registers[name] = 0
    return { value: found }
  }
  if ((op === 'reg-write' || op === 'inject') && Object.hasOwn(registers, name) && Number.isSafeInteger(value)) {
    registers[name] = value
    return { value }
  }
  if (op === 'read') {
    const part = span(area, offset, count)
    if (!part) throw new Error('invalid-range')
    return { bytes: [...part] }
  }
  if (op === 'write') {
    if (!Array.isArray(bytes) || bytes.length === 0 || !bytes.every(byte => integer(byte, 255))) throw new Error('invalid-bytes')
    const part = span(area, offset, bytes.length)
    if (!part) throw new Error('invalid-range')
    if (area === 'flash' && Math.floor(offset / spec.page) !== Math.floor((offset + bytes.length - 1) / spec.page)) throw new Error('page-crossing')
    if (area === 'flash' && spec.storageType !== 'eeprom' && bytes.some((byte, index) => (part[index] & byte) !== byte)) throw new Error('erase-required')
    if (cutAfter !== undefined && !integer(cutAfter, bytes.length)) throw new Error('invalid-cut')
    const actual = cutAfter ?? bytes.length
    Buffer.from(bytes.slice(0, actual)).copy(part)
    if (area === 'flash') {
      const page = Math.floor(offset / spec.page)
      wear.set(page, (wear.get(page) ?? 0) + 1)
    }
    if (cutAfter !== undefined) {
      powered = false
      ram.fill(0, spec.retainRamBytes ?? 0)
    }
    return { written: actual, powered }
  }
  if (op === 'erase') {
    const size = spec.sector ?? spec.page * 2
    if (!integer(offset, flash.length) || offset % size !== 0 || !span('flash', offset, size)) throw new Error('invalid-sector')
    flash.fill(255, offset, offset + size)
    for (let page = offset / spec.page; page < (offset + size) / spec.page; page++) {
      wear.set(page, (wear.get(page) ?? 0) + 1)
    }
    return { erased: size }
  }
  throw new Error('invalid-command')
}

const server = createServer(socket => {
  const lines = createInterface({ input: socket, crlfDelay: Infinity })
  socket.on('error', () => socket.destroy())
  lines.on('line', line => {
    if (line.length > 8192) {
      socket.destroy()
      return
    }
    let id = null
    try {
      const request = JSON.parse(line)
      id = request.id
      if (!Number.isSafeInteger(id)) throw new Error('invalid-id')
      const payload = execute(request)
      socket.write(JSON.stringify({ id, boot, tick: ticks, ok: true, ...payload }) + '\n')
    } catch (error) {
      socket.write(JSON.stringify({ id, boot, tick: ticks, ok: false, error: error.message }) + '\n')
    }
  })
})
server.listen(port, '127.0.0.1', () => console.log(JSON.stringify({ port: server.address().port })))
