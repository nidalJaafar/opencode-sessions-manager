package ui

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	"github.com/charmbracelet/bubbles/textinput"
	tea "github.com/charmbracelet/bubbletea"
	"github.com/charmbracelet/lipgloss"

	"github.com/ammarove/opencode-sessions-manager/internal/ocsm"
)

const (
	modeAll            = "all"
	modeCurrentProject = "current-project"
)

type Config struct {
	DBPath           string
	ProjectOrderPath string
}

type projectRow struct {
	Type    string
	Project ocsm.Project
	Session ocsm.Session
	Count   int
}

type promptMode int

const (
	promptNone promptMode = iota
	promptSearch
	promptCreateProject
	promptRenameProject
	promptMergeProject
)

type Model struct {
	dbPath string
	order  ocsm.ProjectOrderStore

	width  int
	height int

	focus       string
	sessionMode string
	search      string
	status      string

	projects          []ocsm.Project
	sessions          []ocsm.Session
	projectByID       map[string]ocsm.Project
	filteredSessions  []ocsm.Session
	projectRows       []projectRow
	collapsedProjects map[string]bool
	checkedSessions   map[string]bool
	projectOrder      []string

	selectedProjectRow int
	selectedSession    int
	projectScroll      int
	sessionScroll      int

	initializedCollapse bool

	promptMode  promptMode
	textInput   textinput.Model
	promptLabel string
	promptRef   string
}

type loadedMsg struct {
	data ocsm.Data
	err  error
}

type actionMsg struct {
	status string
	err    error
}

var (
	green  = lipgloss.Color("42")
	gray   = lipgloss.Color("240")
	red    = lipgloss.Color("196")
	yellow = lipgloss.Color("220")

	focusedBorder = lipgloss.NewStyle().Border(lipgloss.RoundedBorder()).BorderForeground(green).Padding(0, 1)
	plainBorder   = lipgloss.NewStyle().Border(lipgloss.RoundedBorder()).BorderForeground(gray).Padding(0, 1)
	selectedStyle = lipgloss.NewStyle().Bold(true).Foreground(green)
	mutedStyle    = lipgloss.NewStyle().Foreground(gray)
	statusStyle   = lipgloss.NewStyle().Foreground(gray)
	errorStyle    = lipgloss.NewStyle().Foreground(red)
	helpStyle     = lipgloss.NewStyle().Foreground(green)
)

func New(config Config) Model {
	if config.DBPath == "" {
		config.DBPath = ocsm.DefaultDBPath
	}
	if config.ProjectOrderPath == "" {
		config.ProjectOrderPath = "project-order.json"
	}
	input := textinput.New()
	input.CharLimit = 2048
	input.Prompt = "> "
	return Model{
		dbPath:            config.DBPath,
		order:             ocsm.ProjectOrderStore{Path: config.ProjectOrderPath},
		focus:             "projects",
		sessionMode:       modeAll,
		status:            "Loading…",
		collapsedProjects: map[string]bool{},
		checkedSessions:   map[string]bool{},
		projectByID:       map[string]ocsm.Project{},
		textInput:         input,
	}
}

func (m Model) Init() tea.Cmd {
	return loadCmd(m.dbPath)
}

func loadCmd(dbPath string) tea.Cmd {
	return func() tea.Msg {
		data, err := ocsm.LoadOpenCodeData(dbPath)
		return loadedMsg{data: data, err: err}
	}
}

func (m Model) Update(msg tea.Msg) (tea.Model, tea.Cmd) {
	switch msg := msg.(type) {
	case tea.WindowSizeMsg:
		m.width = msg.Width
		m.height = msg.Height
		return m, nil
	case loadedMsg:
		if msg.err != nil {
			m.status = "Load failed: " + msg.err.Error()
			m.sessions = nil
			m.projects = nil
			m.filteredSessions = nil
			m.projectRows = nil
			return m, nil
		}
		m.sessions = msg.data.Sessions
		m.projectOrder = m.order.Load()
		m.projects = ocsm.ApplyProjectOrder(msg.data.Projects, m.projectOrder)
		m.projectByID = map[string]ocsm.Project{}
		for _, project := range m.projects {
			m.projectByID[project.ID] = project
			if !m.initializedCollapse {
				m.collapsedProjects[project.ID] = true
			}
		}
		m.initializedCollapse = true
		m.recompute()
		m.pruneChecked()
		m.status = fmt.Sprintf("Loaded %d sessions and %d projects from OpenCode DB", len(m.sessions), len(m.projects))
		return m, nil
	case actionMsg:
		if msg.err != nil {
			m.status = msg.err.Error()
			return m, nil
		}
		m.status = msg.status
		return m, loadCmd(m.dbPath)
	case tea.KeyMsg:
		if m.promptMode != promptNone {
			return m.updatePrompt(msg)
		}
		return m.updateMain(msg)
	}
	return m, nil
}

