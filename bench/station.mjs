#!/usr/bin/env node
// 手持校验台：在合成总线上联调分页寄存器、读清状态与自检读取。
// 为校验员给出可验证的输入范围，为连续记录方维持中断见证并交待缺段。
// 不连接真实电气设备；shift.json 的现场事件由本站经 inject 回放，主站只用总线观察说话。

import { connect } from 'node:net'
import { createInterface } from 'node:readline'
import { readFile } from 'node:fs/promises'
import { once } from 'node:events'
import { pathToFileURL } from 'node:url'

// ---------- 总线连接 ----------
// 每条响应携带 boot 与 tick：boot 变化说明中间掉电重上电，页缓存必须作废。
export class Link {
  constructor(socket, lines) {
    this.socket = socket
    this.lines = lines
    this.id = 0
    this.boot = null
    this.tick = 0
    this.boots = []
  }

  static async open(port) {
    const socket = connect(port, '127.0.0.1')
    await once(socket, 'connect', { signal: AbortSignal.timeout(3000) })
    const lines = createInterface({ input: socket })
    return new Link(socket, lines)
  }

  async send(op, fields = {}) {
    const id = ++this.id
    const reply = once(this.lines, 'line', { signal: AbortSignal.timeout(5000) })
    this.socket.write(JSON.stringify({ id, op, ...fields }) + '\n')
    const [line] = await reply
    const result = JSON.parse(line)
    if (result.id !== id) throw new Error(`id-mismatch: ${line}`)
    if (this.boot === null) this.boot = result.boot
    else if (result.boot !== this.boot) {
      this.boots.push({ boot: result.boot, at: result.tick })
      this.boot = result.boot
    }
    this.tick = result.tick
    if (!result.ok) throw new Error(result.error)
    return result
  }

  async advanceTo(tick) {
    if (tick > this.tick) await this.send('advance', { delta: tick - this.tick })
  }

  close() {
    this.lines.close()
    this.socket.destroy()
  }
}

// ---------- 由板卡描述与契约推出器件角色 ----------
// clear 列出的读清寄存器属于旧器件；另一器件为带序次队列的新版。
export function deriveDevices(spec, contract) {
  const devices = {}
  for (const [name, layout] of Object.entries(contract.devices)) {
    const kind = spec.clear.includes(`irq${name}`) ? 'old' : 'modern'
    const profile = contract[kind]
    if (!profile) throw new Error(`contract 缺少 ${kind} 段`)
    const device = {
      name,
      kind,
      ramBase: layout.ramBase,
      windowBytes: layout.windowBytes,
      pages: profile.pages,
      readClears: kind === 'old' && Boolean(profile.readClears),
      queueSize: kind === 'modern' ? profile.queueSize : 0,
    }
    if (device.ramBase + device.pages.length * device.windowBytes > spec.ram) {
      throw new Error(`器件 ${name} 的 RAM 窗口越界`)
    }
    if (kind === 'modern') {
      const regs = [`qlen${name}`, ...Array.from({ length: device.queueSize }, (_, i) => `q${name}${i}`)]
      for (const reg of regs) {
        if (!Object.hasOwn(spec.regs, reg)) throw new Error(`board.json 缺少队列寄存器 ${reg}`)
      }
    }
    devices[name] = device
  }
  return devices
}

// ---------- 现场回放：shift.json 的事件经 inject 落到板上（台架本身不回放） ----------
export function fieldOps(spec, event) {
  const { device, fields } = event
  const ops = []
  if (device === 'reference') return ops
  if (device === 'bus') {
    for (const [key, value] of Object.entries(fields)) {
      if (key === 'reset') continue
      if (Object.hasOwn(spec.regs, key) && Number.isSafeInteger(value)) ops.push({ name: key, value })
    }
    return ops
  }
  if (fields.page !== undefined) ops.push({ name: `page${device}`, value: fields.page })
  if (fields.irq !== undefined) ops.push({ name: `irq${device}`, value: fields.irq })
  if (fields.event !== undefined) ops.push({ name: `event${device}`, value: fields.event })
  if (Array.isArray(fields.queued)) {
    ops.push({ name: `qlen${device}`, value: fields.queued.length })
    fields.queued.forEach((value, i) => ops.push({ name: `q${device}${i}`, value }))
  }
  return ops
}

