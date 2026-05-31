package ocsm

import (
	"crypto/rand"
	"crypto/sha1"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"
)

var (
	DefaultDBPath    = filepath.Join(os.Getenv("HOME"), ".local/share/opencode/opencode.db")
	DefaultBackupDir = filepath.Join(os.Getenv("HOME"), ".local/share/opencode/backups")
)

type Project struct {
	ID           string `json:"id"`
	Name         string `json:"name"`
	Worktree     string `json:"worktree"`
	VCS          string `json:"vcs"`
	TimeUpdated  int64  `json:"time_updated"`
	SessionCount int    `json:"session_count"`
}

type Session struct {
	ID              string `json:"id"`
	Title           string `json:"title"`
	ProjectID       string `json:"project_id"`
	Directory       string `json:"directory"`
	Path            string `json:"path"`
	WorkspaceID     string `json:"workspace_id"`
	TimeCreated     int64  `json:"time_created"`
	TimeUpdated     int64  `json:"time_updated"`
	ProjectName     string `json:"project_name"`
	ProjectWorktree string `json:"project_worktree"`
}

type Data struct {
	Sessions []Session
	Projects []Project
}

type MoveChange struct {
	ID            string
	Title         string
	FromProjectID string
	ToProjectID   string
}

type MoveResult struct {
	Changed    int
	BackupPath string
	Integrity  string
	Changes    []MoveChange
}

type DeleteSessionResult struct {
	Deleted    bool
	Session    Session
	BackupPath string
	Integrity  string
}

type DeleteProjectResult struct {
	Deleted    bool
	Project    Project
	BackupPath string
	Integrity  string
}

type RenameProjectResult struct {
	Renamed    bool
	Project    Project
	BackupPath string
	Integrity  string
}

type CreateProjectResult struct {
	Created    bool
	Project    Project
	BackupPath string
	Integrity  string
}

func SQLString(value string) string {
	return "'" + strings.ReplaceAll(value, "'", "''") + "'"
}

func assertDB(dbPath string) error {
	if dbPath == "" {
		dbPath = DefaultDBPath
	}
	if _, err := os.Stat(dbPath); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return fmt.Errorf("OpenCode DB not found: %s", dbPath)
		}
		return err
	}
	return nil
}

func sqlJSON[T any](dbPath, query string) ([]T, error) {
	cmd := exec.Command("sqlite3", "-json", dbPath, query)
	out, err := cmd.CombinedOutput()
	if err != nil {
		return nil, fmt.Errorf("sqlite3 failed: %w: %s", err, strings.TrimSpace(string(out)))
	}
	trimmed := strings.TrimSpace(string(out))
	if trimmed == "" {
		return []T{}, nil
	}
	var result []T
	if err := json.Unmarshal([]byte(trimmed), &result); err != nil {
		return nil, err
	}
	return result, nil
}

func sqlExec(dbPath, query string) error {
	cmd := exec.Command("sqlite3", dbPath, query)
	out, err := cmd.CombinedOutput()
	if err != nil {
		return fmt.Errorf("sqlite3 failed: %w: %s", err, strings.TrimSpace(string(out)))
	}
	return nil
}

func LoadOpenCodeData(dbPath string) (Data, error) {
	if dbPath == "" {
		dbPath = DefaultDBPath
	}
	if err := assertDB(dbPath); err != nil {
		return Data{}, err
	}
	sessions, err := sqlJSON[Session](dbPath, `
    select
      s.id,
      s.title,
      s.project_id,
      s.directory,
      s.path,
      s.workspace_id,
      s.time_created,
      s.time_updated,
      p.name as project_name,
      p.worktree as project_worktree
    from session s
    left join project p on p.id = s.project_id
    order by s.time_updated desc;
  `)
	if err != nil {
		return Data{}, err
	}
	projects, err := sqlJSON[Project](dbPath, `
    select
      p.id,
      case
        when p.id = 'global' then 'Global'
        when p.name is not null and p.name != '' then p.name
        else p.worktree
      end as name,
      p.worktree,
      coalesce(p.vcs, '') as vcs,
      p.time_updated,
      count(s.id) as session_count
    from project p
    left join session s on s.project_id = p.id
    group by p.id
    order by case when p.id = 'global' then 0 else 1 end, lower(coalesce(p.name, p.worktree));
  `)
	if err != nil {
		return Data{}, err
	}
	return Data{Sessions: sessions, Projects: projects}, nil
}

