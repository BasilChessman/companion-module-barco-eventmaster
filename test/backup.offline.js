/* eslint-disable n/no-unsupported-features/node-builtins */
// Offline tests for the source main backup helpers (tools/source-backup.js).
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { buildSwitchParams, EMPTY_BACKUP } = require('../tools/source-backup')

// PB Center A on the E2 as listSourceMainBackup returned it (Dec 11 2026)
const PB_CENTER_A = {
	id: 6,
	Name: 'PB Center A',
	VideoStatus: 1,
	Backup: [{ id: 0, inputId: 7, stillId: null, destId: null, Name: 'PB Center B', VideoStatus: 1 }],
}

test('switch to backup 1 keeps the list and sends empty slots as -1', () => {
	const { params, error } = buildSwitchParams(6, PB_CENTER_A, 0)
	assert.equal(error, undefined)
	assert.deepEqual(params, {
		inputId: 6,
		Backup1: { SrcType: 0, SourceId: 7 },
		Backup2: EMPTY_BACKUP,
		Backup3: EMPTY_BACKUP,
		BackUpState: 0,
	})
	assert.ok(!JSON.stringify(params).includes('null'))
})

test('switch to primary', () => {
	assert.equal(buildSwitchParams(6, PB_CENTER_A, -1).params.BackUpState, -1)
})

test('an empty slot is refused before sending', () => {
	assert.match(buildSwitchParams(6, PB_CENTER_A, 1).error, /no backup 2/)
	assert.match(buildSwitchParams(3, undefined, 0).error, /no backup 1/)
})

test('still backups keep SrcType 1', () => {
	const listed = { id: 2, Backup: [{ id: 2, inputId: null, stillId: 4, destId: null }] }
	const { params } = buildSwitchParams(2, listed, 2)
	assert.deepEqual(params.Backup3, { SrcType: 1, SourceId: 4 })
	assert.deepEqual(params.Backup1, EMPTY_BACKUP)
})

test('a destination backup is not overwritten', () => {
	const listed = { id: 2, Backup: [{ id: 0, inputId: null, stillId: null, destId: 1 }] }
	assert.match(buildSwitchParams(2, listed, 0).error, /screen destination/)
})