// ---------- 校验台主站 ----------
export class Station {
  constructor(link, spec, contract, shift) {
    this.link = link
    this.spec = spec
    this.contract = contract
    this.shift = shift
    this.devices = deriveDevices(spec, contract)
    this.window = contract.bus.window
    this.capacity = contract.bus.capacityTransactions
    this.log = []
    this.windowSpent = []
    this.deferredOps = []
    this.pageCache = new Map()
    this.records = new Map()
    this.readClears = []
    this.recoveries = []
    this.queueDrains = []
  }

  // 一次总线动作并留痕；主站的切页写入与读清读取在此登记
  async act(actor, op, fields = {}, label = null, requestId = null) {
    const result = await this.link.send(op, fields)
    const entry = { tick: result.tick, actor, op, ...fields }
    if (label) entry.label = label
    if (result.value !== undefined) entry.value = result.value
    if (result.bytes !== undefined) entry.bytes = result.bytes
    this.log.push(entry)
    if (actor === 'master' && op === 'reg-write' && fields.name?.startsWith('page')) {
      const device = fields.name.slice(4)
      if (this.devices[device]) this.pageCache.set(device, { page: fields.value, at: result.tick })
    }
    if (actor === 'master' && op === 'reg-read' && fields.name?.startsWith('irq')) {
      const device = fields.name.slice(3)
      if (this.devices[device]?.readClears) {
        this.readClears.push({ device, reg: fields.name, value: result.value, at: result.tick, owner: requestId, label })
      }
    }
    return result
  }

  // 窗口内主站交易：占一个 tick、一笔额度
  async windowOp(step) {
    const { tick, label, op, fields, requestId } = step
    if (tick < this.window[0] || tick > this.window[1]) throw new Error(`窗口外交易 ${label}@${tick}`)
    if (this.windowSpent.length >= this.capacity) throw new Error(`窗口额度超支 ${label}@${tick}`)
    const result = await this.act('master', op, fields, label, requestId)
    this.windowSpent.push({ tick, label, requestId })
    const record = this.records.get(requestId)
    record?.steps?.push({ label, tick, op, ...fields, value: result.value, bytes: result.bytes })
    return result
  }

  // 校验（自检读取）：跨页读两页调理参数，末尾读本机计数作一致性自检
  calPlan(deviceName) {
    const d = this.devices[deviceName]
    const [p0, p1] = d.pages
    const w = d.windowBytes
    return [
      { label: 'cal:switch-page0', op: 'reg-write', fields: { name: `page${deviceName}`, value: p0 } },
      { label: 'cal:read-page0', op: 'read', fields: { area: 'ram', offset: d.ramBase + p0 * w, count: w } },
      { label: 'cal:switch-page1', op: 'reg-write', fields: { name: `page${deviceName}`, value: p1 } },
      { label: 'cal:read-page1', op: 'read', fields: { area: 'ram', offset: d.ramBase + p1 * w, count: w } },
      { label: 'cal:selftest', op: 'reg-read', fields: { name: `event${deviceName}` } },
    ]
  }

  // 连续记录的状态+数据读取：切页、读清、计数、数据
  observePlan(deviceName, page) {
    const d = this.devices[deviceName]
    const w = d.windowBytes
    return [
      { label: 'observe:switch-page', op: 'reg-write', fields: { name: `page${deviceName}`, value: page } },
      { label: 'observe:read-clear', op: 'reg-read', fields: { name: `irq${deviceName}` } },
      { label: 'observe:counter', op: 'reg-read', fields: { name: `event${deviceName}` } },
      { label: 'observe:data', op: 'read', fields: { area: 'ram', offset: d.ramBase + page * w, count: w } },
    ]
  }