func (m Model) updateMain(msg tea.KeyMsg) (tea.Model, tea.Cmd) {
	switch msg.String() {
	case "q", "ctrl+c":
		return m, tea.Quit
	case "tab":
		if m.focus == "projects" {
			m.focus = "sessions"
		} else {
			m.focus = "projects"
		}
	case "up", "k":
		m.move(-1)
	case "down", "j":
		m.move(1)
	case "pgup":
		m.move(-10)
	case "pgdown":
		m.move(10)
	case "r", "R":
		m.status = "Reloading OpenCode DB…"
		return m, loadCmd(m.dbPath)
	case "u":
		m.status = "Restoring latest backup…"
		return m, restoreLatestCmd(m.dbPath)
	case "b":
		return m, listBackupsCmd()
	case "g":
		return m, auditCmd(m.dbPath)
	case "v":
		m.previewMove()
	case "m":
		row := m.selectedRow()
		if m.focus != "projects" || row == nil || row.Type != "project" || row.Project.ID == "global" {
			m.status = "Select a non-Global source project to merge."
			break
		}
		m.startPrompt(promptMergeProject, "Merge project into target project ID", "", row.Project.ID)
	case "/":
		m.startPrompt(promptSearch, "Search sessions", m.search, "")
	case "n":
		wd, _ := os.Getwd()
		m.startPrompt(promptCreateProject, "New OpenCode project path", wd, "")
	case "e":
		row := m.selectedRow()
		if m.focus != "projects" || row == nil || row.Type != "project" {
			m.status = "Select a project row to rename."
			break
		}
		if row.Project.ID == "global" {
			m.status = "Global project cannot be renamed."
			break
		}
		m.startPrompt(promptRenameProject, "Edit project display name", ocsm.ShortProjectName(row.Project), row.Project.ID)
	case "enter", "c":
		m.toggleProjectCollapse()
	case " ":
		m.toggleCheckedSelection()
	case "x", "X":
		count := len(m.checkedSessions)
		m.checkedSessions = map[string]bool{}
		if count == 0 {
			m.status = "No checked sessions to clear."
		} else {
			m.status = fmt.Sprintf("Cleared %d checked session(s).", count)
		}
	case "a", "A":
		return m, m.moveSelectionCmd(m.selectedTargetProject(), "")
	case "d", "D":
		global := m.projectByID["global"]
		return m, m.moveSelectionCmd(global, "")
	case "[":
		m.moveProjectOrder(-1)
	case "]":
		m.moveProjectOrder(1)
	case "backspace", "delete":
		return m, m.deleteSelectionCmd()
	case "f", "F":
		if m.sessionMode == modeAll {
			m.sessionMode = modeCurrentProject
			m.status = "Showing sessions for selected project."
		} else {
			m.sessionMode = modeAll
			m.status = "Showing all sessions."
		}
		m.recompute()
	case "o":
		m.openSelectedSession()
	case "h":
		s := m.selectedSessionAnyPane()
		if s.ID == "" {
			m.status = "No session selected."
		} else {
			m.status = "Run: opencode -s " + s.ID
		}
	default:
		if len(msg.String()) == 1 && msg.String()[0] >= '1' && msg.String()[0] <= '9' {
			idx := int(msg.String()[0] - '1')
			shortcuts := m.shortcutProjects()
			if idx < len(shortcuts) {
				return m, m.moveSelectionCmd(shortcuts[idx], fmt.Sprintf("[%d] ", idx+1))
			}
		}
	}
	return m, nil
}

