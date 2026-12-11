// T-bar control for Event Master frames over the XML protocol (TCP 9876, the port Event Master
// Toolset and the EC controllers use). The JSON-RPC API has no T-bar, only Auto Trans and Cut.
//
// Verified on an E2 (firmware 9.2.5980), Dec 2026:
//  - Each screen and aux destination has <Transition id="0"> with <TransPos Min="0" Max="4096">.
//  - Writing TransPos 1..4095 holds the transition at that point; 0 returns it to the start (no take);
//    4096 completes the take and the frame resets TransPos to 0. The frame always counts up from 0,
//    whichever way the physical bar moves, so the driver flips direction after each completed take.
//  - One message can move several destinations together.
//  - Armed destinations (the ones Auto Trans acts on) have <IsActive>1</IsActive>. Only a query of the
//    whole system returns data (about 570 KB, about 0.12 s on the E2).

const net = require('net')

const TBAR_FULL = 4096
const DEFAULT_TBAR_INTERVAL_MS = 15
const DEFAULT_XML_PORT = 9876

/** A pause longer than this between bar positions counts as the start of a new movement */
const GLIDE_MAX_MS = 100
/** The full-system reply ends with this */
const FULL_QUERY_END = '<XMLType>4</XMLType><Resp>0</Resp></System>'
const FULL_QUERY = '<System id="0" GUID=""><XMLType>3</XMLType><Query>3</Query><Recursive>1</Recursive></System>'

const now = () => performance.now()

/**
 * Fills in between bar positions. A hardware bar reports far fewer positions than the frame takes
 * (256 against 4096), so jumping straight to each one shows as steps. Instead the output glides from
 * where it is to each new position, taking as long as the gap since the previous position.
 */
class TbarGlide {
	constructor() {
		this.from = 0
		this.to = 0
		this.startedAt = 0
		this.duration = 0
		this.lastTargetAt = -Infinity
	}

	setTarget(target, at, firstStepMs) {
		this.from = this.valueAt(at, false)
		this.to = target
		const sincePrevious = at - this.lastTargetAt
		this.duration = sincePrevious > GLIDE_MAX_MS ? firstStepMs : Math.max(1, sincePrevious)
		this.startedAt = at
		this.lastTargetAt = at
	}

	jump(value, at) {
		this.from = this.to = value
		this.duration = 0
		this.startedAt = at
		this.lastTargetAt = at
	}

	valueAt(at, round = true) {
		const t = this.duration <= 0 ? 1 : Math.min(1, Math.max(0, (at - this.startedAt) / this.duration))
		const v = this.from + (this.to - this.from) * t
		return round ? Math.min(TBAR_FULL - 1, Math.max(0, Math.round(v))) : v
	}

	done(at) {
		return this.duration <= 0 || at - this.startedAt >= this.duration
	}
}

/**
 * Turns an absolute bar position (0..1, either end can be the start) into transition progress for
 * the frame, flipping the start end after every completed take.
 */
class TbarTracker {
	/** @param endTolerance fraction of travel treated as "at the end" (absorbs jitter at both ends) */
	constructor(endTolerance = 0.01) {
		this.endTolerance = endTolerance
		this.startEnd = null // which end the current transition starts from (0 or 1); null = not known
		this.last = 0
	}

	reset() {
		this.startEnd = null
		this.last = 0
	}

	/** @returns position to send (0..4096), or null when nothing changed */
	update(position) {
		if (!Number.isFinite(position)) return null
		const pos = Math.min(1, Math.max(0, position))
		if (this.startEnd === null) {
			this.startEnd = pos < 0.5 ? 0 : 1
			this.last = 0
		}
		const progress = this.startEnd === 0 ? pos : 1 - pos
		if (progress >= 1 - this.endTolerance) {
			// Reached the far end: complete the take; that end is now the start of the next one
			this.startEnd = this.startEnd === 0 ? 1 : 0
			this.last = 0
			return TBAR_FULL
		}
		// The travel between the end zones is stretched over the whole range, so leaving the start end
		// moves the transition smoothly from 0 instead of jumping by the size of the end zone
		const tol = this.endTolerance
		const stretched = Math.max(0, (progress - tol) / (1 - 2 * tol))
		const value = Math.min(TBAR_FULL - 1, Math.round(stretched * TBAR_FULL))
		if (value === this.last) return null
		this.last = value
		return value
	}
}

/**
 * Sends positions one at a time, at most every `minGapMs`. Intermediate positions are coalesced
 * (only the newest is sent); a completion (4096) is never dropped or merged.
 */
class TbarSender {
	constructor(send, minGapMs = 40, onError = () => {}) {
		this.send = send
		this.minGapMs = minGapMs
		this.onError = onError
		this.queue = []
		this.busy = false
		this.lastSentAt = -Infinity
	}

	setMinGap(ms) {
		this.minGapMs = ms
	}

	push(value) {
		const tail = this.queue.length - 1
		if (tail >= 0 && this.queue[tail] !== TBAR_FULL) this.queue[tail] = value
		else this.queue.push(value)
		if (!this.busy) this.drain()
	}

	clear() {
		this.queue = []
	}