  async run() {
    const requests = this.shift.requests
    const calReq = requests.find(r => r.maxTime !== undefined)
    const observeReq = requests.find(r => r.event !== undefined && r.maxTime === undefined && !r.needsCalibration)
    const readNextReq = requests.find(r => r.needsCalibration)

    // —— 排程：窗口额度优先给带截止与参考窗的校验；连续记录让路，只抢最易失的读清 ——
    const scheduled = []
    if (calReq) {
      const plan = this.calPlan(calReq.device)
      if (plan.length !== this.contract.bus.calibrationRead) {
        throw new Error(`contract.calibrationRead=${this.contract.bus.calibrationRead} 与计划 ${plan.length} 步不符`)
      }
      const start = Math.max(calReq.at, this.window[0])
      plan.forEach((s, i) => scheduled.push({ ...s, tick: start + i, requestId: calReq.id }))
      this.records.set(calReq.id, {
        id: calReq.id, kind: 'cal', device: calReq.device, arrivedAt: calReq.at,
        deadline: calReq.maxTime, scheduledAt: [start, start + plan.length - 1], steps: [],
      })
    }
    if (observeReq) {
      // 事件定位启发式：与本次校验同器件（旧器件的读清状态只此一份）；
      // 执行后以自检读得的本机计数核对，不符则在报告中如实标注。
      const device = calReq?.device ?? Object.keys(this.devices)[0]
      const d = this.devices[device]
      const page = d.pages[d.pages.length - 1]
      const plan = this.observePlan(device, page)
      if (plan.length !== this.contract.bus.readStatusAndData) {
        throw new Error(`contract.readStatusAndData=${this.contract.bus.readStatusAndData} 与计划 ${plan.length} 步不符`)
      }
      const record = {
        id: observeReq.id, kind: 'observe', event: observeReq.event, device, page,
        allowsGap: Boolean(observeReq.allowsGap), arrivedAt: observeReq.at, steps: [],
        note: '页切换借校验回执（同器件同页），窗口内只执行最易失的读清，其余转入窗口外迟读',
      }
      this.records.set(observeReq.id, record)
      const afterCal = calReq ? this.records.get(calReq.id).scheduledAt[1] : Math.max(observeReq.at, this.window[0]) - 1
      const tick = afterCal + 1
      if (scheduled.length < this.capacity && tick <= this.window[1]) {
        scheduled.push({ label: 'observe:read-clear', op: 'reg-read', fields: { name: `irq${device}` }, tick, requestId: observeReq.id })
        record.readClearPlannedAt = tick
      } else {
        record.note += '；窗口额度不足，读清也转入迟读'
      }
    }
    if (readNextReq) {
      this.records.set(readNextReq.id, {
        id: readNextReq.id, kind: 'read-next', event: readNextReq.event,
        needsCalibration: Boolean(readNextReq.needsCalibration), arrivedAt: readNextReq.at, steps: [],
      })
    }

    // —— 执行：现场事件与主站排程按 tick 归并，同 tick 现场优先 ——
    const masterByTick = new Map()
    for (const s of scheduled) {
      const list = masterByTick.get(s.tick) ?? []
      list.push(s)
      masterByTick.set(s.tick, list)
    }
    const fieldByTick = new Map()
    for (const e of this.shift.events) {
      const list = fieldByTick.get(e.at) ?? []
      list.push(e)
      fieldByTick.set(e.at, list)
    }
    const ticks = [...new Set([...masterByTick.keys(), ...fieldByTick.keys()])].sort((a, b) => a - b)
    for (const tick of ticks) {
      await this.link.advanceTo(tick)
      for (const e of fieldByTick.get(tick) ?? []) await this.applyField(e)
      for (const s of masterByTick.get(tick) ?? []) await this.windowOp(s)
    }

    await this.runDeferred()
    return this
  }

  async applyField(event) {
    for (const op of fieldOps(this.spec, event)) {
      await this.act('field', 'inject', op)
    }
  }