func BackupDB(dbPath, backupDir string) (string, error) {
	if backupDir == "" {
		backupDir = DefaultBackupDir
	}
	if err := os.MkdirAll(backupDir, 0o755); err != nil {
		return "", err
	}
	out := filepath.Join(backupDir, "opencode-"+strings.NewReplacer(":", "-", ".", "-").Replace(time.Now().UTC().Format(time.RFC3339Nano))+".db")
	input, err := os.ReadFile(dbPath)
	if err != nil {
		return "", err
	}
	if err := os.WriteFile(out, input, 0o644); err != nil {
		return "", err
	}
	return out, nil
}

func IntegrityCheck(dbPath string) (string, error) {
	cmd := exec.Command("sqlite3", dbPath, "PRAGMA integrity_check;")
	out, err := cmd.CombinedOutput()
	if err != nil {
		return "", fmt.Errorf("integrity check failed: %w: %s", err, strings.TrimSpace(string(out)))
	}
	return strings.TrimSpace(string(out)), nil
}

func MoveSessions(dbPath string, sessionIDs []string, targetProjectID, backupDir string, rewrite bool) (MoveResult, error) {
	if dbPath == "" {
		dbPath = DefaultDBPath
	}
	if err := assertDB(dbPath); err != nil {
		return MoveResult{}, err
	}
	if len(sessionIDs) == 0 {
		return MoveResult{}, errors.New("No session IDs provided.")
	}
	targets, err := sqlJSON[Project](dbPath, "select id, worktree from project where id="+SQLString(targetProjectID)+" limit 1;")
	if err != nil {
		return MoveResult{}, err
	}
	if len(targets) == 0 {
		return MoveResult{}, fmt.Errorf("Target project not found: %s", targetProjectID)
	}
	unique := uniqueStrings(sessionIDs)
	quoted := make([]string, len(unique))
	for i, id := range unique {
		quoted[i] = SQLString(id)
	}
	sessions, err := sqlJSON[Session](dbPath, `
    select s.id, s.title, s.project_id, s.directory, s.path, p.worktree as project_worktree
    from session s
    left join project p on p.id = s.project_id
    where s.id in (`+strings.Join(quoted, ",")+`);
  `)
	if err != nil {
		return MoveResult{}, err
	}
	found := map[string]bool{}
	for _, s := range sessions {
		found[s.ID] = true
	}
	missing := []string{}
	for _, id := range unique {
		if !found[id] {
			missing = append(missing, id)
		}
	}
	if len(missing) > 0 {
		return MoveResult{}, fmt.Errorf("Unknown session IDs: %s", strings.Join(missing, ", "))
	}
	changes := []Session{}
	for _, s := range sessions {
		if s.ProjectID != targetProjectID {
			changes = append(changes, s)
		}
	}
	if len(changes) == 0 {
		return MoveResult{Changed: 0, Integrity: "not-run"}, nil
	}
	backupPath, err := BackupDB(dbPath, backupDir)
	if err != nil {
		return MoveResult{}, err
	}
	statements := []string{"BEGIN;"}
	for _, s := range changes {
		statements = append(statements, "UPDATE session SET project_id="+SQLString(targetProjectID)+" WHERE id="+SQLString(s.ID)+";")
	}
	statements = append(statements, "COMMIT;")
	if err := sqlExec(dbPath, strings.Join(statements, "\n")); err != nil {
		return MoveResult{}, err
	}
	integrity, err := IntegrityCheck(dbPath)
	if err != nil {
		return MoveResult{}, err
	}
	result := MoveResult{Changed: len(changes), BackupPath: backupPath, Integrity: integrity}
	for _, s := range changes {
		result.Changes = append(result.Changes, MoveChange{ID: s.ID, Title: s.Title, FromProjectID: s.ProjectID, ToProjectID: targetProjectID})
	}
	return result, nil
}

