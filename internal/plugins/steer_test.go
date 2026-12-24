package plugins

import "testing"

func TestPluginACPSteering(t *testing.T) {
	t.Parallel()
	for _, enabled := range []bool{false, true} {
		p := loadedPlugin{}
		p.Manifest.Runtime.SupportsSteer = enabled
		spec := p.toRuntimeSpec()
		if spec.SupportsSteer != enabled || spec.NewRunner().(*pluginACPRunner).steer != enabled {
			t.Fatalf("plugin steer=%t", enabled)
		}
	}
}
