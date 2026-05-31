package main

import (
	"flag"
	"fmt"
	"os"

	tea "github.com/charmbracelet/bubbletea"

	"github.com/ammarove/opencode-sessions-manager/internal/ocsm"
	"github.com/ammarove/opencode-sessions-manager/internal/ui"
)

func main() {
	dbPath := flag.String("db", ocsm.DefaultDBPath, "path to OpenCode sqlite database")
	orderPath := flag.String("project-order", "project-order.json", "path to OCSM project order file")
	preview := flag.Bool("preview", false, "print a non-interactive preview and exit")
	audit := flag.Bool("audit", false, "print a non-interactive database audit and exit")
	flag.Parse()

	if *audit {
		result, err := ocsm.Audit(*dbPath)
		if err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		fmt.Printf("OCSM audit\n")
		fmt.Printf("Projects: %d\n", result.ProjectCount)
		fmt.Printf("Sessions: %d\n", result.SessionCount)
		fmt.Printf("Empty projects: %d\n", len(result.EmptyProjects))
		fmt.Printf("Global sessions: %d\n", len(result.GlobalSessions))
		fmt.Printf("Missing project worktrees: %d\n", len(result.MissingProjectWorktrees))
		fmt.Printf("Missing session paths: %d\n", len(result.MissingSessionPaths))
		fmt.Printf("Suggested moves: %d\n", len(result.Suggestions))
		if result.LatestBackup.Path != "" {
			fmt.Printf("Latest backup: %s\n", result.LatestBackup.Path)
		}
		return
	}

	model := ui.New(ui.Config{DBPath: *dbPath, ProjectOrderPath: *orderPath})
	if *preview {
		if loaded := model.Init()(); loaded != nil {
			m, _ := model.Update(loaded)
			model = m.(ui.Model)
		}
		updated, _ := model.Update(tea.WindowSizeMsg{Width: 120, Height: 36})
		model = updated.(ui.Model)
		fmt.Print(model.View())
		return
	}

	program := tea.NewProgram(model, tea.WithAltScreen())
	if _, err := program.Run(); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