func DeleteSession(dbPath, sessionID, backupDir string) (DeleteSessionResult, error) {
	if dbPath == "" {
		dbPath = DefaultDBPath
	}
	if err := assertDB(dbPath); err != nil {
		return DeleteSessionResult{}, err
	}
	if sessionID == "" {
		return DeleteSessionResult{}, errors.New("Session ID is required.")
	}
	sessions, err := sqlJSON[Session](dbPath, "select id, title, project_id, directory, path from session where id="+SQLString(sessionID)+" limit 1;")
	if err != nil {
		return DeleteSessionResult{}, err
	}
	if len(sessions) == 0 {
		return DeleteSessionResult{}, fmt.Errorf("Session not found: %s", sessionID)
	}
	backupPath, err := BackupDB(dbPath, backupDir)
	if err != nil {
		return DeleteSessionResult{}, err
	}
	if err := sqlExec(dbPath, "delete from session where id="+SQLString(sessionID)+";"); err != nil {
		return DeleteSessionResult{}, err
	}
	integrity, err := IntegrityCheck(dbPath)
	if err != nil {
		return DeleteSessionResult{}, err
	}
	return DeleteSessionResult{Deleted: true, Session: sessions[0], BackupPath: backupPath, Integrity: integrity}, nil
}

func RenameProject(dbPath, projectID, name, backupDir string) (RenameProjectResult, error) {
	if dbPath == "" {
		dbPath = DefaultDBPath
	}
	if err := assertDB(dbPath); err != nil {
		return RenameProjectResult{}, err
	}
	if projectID == "" {
		return RenameProjectResult{}, errors.New("Project ID is required.")
	}
	if projectID == "global" {
		return RenameProjectResult{}, errors.New("Global project cannot be renamed.")
	}
	trimmed := strings.TrimSpace(name)
	if trimmed == "" {
		return RenameProjectResult{}, errors.New("Project name is required.")
	}
	projects, err := sqlJSON[Project](dbPath, "select id, worktree, coalesce(name, '') as name from project where id="+SQLString(projectID)+" limit 1;")
	if err != nil {
		return RenameProjectResult{}, err
	}
	if len(projects) == 0 {
		return RenameProjectResult{}, fmt.Errorf("Project not found: %s", projectID)
	}
	backupPath, err := BackupDB(dbPath, backupDir)
	if err != nil {
		return RenameProjectResult{}, err
	}
	now := time.Now().UnixMilli()
	if err := sqlExec(dbPath, fmt.Sprintf("update project set name=%s, time_updated=%d where id=%s;", SQLString(trimmed), now, SQLString(projectID))); err != nil {
		return RenameProjectResult{}, err
	}
	integrity, err := IntegrityCheck(dbPath)
	if err != nil {
		return RenameProjectResult{}, err
	}
	project := projects[0]
	project.Name = trimmed
	return RenameProjectResult{Renamed: true, Project: project, BackupPath: backupPath, Integrity: integrity}, nil
}