func (m Model) updatePrompt(msg tea.KeyMsg) (tea.Model, tea.Cmd) {
	switch msg.String() {
	case "esc", "ctrl+c":
		m.promptMode = promptNone
		m.status = "Input cancelled."
		return m, nil
	case "enter":
		value := strings.TrimSpace(m.textInput.Value())
		mode := m.promptMode
		ref := m.promptRef
		m.promptMode = promptNone
		switch mode {
		case promptSearch:
			m.search = value
			m.selectedSession = 0
			m.recompute()
			if value == "" {
				m.status = "Search cleared."
			} else {
				m.status = "Filtering sessions by: " + value
			}
		case promptCreateProject:
			if value == "" {
				m.status = "Create project cancelled."
				return m, nil
			}
			return m, func() tea.Msg {
				result, err := ocsm.CreateProject(m.dbPath, value, "", "")
				if err != nil {
					return actionMsg{err: fmt.Errorf("Create project failed: %w", err)}
				}
				if result.Created {
					return actionMsg{status: fmt.Sprintf("Created project at %s. Backup: %s. Integrity: %s", result.Project.Worktree, result.BackupPath, result.Integrity)}
				}
				return actionMsg{status: "Project already exists: " + result.Project.Worktree}
			}
		case promptRenameProject:
			if value == "" {
				m.status = "Rename project cancelled."
				return m, nil
			}
			return m, func() tea.Msg {
				result, err := ocsm.RenameProject(m.dbPath, ref, value, "")
				if err != nil {
					return actionMsg{err: fmt.Errorf("Rename project failed: %w", err)}
				}
				return actionMsg{status: fmt.Sprintf("Renamed project to %s. Backup: %s. Integrity: %s", result.Project.Name, result.BackupPath, result.Integrity)}
			}
		case promptMergeProject:
			if value == "" {
				m.status = "Merge cancelled."
				return m, nil
			}
			targetID := m.resolveProjectID(value)
			return m, func() tea.Msg {
				result, err := ocsm.MergeProjects(m.dbPath, ref, targetID, "")
				if err != nil {
					return actionMsg{err: fmt.Errorf("Merge failed: %w", err)}
				}
				return actionMsg{status: fmt.Sprintf("Merged %s into %s (%d session(s)). Backup: %s. Integrity: %s", ocsm.ShortProjectName(result.Source), ocsm.ShortProjectName(result.Target), result.Moved, result.BackupPath, result.Integrity)}
			}
		}
		return m, nil
	}
	var cmd tea.Cmd
	m.textInput, cmd = m.textInput.Update(msg)
	return m, cmd
}

func (m *Model) startPrompt(mode promptMode, label, value, ref string) {
	m.promptMode = mode
	m.promptLabel = label
	m.promptRef = ref
	m.textInput.SetValue(value)
	m.textInput.CursorEnd()
	m.textInput.Focus()
}

func (m *Model) recompute() {
	m.filteredSessions = m.computeFilteredSessions()
	m.projectRows = m.computeProjectRows()
	m.selectedSession = clamp(m.selectedSession, 0, max(0, len(m.filteredSessions)-1))
	m.selectedProjectRow = clamp(m.selectedProjectRow, 0, max(0, len(m.projectRows)-1))
	m.ensureVisible()
}

func (m Model) computeFilteredSessions() []ocsm.Session {
	query := strings.ToLower(strings.TrimSpace(m.search))
	base := m.sessions
	if m.sessionMode == modeCurrentProject {
		target := m.selectedTargetProject()
		filtered := []ocsm.Session{}
		for _, session := range base {
			if session.ProjectID == target.ID {
				filtered = append(filtered, session)
			}
		}
		base = filtered
	}
	if query == "" {
		return append([]ocsm.Session{}, base...)
	}
	filtered := []ocsm.Session{}
	for _, session := range base {
		project := m.projectByID[session.ProjectID]
		haystack := strings.ToLower(session.Title + " " + session.Directory + " " + session.Path + " " + ocsm.ShortProjectName(project))
		if strings.Contains(haystack, query) {
			filtered = append(filtered, session)
		}
	}
	return filtered
}

func (m Model) computeProjectRows() []projectRow {
	rows := []projectRow{}
	for _, project := range m.projects {
		rows = append(rows, projectRow{Type: "project", Project: project})
		if m.collapsedProjects[project.ID] {
			continue
		}
		count := 0
		for _, session := range m.sessions {
			if session.ProjectID == project.ID {
				if count < 30 {
					rows = append(rows, projectRow{Type: "session", Project: project, Session: session})
				}
				count++
			}
		}
		if count > 30 {
			rows = append(rows, projectRow{Type: "more", Project: project, Count: count - 30})
		}
	}
	return rows
}

func (m *Model) move(delta int) {
	if m.focus == "sessions" {
		m.selectedSession = clamp(m.selectedSession+delta, 0, max(0, len(m.filteredSessions)-1))
	} else {
		m.selectedProjectRow = clamp(m.selectedProjectRow+delta, 0, max(0, len(m.projectRows)-1))
		if m.sessionMode == modeCurrentProject {
			m.filteredSessions = m.computeFilteredSessions()
			m.selectedSession = clamp(m.selectedSession, 0, max(0, len(m.filteredSessions)-1))
		}
	}
	m.ensureVisible()
}