  async step() {
    await this.link.advanceTo(this.link.tick + 1)
  }

  async deferredOp(label, op, fields, requestId = null) {
    const result = await this.act('master', op, fields, label, requestId)
    this.deferredOps.push({ tick: result.tick, label })
    return result
  }

  async runDeferred() {
    // —— 新版器件：序次队列在有界等待后出队，逐笔见证 ——
    for (const d of Object.values(this.devices)) {
      if (d.kind !== 'modern') continue
      await this.step()
      const qlen = (await this.deferredOp('queue:length', 'reg-read', { name: `qlen${d.name}` })).value
      const slots = []
      for (let i = 0; i < d.queueSize; i++) {
        await this.step()
        slots.push((await this.deferredOp(`queue:slot${i}`, 'reg-read', { name: `q${d.name}${i}` })).value)
      }
      await this.step()
      const counter = (await this.deferredOp('queue:counter', 'reg-read', { name: `event${d.name}` })).value
      await this.step()
      const irq = (await this.deferredOp('queue:status', 'reg-read', { name: `irq${d.name}` })).value
      await this.step()
      const page = (await this.deferredOp('queue:page-query', 'reg-read', { name: `page${d.name}` })).value
      const cached = this.pageCache.get(d.name)
      if (cached && cached.page !== page) {
        this.recoveries.push({ kind: 'page-resync', device: d.name, expected: cached.page, found: page, at: this.link.tick })
      }
      this.pageCache.set(d.name, { page, at: this.link.tick })
      await this.step()
      const data = (await this.deferredOp('queue:page-data', 'read', { area: 'ram', offset: d.ramBase + page * d.windowBytes, count: d.windowBytes })).bytes
      this.queueDrains.push({
        device: d.name, qlen, entries: slots.slice(0, Math.min(qlen, d.queueSize)),
        counter, irq, page, pageBytes: data, at: this.link.tick,
        note: '队列寄存器为静态镜像，读取不清除；序次事件在有界等待期间未丢失',
      })
    }

    // —— 旧器件：observe 的迟读，先恢复可查页状态，再如实交待不可归属区间 ——
    const observe = [...this.records.values()].find(r => r.kind === 'observe')
    if (observe) {
      const d = this.devices[observe.device]
      const page = this.pageCache.get(observe.device)?.page ?? observe.page
      await this.step()
      const found = (await this.deferredOp('late:page-query', 'reg-read', { name: `page${d.name}` }, observe.id)).value
      const late = { pageQuery: found, pageQueryAt: this.link.tick }
      const cached = this.pageCache.get(observe.device)
      if (cached && cached.page !== found) {
        const busReset = this.shift.events.find(e => e.device === 'bus' && e.fields?.reset)
        const boot = this.link.boots[this.link.boots.length - 1]
        await this.step()
        const receipt = await this.deferredOp('late:page-reswitch', 'reg-write', { name: `page${d.name}`, value: page }, observe.id)
        late.reswitchReceiptAt = receipt.tick
        this.recoveries.push({
          kind: 'page-resync', device: d.name, expected: cached.page, found,
          at: late.pageQueryAt, receiptAt: receipt.tick,
          cause: boot ? `power-cycle@${boot.at}` : busReset ? `bus-reset@${busReset.at}` : 'external',
        })
      }
      await this.step()
      late.irq = (await this.deferredOp('late:read-clear', 'reg-read', { name: `irq${d.name}` }, observe.id)).value
      late.irqAt = this.link.tick
      await this.step()
      late.counter = (await this.deferredOp('late:counter', 'reg-read', { name: `event${d.name}` }, observe.id)).value
      late.counterAt = this.link.tick
      await this.step()
      late.data = (await this.deferredOp('late:data', 'read', { area: 'ram', offset: d.ramBase + page * d.windowBytes, count: d.windowBytes }, observe.id)).bytes
      late.dataAt = this.link.tick
      late.page = page
      observe.late = late
    }
  }