func CreateProject(dbPath, worktree, backupDir, name string) (CreateProjectResult, error) {
	if dbPath == "" {
		dbPath = DefaultDBPath
	}
	if err := assertDB(dbPath); err != nil {
		return CreateProjectResult{}, err
	}
	trimmed := strings.TrimSpace(worktree)
	if trimmed == "" {
		return CreateProjectResult{}, errors.New("Project path is required.")
	}
	if strings.HasPrefix(trimmed, "~/") {
		trimmed = filepath.Join(os.Getenv("HOME"), strings.TrimPrefix(trimmed, "~/"))
	}
	resolved, err := filepath.Abs(trimmed)
	if err != nil {
		return CreateProjectResult{}, err
	}
	st, err := os.Stat(resolved)
	if err != nil {
		return CreateProjectResult{}, fmt.Errorf("Path does not exist: %s", resolved)
	}
	if !st.IsDir() {
		return CreateProjectResult{}, fmt.Errorf("Path is not a directory: %s", resolved)
	}
	existing, err := sqlJSON[Project](dbPath, "select id, worktree, coalesce(name, '') as name from project where worktree="+SQLString(resolved)+" limit 1;")
	if err != nil {
		return CreateProjectResult{}, err
	}
	if len(existing) > 0 {
		return CreateProjectResult{Project: existing[0], Integrity: "not-run"}, nil
	}
	backupPath, err := BackupDB(dbPath, backupDir)
	if err != nil {
		return CreateProjectResult{}, err
	}
	id := randomID(resolved)
	now := time.Now().UnixMilli()
	vcs := detectVCS(resolved)
	nameSQL := "NULL"
	if strings.TrimSpace(name) != "" {
		nameSQL = SQLString(strings.TrimSpace(name))
	}
	vcsSQL := "NULL"
	if vcs != "" {
		vcsSQL = SQLString(vcs)
	}
	query := fmt.Sprintf(`
    insert into project (id, worktree, vcs, name, icon_url, icon_color, time_created, time_updated, time_initialized, sandboxes, commands, icon_url_override)
    values (%s, %s, %s, %s, NULL, NULL, %d, %d, NULL, '[]', NULL, NULL);
  `, SQLString(id), SQLString(resolved), vcsSQL, nameSQL, now, now)
	if err := sqlExec(dbPath, query); err != nil {
		return CreateProjectResult{}, err
	}
	integrity, err := IntegrityCheck(dbPath)
	if err != nil {
		return CreateProjectResult{}, err
	}
	return CreateProjectResult{Created: true, Project: Project{ID: id, Worktree: resolved, Name: name, VCS: vcs}, BackupPath: backupPath, Integrity: integrity}, nil
}

func DeleteEmptyProject(dbPath, projectID, backupDir string) (DeleteProjectResult, error) {
	if dbPath == "" {
		dbPath = DefaultDBPath
	}
	if err := assertDB(dbPath); err != nil {
		return DeleteProjectResult{}, err
	}
	if projectID == "" {
		return DeleteProjectResult{}, errors.New("Project ID is required.")
	}
	if projectID == "global" {
		return DeleteProjectResult{}, errors.New("Global project cannot be deleted.")
	}
	projects, err := sqlJSON[Project](dbPath, "select id, worktree, coalesce(name, '') as name from project where id="+SQLString(projectID)+" limit 1;")
	if err != nil {
		return DeleteProjectResult{}, err
	}
	if len(projects) == 0 {
		return DeleteProjectResult{}, fmt.Errorf("Project not found: %s", projectID)
	}
	counts, err := sqlJSON[struct {
		Count int `json:"count"`
	}](dbPath, "select count(*) as count from session where project_id="+SQLString(projectID)+";")
	if err != nil {
		return DeleteProjectResult{}, err
	}
	if len(counts) > 0 && counts[0].Count > 0 {
		return DeleteProjectResult{}, fmt.Errorf("Project has %d session(s). Move them first, then delete.", counts[0].Count)
	}
	backupPath, err := BackupDB(dbPath, backupDir)
	if err != nil {
		return DeleteProjectResult{}, err
	}
	if err := sqlExec(dbPath, "delete from project where id="+SQLString(projectID)+";"); err != nil {
		return DeleteProjectResult{}, err
	}
	integrity, err := IntegrityCheck(dbPath)
	if err != nil {
		return DeleteProjectResult{}, err
	}
	return DeleteProjectResult{Deleted: true, Project: projects[0], BackupPath: backupPath, Integrity: integrity}, nil
}

type RestoreResult struct {
	Restored   bool
	BackupPath string
	SafetyCopy string
	Integrity  string
}

type BackupInfo struct {
	Path    string
	Size    int64
	ModTime time.Time
}

type AuditSuggestion struct {
	SessionID       string
	SessionTitle    string
	FromProjectID   string
	TargetProjectID string
	Reason          string
}

type AuditResult struct {
	ProjectCount            int
	SessionCount            int
	EmptyProjects           []Project
	GlobalSessions          []Session
	MissingSessionPaths     []Session
	MissingProjectWorktrees []Project
	Suggestions             []AuditSuggestion
	LatestBackup            BackupInfo
}

