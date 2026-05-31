package ui

import (
	"strings"
	"testing"

	tea "github.com/charmbracelet/bubbletea"

	"github.com/ammarove/opencode-sessions-manager/internal/ocsm"
)

func TestViewShowsReloadHint(t *testing.T) {
	m := New(Config{DBPath: "/tmp/opencode.db"})
	model, _ := m.Update(tea.WindowSizeMsg{Width: 120, Height: 36})
	m = model.(Model)
	model, _ = m.Update(loadedMsg{data: sampleData()})
	m = model.(Model)
	view := m.View()
	if !strings.Contains(view, "r/R: reload DB") {
		t.Fatalf("view missing reload hint:\n%s", view)
	}
	if !strings.Contains(view, "OpenCode Projects") || !strings.Contains(view, "Session Search") {
		t.Fatalf("view missing panels:\n%s", view)
	}
}

func TestReloadKeyReturnsLoadCommand(t *testing.T) {
	m := New(Config{DBPath: "/tmp/missing.db"})
	model, cmd := m.Update(tea.KeyMsg{Type: tea.KeyRunes, Runes: []rune{'R'}})
	m = model.(Model)
	if cmd == nil {
		t.Fatal("expected reload command")
	}
	if !strings.Contains(m.status, "Reloading") {
		t.Fatalf("unexpected status %q", m.status)
	}
}

func TestViewShowsSafetyAndAuditHints(t *testing.T) {
	m := New(Config{DBPath: "/tmp/opencode.db"})
	model, _ := m.Update(tea.WindowSizeMsg{Width: 140, Height: 40})
	m = model.(Model)
	model, _ = m.Update(loadedMsg{data: sampleData()})
	m = model.(Model)
	view := m.View()
	for _, hint := range []string{"u: undo", "b: backups", "v: preview", "g: audit", "m: merge"} {
		if !strings.Contains(view, hint) {
			t.Fatalf("view missing %s hint:\n%s", hint, view)
		}
	}
	if !strings.Contains(view, "OCSM") || !strings.Contains(view, "Health:") {
		t.Fatalf("view missing improved header/health summary:\n%s", view)
	}
}

func sampleData() ocsm.Data {
	return ocsm.Data{
		Projects: []ocsm.Project{
			{ID: "global", Name: "Global", Worktree: "/", SessionCount: 0},
			{ID: "p1", Name: "Project One", Worktree: "/tmp/project-one", SessionCount: 1},
		},
		Sessions: []ocsm.Session{
			{ID: "s1", Title: "Session One", ProjectID: "p1", Directory: "/tmp/project-one", TimeUpdated: 1},
		},
	}
}