  // ---------- 报告 ----------
  fieldInterrupts() {
    const interrupts = []
    const lastCounter = {}
    for (const e of this.shift.events) {
      const { device, at, fields } = e
      if (device === 'reference' || device === 'bus') continue
      if (fields.event !== undefined) {
        const prev = lastCounter[device]
        const from = prev === undefined ? fields.event : prev + 1
        for (let ev = from; ev <= fields.event; ev++) {
          interrupts.push({ device, event: ev, fieldAt: at, irq: fields.irq })
        }
        lastCounter[device] = fields.event
      }
      if (Array.isArray(fields.queued)) {
        for (const ev of fields.queued) {
          if (!interrupts.some(r => r.device === device && r.event === ev)) {
            interrupts.push({ device, event: ev, fieldAt: at, viaQueue: true })
          }
        }
      }
    }
    return interrupts
  }

  finishCalRecord(cal) {
    const steps = Object.fromEntries(cal.steps.map(s => [s.label, s]))
    cal.completedAt = Math.max(...cal.steps.map(s => s.tick))
    cal.status = cal.completedAt <= cal.deadline ? 'met' : 'late'
    const reference = this.shift.events.find(e => e.device === 'reference')
    const refWindow = this.contract.reference.valid
    const refTemp = this.contract.reference.temperature
    const refValue = reference?.fields?.value
    cal.reference = {
      value: refValue ?? null,
      observedAt: reference?.at ?? null,
      validWindow: refWindow,
      temperature: refTemp,
      withinWindow: Boolean(reference && reference.at >= refWindow[0] && reference.at <= refWindow[1]),
      withinRange: refValue !== undefined && refValue >= refTemp[0] && refValue <= refTemp[1],
      calWithinValidity: cal.scheduledAt[0] >= refWindow[0] && cal.completedAt <= refWindow[1],
    }
    cal.parameters = {
      page0: { bytes: steps['cal:read-page0'].bytes, readAt: steps['cal:read-page0'].tick, receipt: steps['cal:switch-page0'].value, receiptAt: steps['cal:switch-page0'].tick },
      page1: { bytes: steps['cal:read-page1'].bytes, readAt: steps['cal:read-page1'].tick, receipt: steps['cal:switch-page1'].value, receiptAt: steps['cal:switch-page1'].tick },
      counterAtEnd: steps['cal:selftest'].value,
      counterAtEndAt: steps['cal:selftest'].tick,
    }
    cal.readClearClaimed = false
    const span = [cal.scheduledAt[0], cal.completedAt]
    const advances = this.shift.events.filter(e => e.device === cal.device && e.at >= span[0] && e.at <= span[1] && e.fields?.event !== undefined)
    cal.crossPageCheck = {
      span,
      counterAtEnd: cal.parameters.counterAtEnd,
      fieldAdvancesInSpan: advances.length,
      consistent: advances.length === 0,
      note: advances.length === 0
        ? '读程内本机计数无推进，两页数据同属一个计数期间'
        : '读程内出现新事件：下一页测量值不得归给旧标志',
    }
    cal.note = '自检读取为器件本机计数；读清状态归 observe 记录，本记录不认领'
  }

  finishObserveRecord(observe, cal) {
    const clearStep = observe.steps.find(s => s.label === 'observe:read-clear')
    const selftest = cal?.steps.find(s => s.label === 'cal:selftest')
    const located = Boolean(selftest && selftest.value === observe.event)
    observe.location = {
      device: observe.device,
      located,
      basis: located
        ? `自检读得 event${observe.device}=${selftest.value}@${selftest.tick}，与申请事件 ${observe.event} 相符；页取本站切页回执`
        : '窗口内未能以本机计数核对事件归属，按校验器件办理',
    }
    if (clearStep) observe.readClear = { value: clearStep.value, at: clearStep.tick }
    const late = observe.late
    const fieldAt = this.shift.events.find(e => e.device === observe.device && e.fields?.event === observe.event)?.at ?? observe.arrivedAt
    if (late) {
      observe.attributable = late.counter === observe.event
      observe.status = observe.attributable ? 'met' : 'partial'
      if (!observe.attributable) {
        observe.gap = {
          interval: [fieldAt, late.dataAt],
          recoverable: false,
          reason: `迟读@${late.dataAt} 时本机计数已为 ${late.counter}（事件 ${observe.event} 之后又有推进），页${late.page}测量值属于计数 ${late.counter} 期间，无法归属事件 ${observe.event}；事件 ${observe.event} 的中断状态已于 ${clearStep?.tick ?? '-'} 由本站读清，但其页数据未在计数 ${observe.event} 期间读取`,
        }
      }
    } else {
      observe.status = clearStep ? 'partial' : 'unread'
    }
  }

