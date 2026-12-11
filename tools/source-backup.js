// Source main backup helpers for the JSON-RPC activateSourceMainBackup call.
// Verified on an E2 (firmware 9.2), Dec 11 2026:
// - An empty backup slot must be sent as SourceId -1. A null SourceId is refused
//   ("backup2 input source doesnt exist.") and nothing changes.
// - activateSourceMainBackup sets all three slots, so a switch must send the existing slots back.
// - resetSourceMainBackup takes { id: <InputCfg index> }.

const EMPTY_BACKUP = { SrcType: 0, SourceId: -1 }

/**
 * Turn one entry of listSourceMainBackup's Backup array into the activate format.
 * Returns null for a kind this module can't send back (a screen destination).
 */
function backupFromListEntry(entry) {
	if (entry.inputId !== null && entry.inputId !== undefined) return { SrcType: 0, SourceId: entry.inputId }
	if (entry.stillId !== null && entry.stillId !== undefined) return { SrcType: 1, SourceId: entry.stillId }
	return null
}

/**
 * Build activateSourceMainBackup params that switch an input to `state` (-1 primary, 0..2 backup slot)
 * while keeping the backups already set on the E2.
 * @param {number} inputCfgIndex
 * @param {object|undefined} listed - this input's entry from listSourceMainBackup (undefined if it has none)
 * @param {number} state
 * @returns {{ params?: object, error?: string }}
 */
function buildSwitchParams(inputCfgIndex, listed, state) {
	const slots = [EMPTY_BACKUP, EMPTY_BACKUP, EMPTY_BACKUP]
	for (const entry of listed?.Backup ?? []) {
		if (!(entry.id >= 0 && entry.id <= 2)) continue
		const backup = backupFromListEntry(entry)
		if (!backup) {
			return {
				error: `backup ${entry.id + 1} of input ${inputCfgIndex} is a screen destination, which this action can't keep; switch it on the E2 instead`,
			}
		}
		slots[entry.id] = backup
	}
	if (state >= 0 && slots[state].SourceId === -1) {
		return { error: `input ${inputCfgIndex} has no backup ${state + 1} set on the E2` }
	}
	return {
		params: {
			inputId: inputCfgIndex,
			Backup1: slots[0],
			Backup2: slots[1],
			Backup3: slots[2],
			BackUpState: state,
		},
	}
}

module.exports = { EMPTY_BACKUP, backupFromListEntry, buildSwitchParams }
