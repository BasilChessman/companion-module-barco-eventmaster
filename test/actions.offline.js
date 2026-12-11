/* eslint-disable n/no-unsupported-features/node-builtins -- tests run on the dev machine's Node, not the module runtime */
// Offline tests of action callbacks: the module's real action code with the frame calls stubbed out.
// Sources and backgrounds copy the E2's lists (Dec 11 2026).
const { test } = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const fs = require('node:fs')
const Module = require('node:module')

// Load eventmaster.js without starting the Companion entrypoint
function loadModuleClass() {
	const file = path.join(__dirname, '..', 'eventmaster.js')
	const src = fs
		.readFileSync(file, 'utf8')
		.replace(/runEntrypoint\(BarcoInstance, UpgradeScripts\)/, 'module.exports = BarcoInstance')
	const m = new Module(file)
	m.filename = file
	m.paths = Module._nodeModulePaths(path.dirname(file))
	m._compile(src, file)
	return m.exports
}
const Barco = loadModuleClass()

const SOURCES = [
	{ id: 0, Name: 'MVROut1-1', SrcType: 6, InputCfgIndex: -1, StillIndex: -1, DestIndex: -1 },
	{ id: 1, Name: 'MVROut2-2', SrcType: 6, InputCfgIndex: -1, StillIndex: -1, DestIndex: -1 },
	{ id: 4, Name: 'Outboards_PGM-5', SrcType: 2, InputCfgIndex: -1, StillIndex: -1, DestIndex: 0 },
	{ id: 6, Name: 'GFX 1-7', SrcType: 0, InputCfgIndex: 0, StillIndex: -1, DestIndex: -1 },
	{ id: 7, Name: 'GFX 2-8', SrcType: 0, InputCfgIndex: 1, StillIndex: -1, DestIndex: -1 },
	{ id: 12, Name: 'PB Center A-13', SrcType: 0, InputCfgIndex: 6, StillIndex: -1, DestIndex: -1 },
]
const BACKGROUNDS = [
	{ id: 0, Name: 'PB Center A-1', InputCfgIndex: 6, StillIndex: -1 },
	{ id: 1, Name: 'PB Center B-2', InputCfgIndex: 7, StillIndex: -1 },
]

// An instance with data loaded and every frame call recorded as [method, ...args]
function makeInstance() {
	const inst = Object.create(Barco.prototype)
	inst.log = () => {}
	inst.config = { auth_mode: 'none' }
	inst.CHOICES_FREEZE = []
	inst.CHOICES_TESTPATTERN = []
	const byId = (arr) => Object.fromEntries(arr.map((x) => [x.id, x]))
	inst.eventmasterData = {
		presets: {},
		sources: byId(SOURCES),
		backgrounds: BACKGROUNDS,
		cues: {},
		userKeys: {},
		ScreenDestinations: { 0: { id: 0, Name: 'Outboards' }, 1: { id: 1, Name: 'Center' } },
		AuxDestinations: {},
	}
	inst.calls = []
	inst.eventmaster = new Proxy(
		{},
		{
			get:
				(_t, method) =>
				(...args) =>
					inst.calls.push([method, ...args.filter((a) => typeof a !== 'function')]),
		},
	)
	inst.actions = inst.getActions()
	return inst
}
const run = (inst, id, options) => {
	inst.calls = []
	inst.actions[id].callback({ options })
	return inst.calls
}

test('Change Screen Content: layer source goes out as the source ID (was the input number, so MVRs came up)', () => {
	const inst = makeInstance()
	const [[method, params]] = run(inst, 'change_screen_content', { screenDestination: 1, layerId: 1, layerSource: 6 })
	assert.equal(method, 'changeContent')
	assert.deepEqual(params.Layers, [{ id: 1, LastSrcIdx: 6 }])
})