	async drain() {
		this.busy = true
		try {
			while (this.queue.length > 0) {
				// Timers can wake a little early, so check again until the gap really has passed
				let wait
				while ((wait = this.lastSentAt + this.minGapMs - now()) > 0) {
					await new Promise((r) => setTimeout(r, Math.ceil(wait)))
				}
				const value = this.queue.shift()
				this.lastSentAt = now()
				try {
					await this.send(value)
				} catch (err) {
					this.onError(err)
				}
			}
		} finally {
			this.busy = false
		}
	}
}

/** Pulls the armed screen and aux destination ids out of a full-system reply */
function parseArmed(xml) {
	const armed = { screens: [], auxes: [] }
	const re = /<(ScreenDest|AuxDest) id="(\d+)">/g
	let m
	while ((m = re.exec(xml))) {
		// IsActive is one of the first children of the destination
		const head = xml.slice(re.lastIndex, re.lastIndex + 400)
		const a = /<IsActive[^>]*>(\d+)<\/IsActive>/.exec(head)
		if (a && a[1] === '1') (m[1] === 'ScreenDest' ? armed.screens : armed.auxes).push(Number(m[2]))
	}
	return armed
}

/** The XML that moves every listed destination's transition to `value` in one message */
function transPosXml(targets, value) {
	const tr = `<Transition id="0"><TransPos>${value}</TransPos></Transition>`
	const screens = targets.screens.map((id) => `<ScreenDest id="${id}">${tr}</ScreenDest>`).join('')
	const auxes = targets.auxes.map((id) => `<AuxDest id="${id}">${tr}</AuxDest>`).join('')
	return (
		'<System id="0" GUID=""><DestMgr id="0">' +
		(screens ? `<ScreenDestCol id="0">${screens}</ScreenDestCol>` : '') +
		(auxes ? `<AuxDestCol id="0">${auxes}</AuxDestCol>` : '') +
		'</DestMgr></System>'
	)
}

/**
 * Cuts the full-system reply out of what the frame sent. While anything changes (a transition moving,
 * for example) the frame also sends change notices on the same connection, before or after the reply.
 * Notices start with <System id="0">; only the reply starts with <System id="0" GUID="">.
 * @returns the reply, or null while it is not complete
 */
function extractFullReply(text) {
	const end = text.indexOf(FULL_QUERY_END)
	if (end < 0) return null
	const start = text.lastIndexOf('<System id="0" GUID="">', end)
	return text.slice(start < 0 ? 0 : start, end + FULL_QUERY_END.length)
}

/** Reads the frame's armed destinations with a full-system query on a connection of its own */
/**
 * Read the whole system state (the full query, ~570 KB) on a short-lived connection; resolves with the reply text.
 * @param {string} what - names the read in error messages
 */
function readFullSystem(host, port, timeoutMs = 2000, what = 'full-system') {
	return new Promise((resolve, reject) => {
		const chunks = []
		let tail = ''
		let finished = false
		let reply = null
		const sock = net.createConnection({ host, port })
		const finish = (err) => {
			if (finished) return
			finished = true
			clearTimeout(timer)
			sock.destroy()
			if (err) reject(err)
			else resolve(reply)
		}
		const timer = setTimeout(() => finish(new Error(`no reply to the ${what} query`)), timeoutMs)
		sock.setEncoding('utf8')
		sock.on('connect', () => sock.write(FULL_QUERY))
		sock.on('data', (d) => {
			chunks.push(d)
			// The end marker can be split between two chunks, and change notices can follow it
			const recent = tail + d
			tail = recent.slice(-FULL_QUERY_END.length)
			if (!recent.includes(FULL_QUERY_END)) return
			reply = extractFullReply(chunks.join(''))
			if (reply) finish()
		})
		sock.on('error', (err) => finish(err))
		sock.on('close', () => finish(new Error(`connection closed during the ${what} query`)))
	})
}

function readArmed(host, port, timeoutMs = 2000) {
	return readFullSystem(host, port, timeoutMs, 'armed-destination').then(parseArmed)
}

/**
 * One lasting connection for T-bar writes. Replies and change notices from the frame are read and
 * thrown away. Reconnects on demand.
 */
class XmlConnection {
	constructor(host, port, log) {
		this.host = host
		this.port = port
		this.log = log
		this.sock = null
		this.ready = null
	}

	connect() {
		if (this.ready) return this.ready
		this.ready = new Promise((resolve, reject) => {
			const sock = net.createConnection({ host: this.host, port: this.port })
			sock.setNoDelay(true)
			sock.setKeepAlive(true, 5000)
			sock.on('connect', () => {
				this.sock = sock
				resolve(sock)
			})
			sock.on('data', () => {}) // replies and change notices are not needed
			sock.on('error', (err) => {
				if (this.sock !== sock) reject(err)
				this.log('debug', `T-bar XML connection error: ${err.message}`)
			})
			sock.on('close', () => {
				if (this.sock === sock) this.sock = null
				this.ready = null
			})
		})
		this.ready.catch(() => (this.ready = null))
		return this.ready
	}