type MergeResult struct {
	Moved      int
	Deleted    bool
	Source     Project
	Target     Project
	BackupPath string
	Integrity  string
}

func ListBackups(backupDir string) ([]BackupInfo, error) {
	if backupDir == "" {
		backupDir = DefaultBackupDir
	}
	entries, err := os.ReadDir(backupDir)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return []BackupInfo{}, nil
		}
		return nil, err
	}
	backups := []BackupInfo{}
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".db") || !strings.HasPrefix(entry.Name(), "opencode-") {
			continue
		}
		info, err := entry.Info()
		if err != nil {
			return nil, err
		}
		backups = append(backups, BackupInfo{Path: filepath.Join(backupDir, entry.Name()), Size: info.Size(), ModTime: info.ModTime()})
	}
	for i := 0; i < len(backups); i++ {
		for j := i + 1; j < len(backups); j++ {
			if backups[j].ModTime.After(backups[i].ModTime) {
				backups[i], backups[j] = backups[j], backups[i]
			}
		}
	}
	return backups, nil
}

func RestoreLatestBackup(dbPath, backupDir string) (RestoreResult, error) {
	backups, err := ListBackups(backupDir)
	if err != nil {
		return RestoreResult{}, err
	}
	if len(backups) == 0 {
		return RestoreResult{}, errors.New("No backups found.")
	}
	return RestoreBackup(dbPath, backups[0].Path)
}

func RestoreBackup(dbPath, backupPath string) (RestoreResult, error) {
	if dbPath == "" {
		dbPath = DefaultDBPath
	}
	if err := assertDB(dbPath); err != nil {
		return RestoreResult{}, err
	}
	if backupPath == "" {
		return RestoreResult{}, errors.New("Backup path is required.")
	}
	if _, err := os.Stat(backupPath); err != nil {
		return RestoreResult{}, err
	}
	safetyCopy, err := BackupDB(dbPath, filepath.Dir(backupPath))
	if err != nil {
		return RestoreResult{}, err
	}
	input, err := os.ReadFile(backupPath)
	if err != nil {
		return RestoreResult{}, err
	}
	if err := os.WriteFile(dbPath, input, 0o644); err != nil {
		return RestoreResult{}, err
	}
	integrity, err := IntegrityCheck(dbPath)
	if err != nil {
		return RestoreResult{}, err
	}
	return RestoreResult{Restored: true, BackupPath: backupPath, SafetyCopy: safetyCopy, Integrity: integrity}, nil
}

func Audit(dbPath string) (AuditResult, error) {
	data, err := LoadOpenCodeData(dbPath)
	if err != nil {
		return AuditResult{}, err
	}
	result := AuditResult{ProjectCount: len(data.Projects), SessionCount: len(data.Sessions)}
	for _, project := range data.Projects {
		if project.ID != "global" && project.SessionCount == 0 {
			result.EmptyProjects = append(result.EmptyProjects, project)
		}
		if project.ID != "global" && project.Worktree != "" {
			if st, err := os.Stat(project.Worktree); err != nil || !st.IsDir() {
				result.MissingProjectWorktrees = append(result.MissingProjectWorktrees, project)
			}
		}
	}
	for _, session := range data.Sessions {
		if session.ProjectID == "global" {
			result.GlobalSessions = append(result.GlobalSessions, session)
		}
		path := session.Directory
		if path == "" {
			path = session.Path
		}
		if path != "" {
			if st, err := os.Stat(path); err != nil || !st.IsDir() {
				result.MissingSessionPaths = append(result.MissingSessionPaths, session)
			}
		}
		best := Project{}
		for _, project := range data.Projects {
			if project.ID == "global" || project.ID == session.ProjectID || project.Worktree == "" || path == "" {
				continue
			}
			if path == project.Worktree || strings.HasPrefix(path, strings.TrimRight(project.Worktree, string(os.PathSeparator))+string(os.PathSeparator)) {
				if best.ID == "" || len(project.Worktree) > len(best.Worktree) {
					best = project
				}
			}
		}
		if best.ID != "" {
			result.Suggestions = append(result.Suggestions, AuditSuggestion{SessionID: session.ID, SessionTitle: session.Title, FromProjectID: session.ProjectID, TargetProjectID: best.ID, Reason: "session path is under project worktree"})
		}
	}
	backups, err := ListBackups("")
	if err == nil && len(backups) > 0 {
		result.LatestBackup = backups[0]
	}
	return result, nil
}