func (m *Model) ensureVisible() {
	bodyHeight := max(3, m.height-11)
	if m.selectedProjectRow < m.projectScroll {
		m.projectScroll = m.selectedProjectRow
	}
	if m.selectedProjectRow >= m.projectScroll+bodyHeight {
		m.projectScroll = m.selectedProjectRow - bodyHeight + 1
	}
	if m.selectedSession < m.sessionScroll {
		m.sessionScroll = m.selectedSession
	}
	if m.selectedSession >= m.sessionScroll+bodyHeight/2 {
		m.sessionScroll = m.selectedSession - bodyHeight/2 + 1
	}
}

func (m Model) View() string {
	if m.width == 0 {
		m.width = 120
	}
	if m.height == 0 {
		m.height = 36
	}
	if m.promptMode != promptNone {
		return m.renderPrompt()
	}
	footerHeight := 9
	bodyHeight := max(5, m.height-footerHeight-2)
	leftWidth := int(float64(m.width) * 0.68)
	rightWidth := max(20, m.width-leftWidth)
	left := m.renderProjects(leftWidth-4, bodyHeight-2)
	right := m.renderSessions(rightWidth-4, bodyHeight-2)
	leftStyle := plainBorder
	rightStyle := plainBorder
	if m.focus == "projects" {
		leftStyle = focusedBorder
	} else {
		rightStyle = focusedBorder
	}
	body := lipgloss.JoinHorizontal(lipgloss.Top,
		leftStyle.Width(leftWidth-2).Height(bodyHeight-2).Render(left),
		rightStyle.Width(rightWidth-2).Height(bodyHeight-2).Render(right),
	)
	header := m.renderHeader(m.width)
	footer := m.renderFooter(m.width)
	return header + "\n" + body + "\n" + footer
}

func (m Model) renderPrompt() string {
	box := lipgloss.NewStyle().Border(lipgloss.RoundedBorder()).BorderForeground(green).Padding(1, 2).Width(min(80, max(30, m.width-8)))
	return box.Render(m.promptLabel + "\n" + m.textInput.View() + "\n\nenter: accept   esc: cancel")
}

func (m Model) renderProjects(width, height int) string {
	lines := []string{"OpenCode Projects  " + m.scrollInfo(m.projectScroll, len(m.projectRows), height-2), ""}
	if len(m.projectRows) == 0 {
		lines = append(lines, errorStyle.Render("No OpenCode projects found."))
	} else {
		visible := m.projectRows
		start := clamp(m.projectScroll, 0, max(0, len(visible)-1))
		end := min(len(visible), start+max(1, height-2))
		for i := start; i < end; i++ {
			row := visible[i]
			selected := m.focus == "projects" && i == m.selectedProjectRow
			line := m.projectRowLine(row)
			if selected {
				line = selectedStyle.Render("> " + line)
			} else {
				line = "  " + line
			}
			lines = append(lines, truncate(line, width))
		}
	}
	return strings.Join(lines, "\n")
}

func (m Model) projectRowLine(row projectRow) string {
	switch row.Type {
	case "project":
		shortcut := ""
		for i, project := range m.shortcutProjects() {
			if project.ID == row.Project.ID {
				shortcut = fmt.Sprintf("[%d] ", i+1)
			}
		}
		marker := "▾"
		if m.collapsedProjects[row.Project.ID] {
			marker = "▸"
		}
		return fmt.Sprintf("%s %s%s %s (%d)", marker, shortcut, m.checkboxProject(row.Project), ocsm.ShortProjectName(row.Project), row.Project.SessionCount)
	case "session":
		return "  ├─ " + m.checkboxSession(row.Session) + " " + row.Session.Title
	case "more":
		return mutedStyle.Render(fmt.Sprintf("  └─ … %d more", row.Count))
	}
	return ""
}

