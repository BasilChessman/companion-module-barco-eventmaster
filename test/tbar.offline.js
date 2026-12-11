/* eslint-disable n/no-unsupported-features/node-builtins -- tests run on the dev machine's Node, not the module runtime */
// Offline tests for the XML T-bar driver: a fake frame on localhost, no real hardware.
// Run: yarn test
const test = require('node:test')
const assert = require('node:assert')
const net = require('net')
const { TbarDriver, TbarTracker, parseArmed, transPosXml, extractFullReply, TBAR_FULL } = require('../tools/xml-tbar')

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function stateXml(screens, auxes) {
	const dest = (tag, armed) =>
		armed
			.map(
				(a, i) =>
					`<${tag} id="${i}"><Mode Min="0" Max="1">0</Mode><IsActive LegalValues="0 1">${a}</IsActive><Name>${tag}${i}</Name></${tag}>`,
			)
			.join('')
	return (
		'<System id="0" GUID=""><DestMgr id="0">' +
		`<AuxDestCol id="0">${dest('AuxDest', auxes)}</AuxDestCol>` +
		`<ScreenDestCol id="0">${dest('ScreenDest', screens)}</ScreenDestCol>` +
		'</DestMgr><XMLType>4</XMLType><Resp>0</Resp></System>'
	)
}

const NOTICE =
	'<System id="0">\n  <DestMgr id="0">\n    <ScreenDestCol id="0">\n      <ScreenDest id="0">\n        <Transition id="0">\n          <TransPos Min="0" Max="4096">160</TransPos>\n        </Transition>\n      </ScreenDest>\n    </ScreenDestCol>\n  </DestMgr>\n</System>\n'

/**
 * Fake frame: answers the full query with `state()` (split in chunks) and records TransPos writes.
 * noisy: change notices before and after the reply, as the real E2 sends while a transition moves,
 * with the end marker split between chunks. answerQueries: how many queries get a reply at all.
 */
async function fakeFrame(state, { noisy = false, answerQueries = Infinity } = {}) {
	const writes = []
	let queries = 0
	const server = net.createServer((sock) => {
		sock.setEncoding('utf8')
		let buf = ''
		sock.on('data', (d) => {
			buf += d
			let end
			while ((end = buf.indexOf('</System>')) >= 0) {
				const msg = buf.slice(0, end + 9)
				buf = buf.slice(end + 9)
				if (msg.includes('<Query>3</Query>')) {
					queries++
					if (queries > answerQueries) continue
					const xml = state()
					if (noisy) {
						const cut = xml.length - 20 // inside the end marker
						sock.write(NOTICE + xml.slice(0, cut))
						setTimeout(() => sock.write(xml.slice(cut) + NOTICE + NOTICE), 5)
					} else {
						sock.write(xml.slice(0, 50))
						setTimeout(() => sock.write(xml.slice(50)), 5)
					}
				} else {
					const pos = /<TransPos>(\d+)<\/TransPos>/.exec(msg)
					const ids = [...msg.matchAll(/<(ScreenDest|AuxDest) id="(\d+)">/g)].map((m) => m[1][0] + m[2])
					if (pos) writes.push({ value: Number(pos[1]), ids })
					sock.write('<System id="0" GUID=""><XMLType>4</XMLType><Resp>0</Resp></System>')
				}
			}
		})
		sock.on('error', () => {})
	})
	await new Promise((r) => server.listen(0, '127.0.0.1', r))
	return { port: server.address().port, writes, queries: () => queries, close: () => server.close() }
}

const cleanups = []
test.afterEach(() => {
	while (cleanups.length) cleanups.pop()()
})

function driverFor(frame) {
	const logs = []
	const d = new TbarDriver((level, msg) => logs.push(`${level}: ${msg}`))
	d.configure('127.0.0.1', frame.port)
	cleanups.push(() => {
		d.close()
		frame.close?.()
	})
	return { d, logs }
}

test('parseArmed finds armed screens and auxes', () => {
	assert.deepStrictEqual(parseArmed(stateXml([1, 0, 1], [0, 1])), { screens: [0, 2], auxes: [1] })
})

test('transPosXml moves screens and auxes in one message', () => {
	assert.strictEqual(
		transPosXml({ screens: [0], auxes: [1] }, 2048),
		'<System id="0" GUID=""><DestMgr id="0"><ScreenDestCol id="0"><ScreenDest id="0"><Transition id="0"><TransPos>2048</TransPos></Transition></ScreenDest></ScreenDestCol><AuxDestCol id="0"><AuxDest id="1"><Transition id="0"><TransPos>2048</TransPos></Transition></AuxDest></AuxDestCol></DestMgr></System>',
	)
	assert.ok(!transPosXml({ screens: [0], auxes: [] }, 5).includes('AuxDestCol'))
})

test('tracker flips direction after a take', () => {
	const t = new TbarTracker()
	assert.strictEqual(t.update(0), null) // at rest at the 0 end
	assert.ok(t.update(0.5) > 2000)
	assert.strictEqual(t.update(1), TBAR_FULL)
	assert.strictEqual(t.update(1), null) // now resting at the 1 end
	assert.ok(t.update(0.5) > 2000) // moving back counts up again
	assert.strictEqual(t.update(0), TBAR_FULL)
})

