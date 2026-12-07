import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { createInterface } from 'node:readline'
import { test } from 'node:test'
import { Link, deriveDevices, runStation } from '../bench/station.mjs'

async function withBoard(fn) {
  const child = spawn(process.execPath, ['bench/board.mjs', '0'], { stdio: ['ignore', 'pipe', 'inherit'] })
  const stdout = createInterface({ input: child.stdout })
  try {
    const [line] = await once(stdout, 'line', { signal: AbortSignal.timeout(3000) })
    const { port } = JSON.parse(line)
    await fn(port)
  } finally {
    stdout.close()
    if (child.exitCode === null) {
      const stop = once(child, 'exit')
      child.kill()
      await stop
    }
  }
}

test('契约、板卡描述与班次记录自洽（新寄存器与器件角色）', async () => {
  const spec = JSON.parse(await readFile('data/board.json', 'utf8'))
  const contract = JSON.parse(await readFile('data/contract.json', 'utf8'))
  const devices = deriveDevices(spec, contract)
  assert.equal(devices.A.kind, 'old')
  assert.equal(devices.A.readClears, true)
  assert.deepEqual(devices.A.pages, [0, 1])
  assert.equal(devices.B.kind, 'modern')
  assert.equal(devices.B.queueSize, 3)
  for (const reg of ['qlenB', 'qB0', 'qB1', 'qB2']) assert.ok(Object.hasOwn(spec.regs, reg), reg)
  assert.deepEqual(spec.clear, ['irqA'])
  // 两种读取都要占总线机会，窗口内无法同时完整办理：冲突必须存在并被交待
  assert.ok(contract.bus.readStatusAndData + contract.bus.calibrationRead > contract.bus.capacityTransactions)
})