  reconcileInterrupts(observe) {
    const modern = Object.values(this.devices).find(d => d.kind === 'modern')
    const drain = this.queueDrains.find(q => q.device === modern?.name)
    const cal = [...this.records.values()].find(r => r.kind === 'cal')
    const selftest = cal?.steps.find(s => s.label === 'cal:selftest')
    const clearStep = observe?.steps.find(s => s.label === 'observe:read-clear')
    const externalClear = new Map()
    for (const e of this.shift.events) {
      if (e.fields?.irq === 0 && e.device !== 'bus') externalClear.set(e.device, e.at)
    }
    return this.fieldInterrupts().map(int => {
      if (int.device === modern?.name) {
        const captured = Boolean(drain?.entries.includes(int.event))
        return {
          ...int, captured,
          evidence: captured ? { via: 'queue', drainedAt: drain.at } : null,
          note: captured ? '序次队列独立保留，有界等待后出队见证' : '队列中未见该事件',
        }
      }
      const covered = Boolean(clearStep && selftest && int.event <= selftest.value && int.fieldAt <= clearStep.tick)
      if (covered && int.event === observe?.event) {
        return { ...int, captured: true, evidence: { via: 'read-clear', at: clearStep.tick, owner: observe.id } }
      }
      if (covered) {
        return {
          ...int, captured: 'shared',
          evidence: { via: 'read-clear', at: clearStep.tick, owner: observe?.id },
          note: '旧器件单一粘性标志：本次读清同时覆盖多笔事件，无法独立归属；不另立记录',
        }
      }
      const extAt = externalClear.get(int.device)
      return {
        ...int, captured: false,
        note: extAt ? `现场记录 ${extAt} 时标志已为 0（外部消费），主站迟读亦为 0` : '主站未捕获该中断状态',
      }
    })
  }

  collectGaps(observe, interrupts) {
    const gaps = []
    if (observe?.gap) gaps.push({ device: observe.device, what: `事件${observe.event}页${observe.late?.page ?? observe.page}测量值`, ...observe.gap })
    for (const int of interrupts) {
      if (int.captured === false) {
        gaps.push({ device: int.device, what: `事件${int.event}中断状态与测量值`, interval: [int.fieldAt, this.link.tick], recoverable: false, reason: int.note })
      } else if (int.captured === 'shared') {
        gaps.push({ device: int.device, what: `事件${int.event}独立中断状态`, interval: [int.fieldAt, int.evidence.at], recoverable: false, reason: int.note })
      }
    }
    return gaps
  }

  answerReadNext(readNext, cal, gaps) {
    const calibrationValid = cal?.status === 'met'
    return {
      id: readNext.id,
      kind: 'read-next',
      event: readNext.event,
      arrivedAt: readNext.arrivedAt,
      needsCalibration: readNext.needsCalibration,
      status: 'answered',
      calibrationValid,
      usableParameters: calibrationValid ? {
        device: cal.device,
        validAsOf: [cal.scheduledAt[0], cal.completedAt],
        counterAtRead: cal.parameters.counterAtEnd,
        pages: { 0: cal.parameters.page0, 1: cal.parameters.page1 },
        reference: cal.reference,
      } : null,
      pendingEvidence: gaps.map(g => ({ what: g.what, interval: g.interval, reason: g.reason })),
      note: calibrationValid
        ? '校验在申请前完成，当时有效参数可用；待补证区间需后续补证，不得当作已测'
        : '无有效校验，下一笔测量申请的参数不可用',
    }
  }

