module.exports = [
	// The aux test pattern Off preset set screenDestination, but testpattern_on_AUX reads auxDestination,
	// so buttons made from it sent no aux id. Move the value across on existing buttons.
	function fixAuxTestPatternDestination(_context, props) {
		const updatedActions = []
		for (const action of props.actions) {
			if (action.actionId !== 'testpattern_on_AUX') continue
			if (action.options.auxDestination !== undefined || action.options.screenDestination === undefined) continue
			action.options.auxDestination = action.options.screenDestination
			delete action.options.screenDestination
			updatedActions.push(action)
		}
		return { updatedConfig: null, updatedActions, updatedFeedbacks: [] }
	},
	// Number settings added in later versions have no value on older connections (5.0.1 added the XML port).
	// An empty number field fails Companion's validation, which keeps the connection's Save button disabled.
	function fillMissingNumberSettings(_context, props) {
		const config = props.config
		const defaults = { xml_port: 9876, notification_port: 3000, pollingInterval: 15 }
		const missing = Object.keys(defaults).filter(
			(k) => config && (config[k] === undefined || config[k] === null || config[k] === ''),
		)
		if (!missing.length) return { updatedConfig: null, updatedActions: [], updatedFeedbacks: [] }
		const updatedConfig = { ...config }
		for (const k of missing) updatedConfig[k] = defaults[k]
		return { updatedConfig, updatedActions: [], updatedFeedbacks: [] }
	},
]