func (m Model) renderSessions(width, height int) string {
	mode := "All sessions"
	if m.sessionMode == modeCurrentProject {
		mode = "Project: " + ocsm.ShortProjectName(m.selectedTargetProject())
	}
	lines := []string{"Session Search  " + m.scrollInfo(m.sessionScroll, len(m.filteredSessions), (height-3)/2), mutedStyle.Render(truncate(mode+" | DB: "+m.dbPath, width)), ""}
	if len(m.filteredSessions) == 0 {
		lines = append(lines, errorStyle.Render("No sessions match current filter."))
	} else {
		start := clamp(m.sessionScroll, 0, max(0, len(m.filteredSessions)-1))
		end := min(len(m.filteredSessions), start+max(1, (height-3)/2))
		for i := start; i < end; i++ {
			session := m.filteredSessions[i]
			project := m.projectByID[session.ProjectID]
			title := m.checkboxSession(session) + " " + session.Title
			if m.focus == "sessions" && i == m.selectedSession {
				title = selectedStyle.Render("> " + title)
			} else {
				title = "  " + title
			}
			lines = append(lines, truncate(title, width))
			meta := fmt.Sprintf("    %s · %s · %s", ocsm.ShortProjectName(project), shorten(pathOrDir(session), 42), formatAge(session.TimeUpdated))
			lines = append(lines, mutedStyle.Render(truncate(meta, width)))
		}
	}
	return strings.Join(lines, "\n")
}

func (m Model) renderFooter(width int) string {
	target := m.selectedTargetProject()
	status := statusStyle.Render(truncate(m.status, width-2))
	if strings.Contains(strings.ToLower(m.status), "failed") || strings.Contains(strings.ToLower(m.status), "error") {
		status = errorStyle.Render(truncate(m.status, width-2))
	}
	lines := []string{
		fmt.Sprintf("Focus: %s   Target: %s   Checked: %d   Search: %s", m.focus, ocsm.ShortProjectName(target), len(m.checkedSessions), empty(m.search, "none")),
		"Path: " + shorten(target.Worktree, width-8),
		status,
		helpStyle.Render("Tab: switch pane   /: search   r/R: reload DB   g: audit   b: backups   u: undo latest backup"),
		helpStyle.Render("1-9: quick move   v: preview move   a: move to target   d: move to Global   m: merge selected project"),
		helpStyle.Render("j/k/arrows: move   PgUp/PgDn: jump   Space: check/uncheck   x: clear checked   [ / ]: reorder"),
		helpStyle.Render("Del/Backspace: delete session/empty project   c/Enter: toggle   n: new project   e: edit project   f: filter"),
		helpStyle.Render("o: open session   h: show command   q/Ctrl+C: quit"),
	}
	return strings.Join(lines, "\n")
}

func (m Model) renderHeader(width int) string {
	health := m.healthSummary()
	left := fmt.Sprintf("OCSM  Projects:%d  Sessions:%d  Checked:%d", len(m.projects), len(m.sessions), len(m.checkedSessions))
	right := "Health: " + health
	space := max(1, width-lipgloss.Width(left)-lipgloss.Width(right)-2)
	return selectedStyle.Render(left) + strings.Repeat(" ", space) + mutedStyle.Render(right)
}

func (m Model) healthSummary() string {
	global := 0
	emptyProjects := 0
	missing := 0
	for _, project := range m.projects {
		if project.ID != "global" && project.SessionCount == 0 {
			emptyProjects++
		}
	}
	for _, session := range m.sessions {
		if session.ProjectID == "global" {
			global++
		}
		path := pathOrDir(session)
		if path != "" {
			if st, err := os.Stat(path); err != nil || !st.IsDir() {
				missing++
			}
		}
	}
	if global == 0 && emptyProjects == 0 && missing == 0 {
		return "ok"
	}
	parts := []string{}
	if global > 0 {
		parts = append(parts, fmt.Sprintf("%d global", global))
	}
	if emptyProjects > 0 {
		parts = append(parts, fmt.Sprintf("%d empty", emptyProjects))
	}
	if missing > 0 {
		parts = append(parts, fmt.Sprintf("%d missing paths", missing))
	}
	return strings.Join(parts, ", ")
}

func (m Model) scrollInfo(start, total, visible int) string {
	if total <= max(1, visible) {
		return ""
	}
	end := min(total, start+max(1, visible))
	return mutedStyle.Render(fmt.Sprintf("[%d-%d/%d]", start+1, end, total))
}

func (m Model) resolveProjectID(value string) string {
	trimmed := strings.TrimSpace(value)
	for _, project := range m.projects {
		if project.ID == trimmed || strings.EqualFold(ocsm.ShortProjectName(project), trimmed) || strings.EqualFold(project.Name, trimmed) {
			return project.ID
		}
	}
	return trimmed
}

