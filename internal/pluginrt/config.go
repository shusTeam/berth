package pluginrt

import (
	"bytes"
	"errors"
	"os"
	"sort"

	"github.com/pelletier/go-toml/v2"
)

type fileRow struct {
	ID      string         `toml:"id"`
	Enabled *bool          `toml:"enabled,omitempty"`
	Config  map[string]any `toml:"config,omitempty"`
}

type file struct {
	Schema  int       `toml:"schema"`
	Plugins []fileRow `toml:"plugins,omitempty"`
}

// Choices is what the user set: only rows that differ from the defaults.
type Choices struct {
	Enabled map[string]bool
	Config  map[string]map[string]any
}

// Load reads plugins.toml. A missing file is empty choices; a file with
// another schema or unknown fields is rejected so the defaults stand.
func Load(path string) (Choices, error) {
	out := Choices{Enabled: map[string]bool{}, Config: map[string]map[string]any{}}
	raw, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return out, nil
	}
	if err != nil {
		return out, err
	}
	var parsed file
	dec := toml.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&parsed); err != nil {
		return out, err
	}
	if parsed.Schema != 1 {
		return out, errors.New("plugins.toml 需要 schema = 1")
	}
	for _, row := range parsed.Plugins {
		if row.Enabled != nil {
			out.Enabled[row.ID] = *row.Enabled
		}
		if len(row.Config) > 0 {
			out.Config[row.ID] = row.Config
		}
	}
	return out, nil
}

func (c Choices) Encode() ([]byte, error) {
	ids := map[string]bool{}
	for id := range c.Enabled {
		ids[id] = true
	}
	for id := range c.Config {
		ids[id] = true
	}
	parsed := file{Schema: 1}
	for id := range ids {
		row := fileRow{ID: id, Config: c.Config[id]}
		if on, ok := c.Enabled[id]; ok {
			row.Enabled = &on
		}
		parsed.Plugins = append(parsed.Plugins, row)
	}
	sort.Slice(parsed.Plugins, func(i, j int) bool { return parsed.Plugins[i].ID < parsed.Plugins[j].ID })
	return toml.Marshal(parsed)
}
