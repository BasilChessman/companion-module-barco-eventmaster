// Which source is really on air when an input is switched to one of its backups.
//
// Verified on an E2 (firmware 9.2), Dec 11 2026:
// - Screens and auxes keep listing the primary source (LastSrcIdx / PgmLastSrcIndex) while the input is on a
//   backup, and no JSON-RPC call reports the on-air backup (listSourceMainBackup, listSources, listInputs unchanged).
// - The XML full query has it per input: InputCfg id=N / InBackUpCol / BackUpState (-1 primary, 0..2 backup slot),
//   with InBackUp id=0..2 holding InputCfgIndex / StillIndex / DestIndex (-1 = not that kind).
// - A backup switch is pushed at once to every XML connection as a change notice containing <InBackUpCol>.

const net = require('net')

const intIn = (text, tag) => {
	const m = new RegExp(`<${tag}\\b[^>]*>\\s*(-?\\d+)\\s*<`).exec(text)
	return m ? parseInt(m[1]) : undefined
}

/**
 * Parse the backup state of every input from the XML full-query reply.
 * @returns {Map<number, {state: number, backups: Array<{inputCfg: number, still: number, dest: number}>}>}
 *   Only inputs whose BackUpState is a backup slot (>= 0) are included.
 */
function parseBackupStates(xml) {
	const states = new Map()
	if (!xml) return states
	const re = /<InputCfg id="(\d+)">/g
	const starts = []
	let m
	while ((m = re.exec(xml))) starts.push({ id: parseInt(m[1]), at: m.index })
	for (let i = 0; i < starts.length; i++) {
		const seg = xml.slice(starts[i].at, i + 1 < starts.length ? starts[i + 1].at : undefined)
		const colAt = seg.indexOf('<InBackUpCol')
		if (colAt < 0) continue
		const colEnd = seg.indexOf('</InBackUpCol>', colAt)
		const col = seg.slice(colAt, colEnd < 0 ? undefined : colEnd)
		const state = intIn(col, 'BackUpState')
		if (state === undefined || state < 0) continue
		const backups = []
		for (const b of col.matchAll(/<InBackUp id="(\d+)">([\s\S]*?)<\/InBackUp>/g)) {
			backups[parseInt(b[1])] = {
				inputCfg: intIn(b[2], 'InputCfgIndex') ?? -1,
				still: intIn(b[2], 'StillIndex') ?? -1,
				dest: intIn(b[2], 'DestIndex') ?? -1,
			}
		}
		states.set(starts[i].id, { state, backups })
	}
	return states
}

/**
 * The source ID actually on air for a source ID a destination lists.
 * @param {number} sourceId - listSources id from LastSrcIdx / PgmLastSrcIndex / PvwLastSrcIndex
 * @param {object[]} sources - listSources entries
 * @param {Map} states - from parseBackupStates
 * @returns {number|null} the same id when not on a backup; the backup's source id; null if the backup
 *   can't be matched to a source (then nothing should light).
 */
function onAirSourceId(sourceId, sources, states) {
	if (!states || states.size === 0) return sourceId
	const source = sources.find((s) => s.id === sourceId)
	if (!source || !(source.InputCfgIndex >= 0)) return sourceId
	const entry = states.get(source.InputCfgIndex)
	if (!entry) return sourceId
	const backup = entry.backups[entry.state]
	if (!backup) return null
	let match
	if (backup.inputCfg >= 0) match = sources.find((s) => s.InputCfgIndex === backup.inputCfg)
	else if (backup.still >= 0) match = sources.find((s) => s.StillIndex === backup.still && !(s.InputCfgIndex >= 0))
	else if (backup.dest >= 0) match = sources.find((s) => s.DestIndex === backup.dest)
	return match ? match.id : null
}

/**
 * Main-list source ID for a background index. Screens report backgrounds (BGLyr LastBGSourceIndex) by their index in
 * the background list (listSources {"type": 1}), not the main list. On the E2 (Dec 11 2026) background 0 was
 * "PB Center A" (InputCfg 6), which is source 12 in the main list, while main-list source 0 is "MVROut1".
 * @returns {number|null} null if the background can't be matched to a main-list source
 */
function backgroundSourceId(bgIndex, backgrounds, sources) {
	const bg = backgrounds.find((b) => b.id === bgIndex)
	if (!bg) return null
	let match
	if (bg.InputCfgIndex >= 0) match = sources.find((s) => s.InputCfgIndex === bg.InputCfgIndex)
	else if (bg.StillIndex >= 0) match = sources.find((s) => s.StillIndex === bg.StillIndex && !(s.InputCfgIndex >= 0))
	return match ? match.id : null
}

/**
 * Keeps an XML connection open and calls onChange (debounced) whenever the frame pushes a backup change.
 * Reconnects after a drop.
 */
class BackupWatcher {
	constructor(log, onChange, { reconnectMs = 5000, debounceMs = 150 } = {}) {
		this.log = log
		this.onChange = onChange
		this.reconnectMs = reconnectMs
		this.debounceMs = debounceMs
		this.sock = null
		this.host = null
		this.port = null
		this.closed = true
	}

	configure(host, port) {
		this.close()
		this.host = host
		this.port = port
		if (!host || !port) return
		this.closed = false
		this.warned = false
		this.connect()
	}

	connect() {
		if (this.closed) return
		let tail = ''
		const sock = net.createConnection({ host: this.host, port: this.port })
		this.sock = sock
		sock.setEncoding('utf8')
		sock.on('connect', () => {
			if (this.warned) this.log('info', 'Backup watch: connected again')
			this.warned = false
		})
		sock.on('data', (d) => {
			// The marker can be split between two chunks
			const recent = tail + d
			tail = recent.slice(-16)
			if (recent.includes('<InBackUpCol')) this.trigger()
		})
		sock.on('error', (err) => {
			if (!this.warned) this.log('warn', `Backup watch: XML connection failed (${err.message}); retrying`)
			this.warned = true
		})
		sock.on('close', () => {
			if (this.sock !== sock) return
			this.sock = null
			if (!this.closed) this.retryTimer = setTimeout(() => this.connect(), this.reconnectMs)
		})
	}

	trigger() {
		clearTimeout(this.debounceTimer)
		this.debounceTimer = setTimeout(() => this.onChange(), this.debounceMs)
	}

	close() {
		this.closed = true
		clearTimeout(this.retryTimer)
		clearTimeout(this.debounceTimer)
		const sock = this.sock
		this.sock = null
		sock?.destroy()
	}
}

module.exports = { parseBackupStates, onAirSourceId, backgroundSourceId, BackupWatcher }
