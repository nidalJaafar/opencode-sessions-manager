package ocsm_test

import (
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"regexp"
	"testing"

	"github.com/ammarove/opencode-sessions-manager/internal/ocsm"
)

func makeTempDB(t *testing.T) (string, string) {
	t.Helper()
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "opencode.db")
	backupDir := filepath.Join(dir, "backups")
	query := `
    PRAGMA foreign_keys = ON;
    CREATE TABLE project (
      id text PRIMARY KEY,
      worktree text NOT NULL,
      vcs text,
      name text,
      icon_url text,
      icon_color text,
      time_created integer NOT NULL,
      time_updated integer NOT NULL,
      time_initialized integer,
      sandboxes text NOT NULL,
      commands text,
      icon_url_override text
    );
    CREATE TABLE session (
      id text PRIMARY KEY,
      project_id text NOT NULL,
      parent_id text,
      slug text NOT NULL,
      directory text NOT NULL,
      title text NOT NULL,
      version text NOT NULL,
      share_url text,
      summary_additions integer,
      summary_deletions integer,
      summary_files integer,
      summary_diffs text,
      revert text,
      permission text,
      time_created integer NOT NULL,
      time_updated integer NOT NULL,
      time_compacting integer,
      time_archived integer,
      workspace_id text,
      path text,
      agent text,
      model text,
      cost real DEFAULT 0 NOT NULL,
      tokens_input integer DEFAULT 0 NOT NULL,
      tokens_output integer DEFAULT 0 NOT NULL,
      tokens_reasoning integer DEFAULT 0 NOT NULL,
      tokens_cache_read integer DEFAULT 0 NOT NULL,
      tokens_cache_write integer DEFAULT 0 NOT NULL,
      CONSTRAINT fk_session_project_id_project_id_fk FOREIGN KEY (project_id) REFERENCES project(id) ON DELETE CASCADE
    );
    INSERT INTO project (id, worktree, name, time_created, time_updated, sandboxes) VALUES
      ('global', '/', 'Global', 1, 1, '[]'),
      ('p1', '/tmp/project-one', 'Project One', 1, 1, '[]'),
      ('p2', '/tmp/project-two', 'Project Two', 1, 1, '[]');
    INSERT INTO session (id, project_id, slug, directory, title, version, time_created, time_updated, path) VALUES
      ('s1', 'p1', 'session-1', '/tmp/project-one', 'Session One', '1', 1, 1, ''),
      ('s2', 'p1', 'session-2', '/tmp/project-one', 'Session Two', '1', 1, 1, ''),
      ('s3', 'p2', 'session-3', '/tmp/project-two', 'Session Three', '1', 1, 1, '');
  `
	cmd := exec.Command("sqlite3", dbPath, query)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("sqlite3 failed: %v %s", err, string(out))
	}
	return dbPath, backupDir
}