test('Change Screen Content: backgrounds list the background list and send its index', () => {
	const inst = makeInstance()
	const opt = inst.actions.change_screen_content.options.find((o) => o.id === 'pgmBackground')
	assert.deepEqual(
		opt.choices.map((c) => c.id),
		['', 0, 1],
	)
	const [[, params]] = run(inst, 'change_screen_content', { screenDestination: 1, pgmBackground: 0, pvwBackground: 1 })
	assert.deepEqual(
		params.BGLyr.map((b) => [b.id, b.LastBGSourceIndex]),
		[
			[0, 0],
			[1, 1],
		],
	)
})

test('Change Screen Content: a window change sends only the given values and leaves Source/Mask alone', () => {
	const inst = makeInstance()
	const [[, params]] = run(inst, 'change_screen_content', {
		screenDestination: 0,
		layerId: 0,
		winHSize: 960,
		winVPos: '',
	})
	assert.deepEqual(params.Layers, [{ id: 0, Window: { HSize: 960 } }])
})

test('Change Screen Content: blank layer fields send no layer', () => {
	const inst = makeInstance()
	const [[, params]] = run(inst, 'change_screen_content', { screenDestination: 0, testPattern: '5' })
	assert.equal(params.Layers, undefined)
	assert.equal(params.TestPattern, 5)
})

test('Activate MVR Preset sends the number (the library wraps it as {id})', () => {
	const [[method, id]] = run(makeInstance(), 'activate_mvr_preset', { mvrPresetId: 3 })
	assert.equal(method, 'activateMvrPreset')
	assert.equal(id, 3)
})

test('Recall User Key sends every selected screen, and blank layers as []', () => {
	const inst = makeInstance()
	let [[, params]] = run(inst, 'recall_userkey', { userKeyId: 2, screenDest: [0, 1], layerIds: '0, 2' })
	assert.deepEqual(
		[params.ScreenDestination, params.Layer],
		[
			[0, 1],
			[0, 2],
		],
	)
	;[[, params]] = run(inst, 'recall_userkey', { userKeyId: 2, screenDest: [], layerIds: '' })
	assert.deepEqual([params.ScreenDestination, params.Layer], [[], []])
})

test('Fit / Clear Layers: a blank layer list sends [] instead of [{id: null}]', () => {
	const inst = makeInstance()
	assert.deepEqual(run(inst, 'fill_hv', { screenDest: 0, layerIds: '' }), [['fillHV', 0, []]])
	assert.deepEqual(run(inst, 'clear_layers', { screenDest: 0, layerIds: '1,3' }), [
		['clearLayers', 0, [{ id: 1 }, { id: 3 }]],
	])
})

test('Recall Preset sends type as a number, and leaves it out when unset', () => {
	const inst = makeInstance()
	assert.equal(run(inst, 'recall_preset', { id: 4, mode: '1' })[0][1].type, 1)
	assert.equal('type' in run(inst, 'recall_preset', { id: 4 })[0][1], false)
})

test('Reset Frame Settings passes the callback where the library expects it', () => {
	const inst = makeInstance()
	let cbArgs
	inst.eventmaster = { resetFrameSettings: (...a) => (cbArgs = a) }
	inst.actions.reset_frame.callback({ options: { resetType: 0 } })
	assert.equal(cbArgs[0], 0)
	assert.equal(cbArgs[1], undefined)
	assert.equal(typeof cbArgs[2], 'function')
})

test('Save Preset no longer sends the plural destination keys', () => {
	const [[, params]] = run(makeInstance(), 'save_preset', { presetName: 'X' })
	assert.deepEqual(params, { presetName: 'X' })
})

test('frame refusals of commands become errors; reads pass through', async () => {
	const inst = Object.create(Barco.prototype)
	const replies = { cut: { success: -1, response: 'nope' }, listSources: { success: -1, response: 'r' } }
	const client = { postJsonRpc: (method, _p, cb) => cb(null, replies[method] ?? { success: 0, response: null }) }
	inst.reportRefusals(client)
	const call = (m) => new Promise((resolve) => client.postJsonRpc(m, {}, (err, res) => resolve({ err, res })))
	assert.match((await call('cut')).err.message, /refused cut: "nope"/)
	assert.equal((await call('allTrans')).err, null)
	assert.equal((await call('listSources')).err, null)
})

