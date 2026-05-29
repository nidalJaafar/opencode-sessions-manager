package ocsm

import (
	"encoding/json"
	"os"
	"slices"
	"sort"
)

type ProjectOrderStore struct {
	Path string
}

type projectOrderFile struct {
	ProjectOrder []string `json:"projectOrder"`
}

func (s ProjectOrderStore) Load() []string {
	if s.Path == "" {
		return nil
	}
	data, err := os.ReadFile(s.Path)
	if err != nil {
		return nil
	}
	var parsed projectOrderFile
	if err := json.Unmarshal(data, &parsed); err != nil {
		return nil
	}
	out := []string{}
	for _, id := range parsed.ProjectOrder {
		if id != "" {
			out = append(out, id)
		}
	}
	return out
}

func (s ProjectOrderStore) Save(projects []Project) error {
	if s.Path == "" {
		return nil
	}
	out := []string{}
	for _, project := range projects {
		if project.ID != "global" {
			out = append(out, project.ID)
		}
	}
	data, err := json.MarshalIndent(projectOrderFile{ProjectOrder: out}, "", "  ")
	if err != nil {
		return err
	}
	data = append(data, '\n')
	return os.WriteFile(s.Path, data, 0o644)
}

func ApplyProjectOrder(projects []Project, order []string) []Project {
	out := slices.Clone(projects)
	rank := map[string]int{}
	for i, id := range order {
		rank[id] = i
	}
	sort.SliceStable(out, func(i, j int) bool {
		a, b := out[i], out[j]
		if a.ID == "global" {
			return true
		}
		if b.ID == "global" {
			return false
		}
		ar, aok := rank[a.ID]
		br, bok := rank[b.ID]
		if aok && bok && ar != br {
			return ar < br
		}
		if aok != bok {
			return aok
		}
		return ShortProjectName(a) < ShortProjectName(b)
	})
	return out
}