func (m *Model) previewMove() {
	name, ids, kind := m.getMoveSource()
	target := m.selectedTargetProject()
	if target.ID == "" || len(ids) == 0 {
		m.status = "Select a session/project and target project first."
		return
	}
	changed := 0
	sources := map[string]bool{}
	for _, id := range ids {
		for _, session := range m.sessions {
			if session.ID == id {
				if session.ProjectID != target.ID {
					changed++
					sources[ocsm.ShortProjectName(m.projectByID[session.ProjectID])] = true
				}
				break
			}
		}
	}
	m.status = fmt.Sprintf("Preview: moving %s %q to %s would change %d/%d session(s) from %d source project(s).", kind, name, ocsm.ShortProjectName(target), changed, len(ids), len(sources))
}

func restoreLatestCmd(dbPath string) tea.Cmd {
	return func() tea.Msg {
		result, err := ocsm.RestoreLatestBackup(dbPath, "")
		if err != nil {
			return actionMsg{err: fmt.Errorf("Undo failed: %w", err)}
		}
		return actionMsg{status: fmt.Sprintf("Restored latest backup: %s. Safety copy: %s. Integrity: %s", result.BackupPath, result.SafetyCopy, result.Integrity)}
	}
}

func listBackupsCmd() tea.Cmd {
	return func() tea.Msg {
		backups, err := ocsm.ListBackups("")
		if err != nil {
			return actionMsg{err: fmt.Errorf("List backups failed: %w", err)}
		}
		if len(backups) == 0 {
			return actionMsg{status: "No OCSM/OpenCode backups found."}
		}
		return actionMsg{status: fmt.Sprintf("Latest backup: %s (%d bytes). Total backups: %d", backups[0].Path, backups[0].Size, len(backups))}
	}
}

func auditCmd(dbPath string) tea.Cmd {
	return func() tea.Msg {
		audit, err := ocsm.Audit(dbPath)
		if err != nil {
			return actionMsg{err: fmt.Errorf("Audit failed: %w", err)}
		}
		return actionMsg{status: fmt.Sprintf("Audit: %d projects, %d sessions, %d empty projects, %d Global sessions, %d missing session paths, %d suggestions.", audit.ProjectCount, audit.SessionCount, len(audit.EmptyProjects), len(audit.GlobalSessions), len(audit.MissingSessionPaths), len(audit.Suggestions))}
	}
}

func (m Model) selectedRow() *projectRow {
	if m.selectedProjectRow < 0 || m.selectedProjectRow >= len(m.projectRows) {
		return nil
	}
	return &m.projectRows[m.selectedProjectRow]
}

func (m Model) selectedTargetProject() ocsm.Project {
	row := m.selectedRow()
	if row != nil && row.Project.ID != "" {
		return row.Project
	}
	if len(m.projects) > 0 {
		return m.projects[0]
	}
	return ocsm.Project{}
}

func (m Model) selectedLeftSession() ocsm.Session {
	if m.selectedSession < 0 || m.selectedSession >= len(m.filteredSessions) {
		return ocsm.Session{}
	}
	return m.filteredSessions[m.selectedSession]
}

func (m Model) selectedSessionAnyPane() ocsm.Session {
	if m.focus == "sessions" {
		return m.selectedLeftSession()
	}
	row := m.selectedRow()
	if row != nil && row.Type == "session" {
		return row.Session
	}
	return m.selectedLeftSession()
}

func (m Model) shortcutProjects() []ocsm.Project {
	if len(m.projects) > 9 {
		return m.projects[:9]
	}
	return m.projects
}

func (m *Model) toggleProjectCollapse() {
	project := m.selectedTargetProject()
	if project.ID == "" {
		m.status = "No project selected."
		return
	}
	if m.collapsedProjects[project.ID] {
		delete(m.collapsedProjects, project.ID)
		m.status = "Expanded " + ocsm.ShortProjectName(project) + "."
	} else {
		m.collapsedProjects[project.ID] = true
		m.status = "Collapsed " + ocsm.ShortProjectName(project) + "."
	}
	m.recompute()
}

func (m *Model) toggleCheckedSelection() {
	if m.focus == "projects" {
		row := m.selectedRow()
		if row != nil && row.Type == "project" {
			sessions := m.projectSessions(row.Project.ID)
			if len(sessions) == 0 {
				m.status = ocsm.ShortProjectName(row.Project) + " has no sessions to check."
				return
			}
			all := true
			for _, session := range sessions {
				if !m.checkedSessions[session.ID] {
					all = false
				}
			}
			for _, session := range sessions {
				if all {
					delete(m.checkedSessions, session.ID)
				} else {
					m.checkedSessions[session.ID] = true
				}
			}
			if all {
				m.status = fmt.Sprintf("Unchecked %d session(s) in %s.", len(sessions), ocsm.ShortProjectName(row.Project))
			} else {
				m.status = fmt.Sprintf("Checked %d session(s) in %s.", len(sessions), ocsm.ShortProjectName(row.Project))
			}
			return
		}
		if row != nil && row.Type == "session" {
			m.toggleChecked(row.Session)
			return
		}
	}
	session := m.selectedLeftSession()
	if session.ID == "" {
		m.status = "No session selected to check."
		return
	}
	m.toggleChecked(session)
}