test('full move drives all armed destinations and completes the take', async () => {
	const frame = await fakeFrame(() => stateXml([1, 1], [0, 1, 0]))
	const { d } = driverFor(frame)
	for (let v = 0; v <= 255; v += 5) {
		d.position(v, 0, 255, 15, false)
		await sleep(2)
	}
	d.position(255, 0, 255, 15, false)
	await sleep(200)
	const last = frame.writes.at(-1)
	assert.strictEqual(last.value, TBAR_FULL)
	assert.deepStrictEqual(last.ids, ['S0', 'S1', 'A1'])
	assert.ok(frame.writes.every((w) => w.ids.join() === 'S0,S1,A1'))
	const values = frame.writes.map((w) => w.value)
	assert.deepStrictEqual(
		values,
		[...values].sort((a, b) => a - b),
		'positions only go up',
	)
	assert.strictEqual(frame.queries(), 1)
	d.close()
	frame.close()
})

test('armed list is re-read for each move', async () => {
	let armed = [[1, 0], [0]]
	const frame = await fakeFrame(() => stateXml(...armed))
	const { d } = driverFor(frame)
	d.position(0, 0, 255, 15, false) // bar at rest at the 0 end
	d.position(128, 0, 255, 15, false)
	await sleep(80)
	d.position(255, 0, 255, 15, false) // take
	await sleep(80)
	assert.deepStrictEqual(frame.writes.at(-1), { value: TBAR_FULL, ids: ['S0'] })
	armed = [[0, 1], [1]]
	d.position(128, 0, 255, 15, false) // back the other way
	await sleep(80)
	assert.deepStrictEqual(frame.writes.at(-1).ids, ['S1', 'A0'])
	assert.strictEqual(frame.queries(), 2)
	d.close()
	frame.close()
})

test('nothing armed: warns once and writes nothing', async () => {
	const frame = await fakeFrame(() => stateXml([0, 0], [0]))
	const { d, logs } = driverFor(frame)
	d.position(100, 0, 255, 15, false)
	await sleep(60)
	d.position(120, 0, 255, 15, false)
	await sleep(60)
	assert.strictEqual(frame.writes.length, 0)
	assert.strictEqual(logs.filter((l) => l.includes('no destinations are armed')).length, 1)
	d.close()
	frame.close()
})

test('smooth mode glides and still ends with the take', async () => {
	const frame = await fakeFrame(() => stateXml([1], []))
	const { d } = driverFor(frame)
	for (let v = 0; v <= 255; v += 15) {
		d.position(v, 0, 255, 10, true)
		await sleep(20)
	}
	d.position(255, 0, 255, 10, true)
	await sleep(150)
	assert.ok(frame.writes.length > 10, `got ${frame.writes.length} writes`)
	assert.strictEqual(frame.writes.at(-1).value, TBAR_FULL)
	d.close()
	frame.close()
})

test('frame unreachable: logs a warning, no crash', async () => {
	const { d, logs } = driverFor({ port: 1 })
	d.position(128, 0, 255, 15, false)
	await sleep(200)
	assert.ok(logs.some((l) => l.startsWith('warn: T-bar send failed')))
	d.close()
})

test('extractFullReply ignores change notices around the reply', () => {
	const reply = stateXml([1, 0], [1])
	assert.strictEqual(extractFullReply(NOTICE + reply + NOTICE), reply)
	assert.strictEqual(extractFullReply(NOTICE + reply.slice(0, -10)), null)
	assert.deepStrictEqual(parseArmed(extractFullReply(NOTICE + reply + NOTICE)), { screens: [0], auxes: [0] })
})

test('armed read works while the frame sends change notices (no late take)', async () => {
	const frame = await fakeFrame(() => stateXml([1, 1], [0, 1]), { noisy: true })
	const { d, logs } = driverFor(frame)
	const t0 = performance.now()
	d.position(0, 0, 255, 15, false)
	d.position(128, 0, 255, 15, false)
	await sleep(100)
	assert.deepStrictEqual(frame.writes.at(-1)?.ids, ['S0', 'S1', 'A1'])
	assert.ok(performance.now() - t0 < 500)
	assert.ok(!logs.some((l) => l.includes('failed')), logs.join('; '))
})

test('a failed armed read falls back to the last known list', async () => {
	const frame = await fakeFrame(() => stateXml([1, 0], [1]), { answerQueries: 1 })
	const { d, logs } = driverFor(frame)
	d.position(0, 0, 255, 15, false)
	d.position(128, 0, 255, 15, false)
	await sleep(80)
	d.position(0, 0, 255, 15, false) // back to the start: the next move reads again
	await sleep(80)
	d.position(128, 0, 255, 15, false) // this read gets no reply
	await sleep(2300)
	assert.strictEqual(frame.queries(), 2)
	assert.deepStrictEqual(frame.writes.at(-1), { value: frame.writes.at(-1).value, ids: ['S0', 'A0'] })
	assert.ok(frame.writes.at(-1).value > 0)
	assert.ok(logs.some((l) => l.includes('using the last known list')))
})