// Run the tally (autoPopulateSourceMonitoring) on given content, with Companion and frame calls stubbed
async function tallyFor(screens, auxes = {}) {
	const inst = makeInstance()
	inst.eventmasterData.ScreenDestinations = Object.fromEntries(
		Object.values(screens).map((s) => [s.id, { id: s.id, Name: s.Name }]),
	)
	inst.eventmasterData.AuxDestinations = Object.fromEntries(
		Object.values(auxes).map((a) => [a.id, { id: a.id, Name: a.Name }]),
	)
	inst.eventmaster = {
		listContent: (id, cb) => cb(null, { success: 0, response: screens[id] }),
		listAuxContent: (id, cb) => cb(null, { success: 0, response: auxes[id] }),
	}
	inst.backupStates = new Map()
	inst.refreshBackupStates = async () => {}
	inst.variables = {}
	inst.setVariableValues = (v) => Object.assign(inst.variables, v)
	inst.getVariableValue = (id) => inst.variables[id]
	inst.checkFeedbacks = () => {}
	inst.updateDestinationStateVariables = () => {}
	inst.updateFreezeVariablesAndFeedbacks = () => {}
	inst.layerStructure = () => inst._layerStructure
	await inst.autoPopulateSourceMonitoring()
	const fb = inst.getFeedbacks().source_active_on_destinations
	inst.lit = (sourceId, dest, tallyState = 'pgm') =>
		fb.callback({ options: { source: sourceId + 1, destinations: [dest], tallyState } })
	return inst
}
const layer = (id, src, pgm, pvw) => ({ id, LastSrcIdx: src, PgmMode: pgm, PvwMode: pvw, Freeze: 0 })
const noBg = [
	{ id: 0, LastBGSourceIndex: -1 },
	{ id: 1, LastBGSourceIndex: -1 },
]

test('tally: a background counts for its source (Center BG 0 = PB Center A, not MVROut1)', async () => {
	const inst = await tallyFor({
		1: {
			id: 1,
			Name: 'Center',
			BGLyr: [
				{ id: 0, LastBGSourceIndex: 0 },
				{ id: 1, LastBGSourceIndex: 0 },
			],
			Layers: [],
		},
	})
	assert.equal(inst.variables.source_13_pgm_destinations, 'Screen Center')
	assert.equal(inst.variables.source_1_pgm_destinations, 'Not active on PGM')
	assert.equal(inst.lit(12, 'screen_1_pgm'), true)
})

test('feedback: a screen named "Center" does not light for a source on "Center Left"', async () => {
	const inst = await tallyFor({
		1: { id: 1, Name: 'Center', BGLyr: noBg, Layers: [] },
		2: { id: 2, Name: 'Center Left', BGLyr: noBg, Layers: [layer(1, 6, 1, 0)] },
	})
	assert.equal(inst.variables.source_7_pgm_destinations, 'Screen Center Left L1')
	assert.equal(inst.lit(6, 'screen_2_pgm'), true)
	assert.equal(inst.lit(6, 'screen_1_pgm'), false)
	assert.equal(inst.lit(6, 'screen_1'), false)
	assert.equal(inst.lit(6, 'anywhere'), true)
	assert.equal(inst.lit(6, 'screen_2_pvw', 'pvw'), false)
})

test('feedback: aux names with a comma still match', async () => {
	const inst = await tallyFor({}, { 3: { id: 3, Name: 'DSM 3, rear', PgmLastSrcIndex: 7, PvwLastSrcIndex: 7 } })
	assert.equal(inst.lit(7, 'aux_3_pgm'), true)
	assert.equal(inst.lit(7, 'aux_3', 'pvw'), true)
})