func (m *Model) toggleChecked(session ocsm.Session) {
	if m.checkedSessions[session.ID] {
		delete(m.checkedSessions, session.ID)
		m.status = "Unchecked \"" + session.Title + "\"."
	} else {
		m.checkedSessions[session.ID] = true
		m.status = "Checked \"" + session.Title + "\"."
	}
}

func (m Model) projectSessions(projectID string) []ocsm.Session {
	out := []ocsm.Session{}
	for _, session := range m.sessions {
		if session.ProjectID == projectID {
			out = append(out, session)
		}
	}
	return out
}

func (m Model) getMoveSource() (string, []string, string) {
	if len(m.checkedSessions) > 0 {
		ids := []string{}
		for id := range m.checkedSessions {
			ids = append(ids, id)
		}
		return fmt.Sprintf("%d checked session(s)", len(ids)), ids, "checked"
	}
	if m.focus == "projects" {
		row := m.selectedRow()
		if row != nil && row.Type == "project" {
			ids := []string{}
			for _, session := range m.projectSessions(row.Project.ID) {
				ids = append(ids, session.ID)
			}
			return ocsm.ShortProjectName(row.Project), ids, "project"
		}
		if row != nil && row.Type == "session" {
			return row.Session.Title, []string{row.Session.ID}, "session"
		}
	}
	session := m.selectedLeftSession()
	if session.ID == "" {
		return "", nil, ""
	}
	return session.Title, []string{session.ID}, "session"
}

func (m Model) moveSelectionCmd(target ocsm.Project, label string) tea.Cmd {
	name, ids, kind := m.getMoveSource()
	if target.ID == "" || len(ids) == 0 {
		return func() tea.Msg {
			return actionMsg{err: fmt.Errorf("Select a session/project and target project first.")}
		}
	}
	return func() tea.Msg {
		result, err := ocsm.MoveSessions(m.dbPath, ids, target.ID, "", false)
		if err != nil {
			return actionMsg{err: fmt.Errorf("Move failed: %w", err)}
		}
		return actionMsg{status: fmt.Sprintf("%sMoved %s \"%s\" (%d session(s)) to %s. Backup: %s. Integrity: %s", label, kind, name, result.Changed, ocsm.ShortProjectName(target), empty(result.BackupPath, "none"), result.Integrity)}
	}
}

func (m Model) deleteSelectionCmd() tea.Cmd {
	if m.focus == "projects" {
		row := m.selectedRow()
		if row != nil && row.Type == "project" {
			project := row.Project
			return func() tea.Msg {
				result, err := ocsm.DeleteEmptyProject(m.dbPath, project.ID, "")
				if err != nil {
					return actionMsg{err: fmt.Errorf("Delete project failed: %w", err)}
				}
				return actionMsg{status: fmt.Sprintf("Deleted empty project %s. Backup: %s. Integrity: %s", ocsm.ShortProjectName(result.Project), result.BackupPath, result.Integrity)}
			}
		}
		if row != nil && row.Type == "session" {
			session := row.Session
			return deleteSessionCmd(m.dbPath, session)
		}
	}
	session := m.selectedLeftSession()
	if session.ID == "" {
		return func() tea.Msg { return actionMsg{err: fmt.Errorf("Select a session or empty project to delete.")} }
	}
	return deleteSessionCmd(m.dbPath, session)
}

func deleteSessionCmd(dbPath string, session ocsm.Session) tea.Cmd {
	return func() tea.Msg {
		result, err := ocsm.DeleteSession(dbPath, session.ID, "")
		if err != nil {
			return actionMsg{err: fmt.Errorf("Delete session failed: %w", err)}
		}
		return actionMsg{status: fmt.Sprintf("Deleted session \"%s\". Backup: %s. Integrity: %s", result.Session.Title, result.BackupPath, result.Integrity)}
	}
}