test('校验台在窗口额度内完成自检读取，连续记录方获得读清与队列见证', { timeout: 15000 }, async () => {
  await withBoard(async (port) => {
    const report = await runStation(port, 'data')

    // 窗口与额度：6 笔全部落在窗口内，未超支
    assert.equal(report.bus.usedTransactions, 6)
    assert.ok(report.bus.usedTransactions <= report.bus.capacityTransactions)
    assert.ok(report.bus.transactions.every(t => t.tick >= 24 && t.tick <= 39))
    // 窗口内的主站交易：校验 5 笔 + 读清 1 笔
    assert.deepEqual(report.bus.transactions.map(t => t.label), [
      'cal:switch-page0', 'cal:read-page0', 'cal:switch-page1', 'cal:read-page1', 'cal:selftest',
      'observe:read-clear',
    ])

    // 校验：窗口内完成，参考端给出可验证输入范围
    const cal = report.requests.find(r => r.kind === 'cal')
    assert.equal(cal.status, 'met')
    assert.deepEqual(cal.scheduledAt, [25, 29])
    assert.ok(cal.completedAt <= 36)
    assert.equal(cal.reference.value, 21)
    assert.equal(cal.reference.observedAt, 27)
    assert.equal(cal.reference.withinWindow, true)
    assert.equal(cal.reference.withinRange, true)
    assert.equal(cal.reference.calWithinValidity, true)
    assert.equal(cal.parameters.counterAtEnd, 32)
    assert.equal(cal.parameters.page0.bytes[0], 31)
    assert.equal(cal.parameters.page0.receipt, 0)
    assert.equal(cal.parameters.page1.receipt, 1)
    assert.equal(cal.readClearClaimed, false)
    assert.equal(cal.crossPageCheck.consistent, true)

    // 观察：读清被真正接收并归属 observe；迟读如实交待不可归属
    const observe = report.requests.find(r => r.kind === 'observe')
    assert.equal(observe.status, 'partial')
    assert.equal(observe.location.located, true)
    assert.equal(observe.readClear.value, 1)
    assert.equal(observe.readClear.at, 30)
    assert.equal(observe.late.pageQuery, 0)
    assert.equal(observe.late.reswitchReceiptAt, 50)
    assert.equal(observe.late.irq, 0)
    assert.equal(observe.late.counter, 33)
    assert.equal(observe.attributable, false)
    assert.deepEqual(observe.gap.interval, [21, 53])
    assert.equal(observe.gap.recoverable, false)

    // 同一读清状态只归一个记录
    const owned = report.readClears.filter(r => r.value === 1)
    assert.equal(owned.length, 1)
    assert.equal(owned[0].owner, 'observe')
    assert.ok(report.readClears.some(r => r.value === 0 && r.at === 51))

    // 中断对照：真捕获 / 共享标志 / 未捕获 / 队列见证
    const byKey = Object.fromEntries(report.interrupts.map(i => [`${i.device}/${i.event}`, i]))
    assert.equal(byKey['A/32'].captured, true)
    assert.equal(byKey['A/32'].evidence.via, 'read-clear')
    assert.equal(byKey['A/31'].captured, 'shared')
    assert.equal(byKey['A/33'].captured, false)
    assert.equal(byKey['B/81'].captured, true)
    assert.equal(byKey['B/81'].evidence.via, 'queue')
    assert.equal(byKey['B/82'].captured, true)

    // 无法复原的间隙
    assert.ok(report.gaps.some(g => g.interval[0] === 21 && g.interval[1] === 53 && g.recoverable === false))
    assert.ok(report.gaps.some(g => g.interval[0] === 31))
    assert.ok(report.gaps.some(g => g.interval[0] === 5 && g.interval[1] === 30))

    // 恢复：总线重置后页状态重新可查并拿重切回执；重复读见 0
    const resync = report.recoveries.find(r => r.kind === 'page-resync' && r.device === 'A')
    assert.equal(resync.expected, 1)
    assert.equal(resync.found, 0)
    assert.equal(resync.at, 49)
    assert.equal(resync.receiptAt, 50)
    assert.equal(resync.cause, 'bus-reset@40')
    const reread = report.recoveries.find(r => r.kind === 'repeated-read')
    assert.deepEqual(reread.first, { value: 1, at: 30 })
    assert.deepEqual(reread.reread, { value: 0, at: 51 })

    // 下一笔测量申请：当时有效参数与待补证区间
    const next = report.requests.find(r => r.kind === 'read-next')
    assert.equal(next.status, 'answered')
    assert.equal(next.calibrationValid, true)
    assert.deepEqual(next.usableParameters.validAsOf, [25, 29])
    assert.equal(next.usableParameters.counterAtRead, 32)
    assert.equal(next.usableParameters.reference.value, 21)
    assert.ok(next.pendingEvidence.length >= 2)

    // 新版器件的序次队列在有界等待后完整出队
    const drain = report.queueDrains.find(q => q.device === 'B')
    assert.deepEqual(drain.entries, [81, 82])
    assert.equal(drain.counter, 81)
    assert.equal(drain.irq, 1)
    assert.equal(drain.page, 1)
  })
})

test('掉电挂起后 boot 变化被发现，页状态与读清动作重新可查', { timeout: 10000 }, async () => {
  await withBoard(async (port) => {
    const link = await Link.open(port)
    try {
      assert.equal((await link.send('reg-write', { name: 'pageA', value: 1 })).value, 1)
      assert.equal((await link.send('reg-read', { name: 'irqA' })).value, 1)
      assert.equal((await link.send('reg-read', { name: 'irqA' })).value, 0)
      await link.send('power-off')
      assert.equal((await link.send('reg-read', { name: 'pageA' }).catch(e => e)).message, 'board-off')
      assert.equal((await link.send('power-on')).powered, true)
      assert.equal(link.boots.length, 1)
      assert.equal(link.boots[0].boot, 2)
      assert.equal((await link.send('reg-read', { name: 'pageA' })).value, 0)
      assert.equal((await link.send('reg-read', { name: 'irqA' })).value, 1)
    } finally {
      link.close()
    }
  })
})
