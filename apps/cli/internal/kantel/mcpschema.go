package kantel

// What the MCP server's tools take: their schemas, and reading arguments that fit them.

import (
	"bytes"
	"encoding/json"
	"fmt"
	"math"
	"sort"
	"strings"
)

type property struct {
	name string
	// hidden leaves it out of tools/list, and still takes it, as a command's hidden flag.
	hidden               bool
	Type                 string   `json:"type"`
	Description          string   `json:"description"`
	Enum                 []string `json:"enum,omitempty"`
	Minimum              *int64   `json:"minimum,omitempty"`
	Maximum              *int64   `json:"maximum,omitempty"`
	AdditionalProperties *ofType  `json:"additionalProperties,omitempty"`
	Items                *ofType  `json:"items,omitempty"`
}

// ofType is what an object's or an array's values are.
type ofType struct {
	Type string `json:"type"`
}

// properties keep their order in tools/list.
type properties []property

func (ps properties) MarshalJSON() ([]byte, error) {
	var b bytes.Buffer
	b.WriteByte('{')
	for _, p := range ps {
		if p.hidden {
			continue
		}
		if b.Len() > 1 {
			b.WriteByte(',')
		}
		b.WriteString(jsonText(p.name))
		b.WriteByte(':')
		b.WriteString(jsonText(p))
	}
	b.WriteByte('}')
	return b.Bytes(), nil
}

func (ps properties) get(name string) *property {
	for i := range ps {
		if ps[i].name == name {
			return &ps[i]
		}
	}
	return nil
}

type inputSchema struct {
	Type                 string     `json:"type"`
	Properties           properties `json:"properties"`
	Required             []string   `json:"required,omitempty"`
	AdditionalProperties bool       `json:"additionalProperties"`
}

type toolArgs map[string]any

func intp(n int64) *int64 { return &n }
func boolp(b bool) *bool  { return &b }

func str(name, description string) property {
	return property{name: name, Type: "string", Description: description}
}

func enum(name, description string, values []string) property {
	return property{name: name, Type: "string", Description: description, Enum: values}
}

func integer(name, description string, min, max *int64) property {
	return property{name: name, Type: "integer", Description: description, Minimum: min, Maximum: max}
}

func number(name, description string) property {
	return property{name: name, Type: "number", Description: description}
}

func boolean(name, description string) property {
	return property{name: name, Type: "boolean", Description: description}
}

func stringsProp(name, description string) property {
	return property{name: name, Type: "object", Description: description, AdditionalProperties: &ofType{"string"}}
}

func listProp(name, description string) property {
	return property{name: name, Type: "array", Description: description, Items: &ofType{"string"}}
}

func schema(props properties, required ...string) inputSchema {
	return inputSchema{Type: "object", Properties: props, Required: required, AdditionalProperties: false}
}

// argumentError is a tool's argument that isn't what it needs.
type argumentError struct{ message string }

func (e *argumentError) Error() string { return e.message }

func (a toolArgs) text(name string) (string, error) {
	v, ok := a[name].(string)
	if !ok {
		return "", &argumentError{name + " is required"}
	}
	return v, nil
}

func (a toolArgs) optText(name string) *string {
	if v, ok := a[name].(string); ok {
		return &v
	}
	return nil
}

func (a toolArgs) optInt(name string) *int64 {
	n, ok := a[name].(json.Number)
	if !ok {
		return nil
	}
	if i, err := n.Int64(); err == nil {
		return &i
	}
	f, err := n.Float64()
	if err != nil {
		return nil
	}
	i := int64(f)
	return &i
}

func (a toolArgs) optNumber(name string) *float64 {
	n, ok := a[name].(json.Number)
	if !ok {
		return nil
	}
	f, err := n.Float64()
	if err != nil {
		return nil
	}
	return &f
}

func (a toolArgs) optBool(name string) *bool {
	if v, ok := a[name].(bool); ok {
		return &v
	}
	return nil
}

func (a toolArgs) isTrue(name string) bool {
	v := a.optBool(name)
	return v != nil && *v
}

func (a toolArgs) optChoice(name string, allowed []string) *string {
	v, ok := a[name].(string)
	if !ok || !has(allowed, v) {
		return nil
	}
	return &v
}

func (a toolArgs) optStrings(name string) map[string]string {
	v, ok := a[name].(map[string]any)
	if !ok {
		return nil
	}
	record := map[string]string{}
	for k, item := range v {
		if s, ok := item.(string); ok {
			record[k] = s
		}
	}
	return record
}

func (a toolArgs) optList(name string) []string {
	items, _ := a[name].([]any)
	var out []string
	for _, item := range items {
		if s, ok := item.(string); ok {
			out = append(out, s)
		}
	}
	return out
}

func check(name string, p *property, value any) string {
	switch p.Type {
	case "array":
		items, ok := value.([]any)
		if !ok {
			return name + " must be a list"
		}
		for _, item := range items {
			if _, ok := item.(string); !ok {
				return name + " must be a list of strings"
			}
		}
	case "string":
		s, ok := value.(string)
		if !ok {
			return name + " must be a string"
		}
		if p.Enum != nil && !has(p.Enum, s) {
			return name + " must be one of " + strings.Join(p.Enum, ", ")
		}
	case "integer":
		n, ok := value.(json.Number)
		if !ok {
			return name + " must be a whole number"
		}
		f, err := n.Float64()
		if err != nil || math.IsInf(f, 0) || f != math.Trunc(f) {
			return name + " must be a whole number"
		}
		if p.Minimum != nil && f < float64(*p.Minimum) {
			return fmt.Sprintf("%s must be at least %d", name, *p.Minimum)
		}
		if p.Maximum != nil && f > float64(*p.Maximum) {
			return fmt.Sprintf("%s must be at most %d", name, *p.Maximum)
		}
	case "number":
		n, ok := value.(json.Number)
		if !ok {
			return name + " must be a number"
		}
		if f, err := n.Float64(); err != nil || math.IsInf(f, 0) {
			return name + " must be a number"
		}
	case "boolean":
		if _, ok := value.(bool); !ok {
			return name + " must be true or false"
		}
	case "object":
		record, ok := value.(map[string]any)
		if !ok {
			return name + " must be an object"
		}
		if p.AdditionalProperties != nil {
			keys := make([]string, 0, len(record))
			for k := range record {
				keys = append(keys, k)
			}
			sort.Strings(keys)
			for _, k := range keys {
				if _, ok := record[k].(string); !ok {
					return name + "." + k + " must be a string"
				}
			}
		}
	}
	return ""
}

// validateArguments is why args don't fit s, or "" when they do.
func validateArguments(s inputSchema, args toolArgs) string {
	for _, name := range s.Required {
		if args[name] == nil {
			return name + " is required"
		}
	}
	names := make([]string, 0, len(args))
	for k := range args {
		names = append(names, k)
	}
	sort.Strings(names)
	for _, name := range names {
		p := s.Properties.get(name)
		if p == nil {
			return "there is no argument " + name
		}
		if args[name] == nil {
			continue
		}
		if problem := check(name, p, args[name]); problem != "" {
			return problem
		}
	}
	return ""
}