func (m *Model) moveProjectOrder(delta int) {
	if m.focus != "projects" {
		m.status = "Select a project row to reorder."
		return
	}
	row := m.selectedRow()
	if row == nil || row.Type != "project" {
		m.status = "Select a project row to reorder."
		return
	}
	if row.Project.ID == "global" {
		m.status = "Global stays pinned at the top."
		return
	}
	idx := -1
	for i, project := range m.projects {
		if project.ID == row.Project.ID {
			idx = i
			break
		}
	}
	target := idx + delta
	if idx <= 0 || target <= 0 || target >= len(m.projects) {
		m.status = fmt.Sprintf("%s cannot move further.", ocsm.ShortProjectName(row.Project))
		return
	}
	project := m.projects[idx]
	m.projects = append(m.projects[:idx], m.projects[idx+1:]...)
	m.projects = append(m.projects[:target], append([]ocsm.Project{project}, m.projects[target:]...)...)
	_ = m.order.Save(m.projects)
	m.recompute()
	m.selectProjectRow(project.ID)
	m.status = "Moved " + ocsm.ShortProjectName(project) + " in project order."
}

func (m *Model) selectProjectRow(projectID string) {
	for i, row := range m.projectRows {
		if row.Type == "project" && row.Project.ID == projectID {
			m.selectedProjectRow = i
			m.ensureVisible()
			return
		}
	}
}

func (m *Model) pruneChecked() {
	valid := map[string]bool{}
	for _, session := range m.sessions {
		valid[session.ID] = true
	}
	for id := range m.checkedSessions {
		if !valid[id] {
			delete(m.checkedSessions, id)
		}
	}
}

func (m Model) checkboxSession(session ocsm.Session) string {
	if m.checkedSessions[session.ID] {
		return "[x]"
	}
	return "[ ]"
}

func (m Model) checkboxProject(project ocsm.Project) string {
	sessions := m.projectSessions(project.ID)
	if len(sessions) == 0 {
		return "[ ]"
	}
	checked := 0
	for _, session := range sessions {
		if m.checkedSessions[session.ID] {
			checked++
		}
	}
	if checked == len(sessions) {
		return "[x]"
	}
	if checked > 0 {
		return "[-]"
	}
	return "[ ]"
}

func (m *Model) openSelectedSession() {
	session := m.selectedSessionAnyPane()
	if session.ID == "" {
		m.status = "No session selected."
		return
	}
	cwd := session.Directory
	if st, err := os.Stat(cwd); err != nil || !st.IsDir() {
		cwd, _ = os.Getwd()
	}
	terminal := os.Getenv("TERMINAL")
	if terminal == "" {
		terminal = "xdg-terminal-exec"
	}
	cmd := exec.Command(terminal, "opencode", "-s", session.ID)
	cmd.Dir = cwd
	if err := cmd.Start(); err != nil {
		m.status = fmt.Sprintf("Open failed: %s. Run manually: opencode -s %s", err.Error(), session.ID)
		return
	}
	m.status = "Launching in your terminal: opencode -s " + session.ID
}

func pathOrDir(session ocsm.Session) string {
	if session.Directory != "" {
		return session.Directory
	}
	return session.Path
}

func formatAge(epochSeconds int64) string {
	if epochSeconds == 0 {
		return "n/a"
	}
	diff := time.Now().Unix() - epochSeconds
	if diff < 0 {
		diff = 0
	}
	if diff < 60 {
		return fmt.Sprintf("%ds", diff)
	}
	if diff < 3600 {
		return fmt.Sprintf("%dm", diff/60)
	}
	if diff < 86400 {
		return fmt.Sprintf("%dh", diff/3600)
	}
	return fmt.Sprintf("%dd", diff/86400)
}

func shorten(value string, maxLen int) string {
	if maxLen <= 1 || len(value) <= maxLen {
		return value
	}
	return "…" + value[len(value)-maxLen+1:]
}

func truncate(value string, maxLen int) string {
	if maxLen <= 0 || len(value) <= maxLen {
		return value
	}
	return value[:maxLen-1] + "…"
}

func empty(value, fallback string) string {
	if value == "" {
		return fallback
	}
	return value
}

func clamp(value, minValue, maxValue int) int {
	if value < minValue {
		return minValue
	}
	if value > maxValue {
		return maxValue
	}
	return value
}

func min(a, b int) int {
	if a < b {
		return a
	}
	return b
}

func max(a, b int) int {
	if a > b {
		return a
	}
	return b
}

func RepoOrderPath() string {
	wd, err := os.Getwd()
	if err != nil {
		return "project-order.json"
	}
	return filepath.Join(wd, "project-order.json")
}