func TestDeleteSessionRemovesOnlyTargetAndCreatesBackup(t *testing.T) {
	dbPath, backupDir := makeTempDB(t)
	result, err := ocsm.DeleteSession(dbPath, "s2", backupDir)
	if err != nil {
		t.Fatal(err)
	}
	if !result.Deleted {
		t.Fatal("expected deleted")
	}
	if ok, _ := regexp.MatchString(`backups/opencode-.*\.db$`, result.BackupPath); !ok {
		t.Fatalf("unexpected backup path %q", result.BackupPath)
	}
	if result.Integrity != "ok" {
		t.Fatalf("unexpected integrity %q", result.Integrity)
	}
	data, err := ocsm.LoadOpenCodeData(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	ids := []string{}
	for _, session := range data.Sessions {
		ids = append(ids, session.ID)
	}
	if !reflect.DeepEqual(ids, []string{"s1", "s3"}) && !reflect.DeepEqual(ids, []string{"s3", "s1"}) {
		t.Fatalf("unexpected sessions %v", ids)
	}
}

func TestDeleteEmptyProjectRejectsNonEmptyAndDeletesEmpty(t *testing.T) {
	dbPath, backupDir := makeTempDB(t)
	if _, err := ocsm.DeleteEmptyProject(dbPath, "p1", backupDir); err == nil || !regexp.MustCompile("Move them first").MatchString(err.Error()) {
		t.Fatalf("expected non-empty project error, got %v", err)
	}
	_, _ = ocsm.DeleteSession(dbPath, "s1", backupDir)
	_, _ = ocsm.DeleteSession(dbPath, "s2", backupDir)
	result, err := ocsm.DeleteEmptyProject(dbPath, "p1", backupDir)
	if err != nil {
		t.Fatal(err)
	}
	if !result.Deleted || result.Integrity != "ok" {
		t.Fatalf("bad result %#v", result)
	}
	data, err := ocsm.LoadOpenCodeData(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	for _, project := range data.Projects {
		if project.ID == "p1" {
			t.Fatal("p1 should be deleted")
		}
	}
}

func TestRenameProject(t *testing.T) {
	dbPath, backupDir := makeTempDB(t)
	result, err := ocsm.RenameProject(dbPath, "p1", "Renamed Project", backupDir)
	if err != nil {
		t.Fatal(err)
	}
	if !result.Renamed || result.Project.Name != "Renamed Project" || result.Integrity != "ok" {
		t.Fatalf("bad result %#v", result)
	}
	data, err := ocsm.LoadOpenCodeData(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	for _, project := range data.Projects {
		if project.ID == "p1" && project.Name != "Renamed Project" {
			t.Fatalf("project not renamed: %#v", project)
		}
	}
}

func TestRenameProjectRejectsInvalid(t *testing.T) {
	dbPath, backupDir := makeTempDB(t)
	if _, err := ocsm.RenameProject(dbPath, "p1", "   ", backupDir); err == nil || !regexp.MustCompile("Project name is required").MatchString(err.Error()) {
		t.Fatalf("expected blank name error, got %v", err)
	}
	if _, err := ocsm.RenameProject(dbPath, "global", "Other", backupDir); err == nil || !regexp.MustCompile("Global project cannot be renamed").MatchString(err.Error()) {
		t.Fatalf("expected global error, got %v", err)
	}
}

func TestApplyProjectOrderPinsGlobalFirst(t *testing.T) {
	projects := []ocsm.Project{{ID: "p2", Name: "Two"}, {ID: "global", Name: "Global"}, {ID: "p1", Name: "One"}}
	ordered := ocsm.ApplyProjectOrder(projects, []string{"p1", "p2"})
	got := []string{ordered[0].ID, ordered[1].ID, ordered[2].ID}
	want := []string{"global", "p1", "p2"}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("got %v want %v", got, want)
	}
}

func TestProjectOrderStore(t *testing.T) {
	path := filepath.Join(t.TempDir(), "project-order.json")
	store := ocsm.ProjectOrderStore{Path: path}
	if err := store.Save([]ocsm.Project{{ID: "global"}, {ID: "p2"}, {ID: "p1"}}); err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if !regexp.MustCompile(`"projectOrder"`).Match(data) {
		t.Fatalf("unexpected file %s", string(data))
	}
	if got := store.Load(); !reflect.DeepEqual(got, []string{"p2", "p1"}) {
		t.Fatalf("unexpected order %v", got)
	}
}

func TestRestoreLatestBackupRestoresPreviousDB(t *testing.T) {
	dbPath, backupDir := makeTempDB(t)
	_, err := ocsm.MoveSessions(dbPath, []string{"s1"}, "p2", backupDir, false)
	if err != nil {
		t.Fatal(err)
	}
	data, err := ocsm.LoadOpenCodeData(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	for _, session := range data.Sessions {
		if session.ID == "s1" && session.ProjectID != "p2" {
			t.Fatalf("expected s1 moved before restore, got %#v", session)
		}
	}
	result, err := ocsm.RestoreLatestBackup(dbPath, backupDir)
	if err != nil {
		t.Fatal(err)
	}
	if !result.Restored || result.Integrity != "ok" || result.BackupPath == "" {
		t.Fatalf("bad restore result %#v", result)
	}
	data, err = ocsm.LoadOpenCodeData(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	for _, session := range data.Sessions {
		if session.ID == "s1" && session.ProjectID != "p1" {
			t.Fatalf("expected s1 restored to p1, got %#v", session)
		}
	}
}

func TestAuditFindsMissingPathsGlobalSessionsAndSuggestions(t *testing.T) {
	dbPath, backupDir := makeTempDB(t)
	_ = backupDir
	query := `
		update session set project_id='global', directory='/tmp/project-one/subdir' where id='s1';
		update session set directory='/definitely/missing/ocsm-test-path' where id='s2';
		update project set worktree='/definitely/missing/ocsm-project' where id='p2';
	`
	cmd := exec.Command("sqlite3", dbPath, query)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("sqlite3 failed: %v %s", err, string(out))
	}
	audit, err := ocsm.Audit(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	if audit.ProjectCount != 3 || audit.SessionCount != 3 {
		t.Fatalf("unexpected counts %#v", audit)
	}
	if len(audit.GlobalSessions) != 1 || audit.GlobalSessions[0].ID != "s1" {
		t.Fatalf("unexpected global sessions %#v", audit.GlobalSessions)
	}
	if len(audit.MissingSessionPaths) == 0 {
		t.Fatalf("expected missing session paths %#v", audit)
	}
	if len(audit.MissingProjectWorktrees) == 0 {
		t.Fatalf("expected missing project worktrees %#v", audit)
	}
	if len(audit.Suggestions) == 0 || audit.Suggestions[0].SessionID != "s1" || audit.Suggestions[0].TargetProjectID != "p1" {
		t.Fatalf("expected s1 -> p1 suggestion, got %#v", audit.Suggestions)
	}
}

func TestMergeProjectsMovesSessionsThenDeletesEmptySource(t *testing.T) {
	dbPath, backupDir := makeTempDB(t)
	result, err := ocsm.MergeProjects(dbPath, "p1", "p2", backupDir)
	if err != nil {
		t.Fatal(err)
	}
	if result.Moved != 2 || !result.Deleted || result.BackupPath == "" || result.Integrity != "ok" {
		t.Fatalf("bad merge result %#v", result)
	}
	data, err := ocsm.LoadOpenCodeData(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	for _, project := range data.Projects {
		if project.ID == "p1" {
			t.Fatal("source project should be deleted")
		}
	}
	for _, session := range data.Sessions {
		if session.ID == "s1" || session.ID == "s2" {
			if session.ProjectID != "p2" {
				t.Fatalf("session not moved: %#v", session)
			}
		}
	}
}