func MergeProjects(dbPath, sourceProjectID, targetProjectID, backupDir string) (MergeResult, error) {
	if dbPath == "" {
		dbPath = DefaultDBPath
	}
	if err := assertDB(dbPath); err != nil {
		return MergeResult{}, err
	}
	if sourceProjectID == "" || targetProjectID == "" {
		return MergeResult{}, errors.New("Source and target project IDs are required.")
	}
	if sourceProjectID == "global" {
		return MergeResult{}, errors.New("Global project cannot be merged away.")
	}
	if sourceProjectID == targetProjectID {
		return MergeResult{}, errors.New("Source and target projects must differ.")
	}
	projects, err := sqlJSON[Project](dbPath, "select id, worktree, coalesce(name, '') as name from project where id in ("+SQLString(sourceProjectID)+","+SQLString(targetProjectID)+");")
	if err != nil {
		return MergeResult{}, err
	}
	byID := map[string]Project{}
	for _, project := range projects {
		byID[project.ID] = project
	}
	source := byID[sourceProjectID]
	target := byID[targetProjectID]
	if source.ID == "" {
		return MergeResult{}, fmt.Errorf("Source project not found: %s", sourceProjectID)
	}
	if target.ID == "" {
		return MergeResult{}, fmt.Errorf("Target project not found: %s", targetProjectID)
	}
	counts, err := sqlJSON[struct {
		Count int `json:"count"`
	}](dbPath, "select count(*) as count from session where project_id="+SQLString(sourceProjectID)+";")
	if err != nil {
		return MergeResult{}, err
	}
	moved := 0
	if len(counts) > 0 {
		moved = counts[0].Count
	}
	backupPath, err := BackupDB(dbPath, backupDir)
	if err != nil {
		return MergeResult{}, err
	}
	query := strings.Join([]string{
		"BEGIN;",
		"UPDATE session SET project_id=" + SQLString(targetProjectID) + " WHERE project_id=" + SQLString(sourceProjectID) + ";",
		"DELETE FROM project WHERE id=" + SQLString(sourceProjectID) + ";",
		"COMMIT;",
	}, "\n")
	if err := sqlExec(dbPath, query); err != nil {
		return MergeResult{}, err
	}
	integrity, err := IntegrityCheck(dbPath)
	if err != nil {
		return MergeResult{}, err
	}
	return MergeResult{Moved: moved, Deleted: true, Source: source, Target: target, BackupPath: backupPath, Integrity: integrity}, nil
}

func ShortProjectName(project Project) string {
	if project.ID == "" {
		return "Unknown"
	}
	if project.ID == "global" {
		return "Global"
	}
	value := project.Name
	if value == "" {
		value = project.Worktree
	}
	if value == "" {
		value = project.ID
	}
	parts := strings.FieldsFunc(value, func(r rune) bool { return r == '/' })
	if len(parts) == 0 {
		return value
	}
	return parts[len(parts)-1]
}

func uniqueStrings(values []string) []string {
	seen := map[string]bool{}
	out := []string{}
	for _, value := range values {
		if !seen[value] {
			seen[value] = true
			out = append(out, value)
		}
	}
	return out
}

func detectVCS(worktree string) string {
	cmd := exec.Command("git", "-C", worktree, "rev-parse", "--is-inside-work-tree")
	if err := cmd.Run(); err == nil {
		return "git"
	}
	return ""
}

func randomID(seed string) string {
	buf := make([]byte, 16)
	_, _ = rand.Read(buf)
	h := sha1.Sum([]byte(fmt.Sprintf("%s:%d:%s", seed, time.Now().UnixNano(), hex.EncodeToString(buf))))
	return hex.EncodeToString(h[:])
}