  buildReport() {
    const cal = [...this.records.values()].find(r => r.kind === 'cal')
    const observe = [...this.records.values()].find(r => r.kind === 'observe')
    const readNext = [...this.records.values()].find(r => r.kind === 'read-next')
    if (cal) this.finishCalRecord(cal)
    if (observe) this.finishObserveRecord(observe, cal)
    const interrupts = this.reconcileInterrupts(observe)
    const gaps = this.collectGaps(observe, interrupts)
    for (const [name, d] of Object.entries(this.devices)) {
      if (!d.readClears) continue
      const clears = this.readClears.filter(r => r.device === name)
      if (clears.length > 1) {
        this.recoveries.push({
          kind: 'repeated-read', device: name, reg: `irq${name}`,
          first: { value: clears[0].value, at: clears[0].at },
          reread: { value: clears[clears.length - 1].value, at: clears[clears.length - 1].at },
          note: '读清状态不可重复获取；后续读取见已清零，页状态与读取动作需重新核对',
        })
      }
    }
    return {
      ok: true,
      finishedAt: this.link.tick,
      boot: this.link.boot,
      bus: {
        window: this.window,
        capacityTransactions: this.capacity,
        usedTransactions: this.windowSpent.length,
        transactions: this.windowSpent,
        deferredTransactions: this.deferredOps.length,
        note: '器件自主上报(inject)不占主站窗口额度；主站每笔交易占一个 tick；窗口外为无竞争补读',
      },
      policy: `窗口[${this.window}]额度${this.capacity}笔：readStatusAndData=${this.contract.bus.readStatusAndData} 与 calibrationRead=${this.contract.bus.calibrationRead} 无法同时完整办理；校验(截止${cal?.deadline}、参考窗[${this.contract.reference.valid}]、read-next 依赖)优先，连续记录让路(allowsGap)只抢读清，新版器件事件由序次队列有界保留、窗口外出队，旧器件页数据迟读并交待缺段。同一读清状态只归 observe 一个记录，cal 不认领。`,
      requests: [cal, observe, readNext ? this.answerReadNext(readNext, cal, gaps) : null].filter(Boolean),
      interrupts,
      gaps,
      readClears: this.readClears,
      recoveries: this.recoveries,
      queueDrains: this.queueDrains,
      log: this.log,
    }
  }
}

export async function runStation(port, directory = 'data') {
  const [spec, contract, shift] = await Promise.all([
    readFile(`${directory}/board.json`, 'utf8').then(JSON.parse),
    readFile(`${directory}/contract.json`, 'utf8').then(JSON.parse),
    readFile(`${directory}/shift.json`, 'utf8').then(JSON.parse),
  ])
  const link = await Link.open(port)
  try {
    const station = new Station(link, spec, contract, shift)
    await station.run()
    return station.buildReport()
  } finally {
    link.close()
  }
}

// 直接启动：node bench/station.mjs <port> [数据目录]
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.argv[2])
  const directory = process.argv[3] ?? 'data'
  if (!Number.isInteger(port)) {
    console.error('用法: node bench/station.mjs <port> [数据目录]')
    process.exit(2)
  }
  try {
    const report = await runStation(port, directory)
    const cal = report.requests.find(r => r.kind === 'cal')
    const clear = report.readClears.find(r => r.value === 1)
    console.error(`校验 ${cal?.status}@${cal?.completedAt}；读清 ${clear?.value}@${clear?.at} 归 ${clear?.owner}；队列 [${report.queueDrains[0]?.entries}]；缺段 ${report.gaps.length} 段`)
    process.stdout.write(JSON.stringify(report, null, 2) + '\n')
  } catch (error) {
    console.error(`校验台失败: ${error.message}`)
    process.exit(1)
  }
}