	async write(xml) {
		const sock = await this.connect()
		await new Promise((resolve, reject) => sock.write(xml, (err) => (err ? reject(err) : resolve())))
	}

	close() {
		if (this.sock) this.sock.destroy()
		this.sock = null
		this.ready = null
	}
}

/**
 * Drives the frame's T-bar from an outside position (e.g. a hardware T-bar's variable). The armed
 * destinations are read from the frame at the start of each move, so the T-bar acts on the same
 * destinations Auto Trans would.
 */
class TbarDriver {
	constructor(log) {
		this.log = log
		this.host = null
		this.port = DEFAULT_XML_PORT
		this.conn = null
		this.tracker = new TbarTracker()
		this.glide = new TbarGlide()
		this.intervalMs = DEFAULT_TBAR_INTERVAL_MS
		this.smooth = true
		this.ticker = null
		this.lastPushed = undefined
		this.targets = null // armed destinations for the current move; null = read at the next move
		this.lastArmed = null // the last armed list read successfully, used if a read fails
		this.warnedNoTargets = false
		this.sender = new TbarSender(
			(value) => this.send(value),
			this.intervalMs,
			(err) => this.log('warn', `T-bar send failed: ${err?.message || err}`),
		)
	}

	/** Point the driver at a frame; call again when the config changes */
	configure(host, port = DEFAULT_XML_PORT) {
		port = Number(port) || DEFAULT_XML_PORT
		if (host === this.host && port === this.port) return
		this.close()
		this.host = host || null
		this.port = port
		this.conn = this.host ? new XmlConnection(this.host, this.port, this.log) : null
	}

	/**
	 * Feed a new bar position. `value` is mapped from [min, max] to 0..1 (either order works).
	 * @param intervalMs minimum gap between updates sent to the frame
	 * @param smooth glide between positions instead of jumping to each one
	 */
	position(value, min, max, intervalMs = DEFAULT_TBAR_INTERVAL_MS, smooth = true) {
		if (![value, min, max].every(Number.isFinite) || min === max) return
		this.setOptions(intervalMs, smooth)
		const target = this.tracker.update((value - min) / (max - min))
		if (target === null) return
		const at = now()
		if (target >= TBAR_FULL || !this.smooth) {
			// A completion goes straight out (and is never merged away); the next move starts from 0
			this.stopTicker()
			this.glide.jump(target >= TBAR_FULL ? 0 : target, at)
			this.push(target)
			return
		}
		this.glide.setTarget(target, at, this.intervalMs)
		this.tick()
		if (!this.ticker) this.ticker = setInterval(() => this.tick(), Math.max(5, this.intervalMs / 2))
	}

	/** Forget which end is the start; the next position picks the nearest end */
	reset() {
		this.stopTicker()
		this.sender.clear()
		this.tracker.reset()
		this.glide.jump(0, now())
		this.lastPushed = undefined
		this.targets = null
	}

	close() {
		this.reset()
		if (this.conn) this.conn.close()
		this.conn = null
	}

	setOptions(intervalMs, smooth) {
		const ms = Number.isFinite(intervalMs) ? Math.min(200, Math.max(5, intervalMs)) : DEFAULT_TBAR_INTERVAL_MS
		if (ms !== this.intervalMs) {
			this.intervalMs = ms
			this.sender.setMinGap(ms)
			this.stopTicker() // restarted at the new rate by the next position
		}
		this.smooth = smooth
	}

	tick() {
		const at = now()
		this.push(this.glide.valueAt(at))
		if (this.glide.done(at)) this.stopTicker()
	}

	push(value) {
		if (value === this.lastPushed) return
		this.lastPushed = value >= TBAR_FULL ? 0 : value
		this.sender.push(value)
	}

	stopTicker() {
		if (this.ticker) clearInterval(this.ticker)
		this.ticker = null
	}

	async send(value) {
		if (!this.conn) return
		if (this.targets === null) {
			// Nothing has moved yet: no need to touch the frame for a 0
			if (value === 0) return
			try {
				this.targets = await readArmed(this.host, this.port)
				this.lastArmed = this.targets
			} catch (err) {
				// Don't hold the move up: carry on with the destinations armed last time, if known
				if (!this.lastArmed) throw err
				this.log('warn', `T-bar: armed-destination read failed (${err?.message || err}); using the last known list`)
				this.targets = this.lastArmed
			}
		}
		if (this.targets.screens.length + this.targets.auxes.length === 0) {
			if (!this.warnedNoTargets) this.log('warn', 'T-bar: no destinations are armed on the frame')
			this.warnedNoTargets = true
			this.targets = null
			return
		}
		this.warnedNoTargets = false
		const targets = this.targets
		// Back at the start, or take completed: re-read the armed destinations before the next move
		if (value === 0 || value >= TBAR_FULL) this.targets = null
		await this.conn.write(transPosXml(targets, value))
	}
}

module.exports = {
	readFullSystem,
	TBAR_FULL,
	DEFAULT_TBAR_INTERVAL_MS,
	DEFAULT_XML_PORT,
	TbarGlide,
	TbarTracker,
	TbarSender,
	TbarDriver,
	parseArmed,
	transPosXml,
	readArmed,
	extractFullReply,
}
