package collect

// RoutingSwitchEnvKey is the stage-2 gateway routing switch. Only the exact
// value "on" enables renaming; "off", empty and any unrecognized value leave it
// off (safe direction). An unrecognized non-empty value prints one warning so a
// typo is visible without echoing the raw value or any machine-specific detail.
const RoutingSwitchEnvKey = "TOKENBOARD_ROUTING"

// RoutingEnabled resolves TOKENBOARD_ROUTING through env. warn may be nil.
func RoutingEnabled(env func(string) string, warn func(string)) bool {
	if env == nil {
		return false
	}
	switch env(RoutingSwitchEnvKey) {
	case "on":
		return true
	case "", "off":
		return false
	default:
		if warn != nil {
			warn("TokenBoard routing: ignoring unrecognized TOKENBOARD_ROUTING value; expected on or off")
		}
		return false
	}
}
