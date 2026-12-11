/* eslint-disable n/no-unsupported-features/node-builtins -- tests run on the dev machine's Node, not the module runtime */
// Offline tests for backup-aware tally (tools/backup-state.js). Fixtures copy the E2's formats (Dec 11 2026).
const { test } = require('node:test')
const assert = require('node:assert/strict')
const net = require('node:net')
const { parseBackupStates, onAirSourceId, BackupWatcher } = require('../tools/backup-state')

// The full-query reply is one line; these are the InputCfg parts that matter
const inputCfg = (id, name, state, slots) =>
	`<InputCfg id="${id}"><Name>${name}</Name><Config id="0"><VideoFormat id="0"><Name>1080p</Name></VideoFormat></Config>` +
	`<InBackUpCol id="0"><BackUpMode Min="0" Max="1">0</BackUpMode><BackUpState Min="-1" Max="3">${state}</BackUpState>` +
	slots
		.map(
			([cfg, still, dest], i) =>
				`<InBackUp id="${i}"><InputCfgIndex Min="-1" Max="767">${cfg}</InputCfgIndex><StillIndex Min="-1" Max="99">${still}</StillIndex>` +
				`<SrcType Min="0" Max="6">0</SrcType><DestIndex Min="-1" Max="127">${dest}</DestIndex></InBackUp>`,
		)
		.join('') +
	`</InBackUpCol></InputCfg>`
const EMPTY = [-1, -1, -1]
const fullReply = (gfx1State, pbaState) =>
	`<System id="0" GUID=""><SrcMgr id="0"><InputCfgCol id="0">` +
	inputCfg(0, 'GFX 1', gfx1State, [[1, -1, -1], EMPTY, [-1, 2, -1]]) +
	inputCfg(1, 'GFX 2', -1, [EMPTY, EMPTY, EMPTY]) +
	inputCfg(6, 'PB Center A', pbaState, [[7, -1, -1], EMPTY, EMPTY]) +
	inputCfg(7, 'PB Center B', -1, [EMPTY, EMPTY, EMPTY]) +
	`</InputCfgCol></SrcMgr><XMLType>4</XMLType><Resp>0</Resp></System>`

// listSources entries (subset of the E2's)
const SOURCES = [
	{ id: 4, Name: 'Outboards_PGM-5', SrcType: 2, InputCfgIndex: -1, StillIndex: -1, DestIndex: 0 },
	{ id: 6, Name: 'GFX 1-7', SrcType: 0, InputCfgIndex: 0, StillIndex: -1, DestIndex: -1 },
	{ id: 7, Name: 'GFX 2-8', SrcType: 0, InputCfgIndex: 1, StillIndex: -1, DestIndex: -1 },
	{ id: 12, Name: 'PB Center A-13', SrcType: 0, InputCfgIndex: 6, StillIndex: -1, DestIndex: -1 },
	{ id: 13, Name: 'PB Center B-14', SrcType: 0, InputCfgIndex: 7, StillIndex: -1, DestIndex: -1 },
	{ id: 20, Name: 'Black Slide.001-21', SrcType: 1, InputCfgIndex: -1, StillIndex: 2, DestIndex: -1 },
]

test('all inputs on primary: no states, tally unchanged', () => {
	const states = parseBackupStates(fullReply(-1, -1))
	assert.equal(states.size, 0)
	assert.equal(onAirSourceId(6, SOURCES, states), 6)
})

test('GFX 1 on backup 1: tally goes to GFX 2, GFX 1 lights nothing', () => {
	const states = parseBackupStates(fullReply(0, -1))
	assert.deepEqual([...states.keys()], [0])
	assert.equal(onAirSourceId(6, SOURCES, states), 7)
	assert.equal(onAirSourceId(12, SOURCES, states), 12) // other inputs untouched
	assert.equal(onAirSourceId(4, SOURCES, states), 4) // destination sources untouched
})

test('a still backup maps to the still source', () => {
	assert.equal(onAirSourceId(6, SOURCES, parseBackupStates(fullReply(2, -1))), 20)
})

test('a backup slot with nothing in it lights nothing', () => {
	assert.equal(onAirSourceId(6, SOURCES, parseBackupStates(fullReply(1, -1))), null)
})

test('the parser does not mix up neighboring inputs', () => {
	const states = parseBackupStates(fullReply(-1, 0))
	assert.deepEqual([...states.keys()], [6])
	assert.equal(onAirSourceId(12, SOURCES, states), 13)
	assert.equal(onAirSourceId(6, SOURCES, states), 6)
})

test('the watcher fires on a pushed backup notice, even split across chunks, and not on other notices', async () => {
	// As pushed by the E2 (pretty-printed) when PB Center A switched to backup 1
	const notice =
		'<System id="0">\n  <GuiId>441a4f3c-6798-4226-97d9-c0661726ebda</GuiId>\n  <SrcMgr id="0">\n    <InputCfgCol id="0">\n' +
		'      <InputCfg id="6">\n        <UmdColorStatus LegalValues="0 1 2 3 4 5">1</UmdColorStatus>\n        <InBackUpCol id="0">\n' +
		'          <BackUpState Min="-1" Max="3">0</BackUpState>\n        </InBackUpCol>\n      </InputCfg>\n    </InputCfgCol>\n  </SrcMgr>\n</System>\n'
	const other =
		'<System id="0">\n  <DestMgr id="0"><ScreenDestCol id="0"><ScreenDest id="0"><IsActive>1</IsActive></ScreenDest></ScreenDestCol></DestMgr>\n</System>\n'
	let fired = 0
	const server = net.createServer((sock) => {
		sock.write(other)
		setTimeout(() => {
			const cut = notice.indexOf('<InBackUpCol') + 5
			sock.write(notice.slice(0, cut))
			setTimeout(() => sock.write(notice.slice(cut)), 20)
		}, 50)
	})
	await new Promise((r) => server.listen(0, '127.0.0.1', r))
	const watcher = new BackupWatcher(
		() => {},
		() => fired++,
		{ debounceMs: 30 },
	)
	try {
		watcher.configure('127.0.0.1', server.address().port)
		await new Promise((r) => setTimeout(r, 300))
		assert.equal(fired, 1)
	} finally {
		watcher.close()
		server.close()
	}
})

// listSources {"type":1} on the E2 (Dec 11 2026)
const BACKGROUNDS = [
	{ id: 0, Name: 'PB Center A-1', InputCfgIndex: 6, StillIndex: -1 },
	{ id: 1, Name: 'PB Center B-2', InputCfgIndex: 7, StillIndex: -1 },
	{ id: 18, Name: 'BGStillGFX 1-19', InputCfgIndex: -1, StillIndex: 0 },
	{ id: 2, Name: 'BGBlack Slide.001-3', InputCfgIndex: -1, StillIndex: 2 },
]
const { backgroundSourceId } = require('../tools/backup-state')

test('background index maps to the main-list source (Center BG 0 = PB Center A, not MVROut1)', () => {
	assert.equal(backgroundSourceId(0, BACKGROUNDS, SOURCES), 12)
	assert.equal(backgroundSourceId(1, BACKGROUNDS, SOURCES), 13)
	assert.equal(backgroundSourceId(2, BACKGROUNDS, SOURCES), 20) // still background
	assert.equal(backgroundSourceId(9, BACKGROUNDS, SOURCES), null)
})

test('a background whose input is on backup tallies the backup', () => {
	const states = parseBackupStates(fullReply(-1, 0))
	assert.equal(onAirSourceId(backgroundSourceId(0, BACKGROUNDS, SOURCES), SOURCES, states), 13)
})
