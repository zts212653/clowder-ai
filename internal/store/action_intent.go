package store

// ActionDispatch captures per-target goal and reasoning-effort overrides when
// multiple distinct handoff calls are accumulated within a single turn.
type ActionDispatch struct {
	Target string `json:"target"`
	Goal   string `json:"goal,omitempty"`
	Effort string `json:"effort,omitempty"`
}

// ActionIntent captures Layer 1 structured control actions emitted by an agent via CLI.
type ActionIntent struct {
	Action     string           `json:"action"` // handoff | parallel | done
	Targets    []string         `json:"targets,omitempty"`
	Goal       string           `json:"goal,omitempty"`
	Effort     string           `json:"effort,omitempty"`     // optional single-turn reasoning effort override
	ThenNotify string           `json:"thenNotify,omitempty"` // agentId or "human"
	Title      string           `json:"title,omitempty"`
	Dispatches []ActionDispatch `json:"dispatches,omitempty"`
}

// DispatchFor returns the effective goal and reasoning effort for targetID,
// honoring per-target overrides when present and falling back to top-level defaults.
func (a ActionIntent) DispatchFor(targetID string) (goal, effort string) {
	for _, d := range a.Dispatches {
		if d.Target == targetID {
			return d.Goal, d.Effort
		}
	}
	return a.Goal, a.Effort
}
