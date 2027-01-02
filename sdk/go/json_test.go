package wharfie

import (
	"encoding/json"
	"math"
	"reflect"
	"strings"
	"testing"
	"time"
)

func nested(depth int) string {
	return strings.Repeat("[", depth) + "0" + strings.Repeat("]", depth)
}

// Go's own decoder accepts every one of these, except two values.
func TestDecodeRefuses(t *testing.T) {
	for name, raw := range map[string]string{
		"repeated-key":       `{"a":1,"a":1}`,
		"escaped-key":        `{"a":[{"b":1,"\u0062":1}]}`,
		"high-surrogate":     `"\ud83dx"`,
		"low-surrogate":      `"\ude00"`,
		"two-highs":          `"\ud83d\ud83d\ude00"`,
		"surrogate-key":      `{"\ud83d":1}`,
		"not-utf8":           "\"\xc3(\"",
		"depth":              nested(maxDepth + 1),
		"rounded":            "1.0000000000000001",
		"rounded-fraction":   "0.10000000000000001",
		"underflow":          "1e-400",
		"zero":               "-0",
		"zero-spelling":      "-0.000e+2",
		"unsafe-integer":     "9007199254740992",
		"unsafe-exponential": "1e20",
	} {
		t.Run(name, func(t *testing.T) {
			if err := json.Unmarshal([]byte(raw), new(any)); err != nil {
				t.Fatalf("encoding/json refuses it too: %v", err)
			}
			if tree, err := decode([]byte(raw)); err == nil {
				t.Errorf("decoded as %v", tree)
			}
		})
	}
	t.Run("two-values", func(t *testing.T) {
		if tree, err := decode([]byte("{}[]")); err == nil {
			t.Errorf("decoded as %v", tree)
		}
	})
}

func TestDecodeKeeps(t *testing.T) {
	zeros := strings.Repeat("0", 400)
	for raw, want := range map[string]string{
		"1.0": "1", "1e2": "100", "1.50": "1.5", "1.00e-1": "0.1", "0e2": "0", "0E99999": "0",
		"1e-6": "0.000001", "10e-8": "1e-7", "1.25e-10": "1.25e-10", "5e-324": "5e-324",
		"-9007199254740991.0": "-9007199254740991",
		// Both are 1, and neither needs a large double on the way.
		"1" + zeros + "e-400": "1", "0." + zeros + "1e401": "1",
		`"\ud83d\ude00\\ud83d"`: `"😀\\ud83d"`,
		nested(maxDepth):        nested(maxDepth),
		` {"b":[],"a":{}} `:     `{"a":{},"b":[]}`,
	} {
		tree, err := decode([]byte(raw))
		if err != nil {
			t.Errorf("%.40s: %v", raw, err)
		} else if got := string(canonical(nil, tree)); got != want {
			t.Errorf("%.40s: got %s, want %s", raw, got, want)
		}
	}
}

func TestCanonical(t *testing.T) {
	got, err := Marshal(map[string]any{
		"10": 1, "2": 2, "01": 3, "4294967294": 4, "4294967295": 5, "-1": 6,
		"\uE000": 7, "\U00010000": 8, "a\u2028": "<&>\u2028\u2029\x7f/\"\\\b\t\n\f\r\x00\x1f",
	})
	want := `{"2":2,"10":1,"4294967294":4,"-1":6,"01":3,"4294967295":5,"a` + "\u2028" +
		`":"<&>` + "\u2028\u2029\x7f" + `/\"\\\b\t\n\f\r\u0000\u001f","` +
		"\U00010000" + `":8,"` + "\uE000" + `":7}`
	if err != nil || string(got) != want {
		t.Errorf("got %s, %v\nwant %s", got, err, want)
	}
}

func TestMarshalRefuses(t *testing.T) {
	for name, value := range map[string]any{
		"not-utf8":       "\xff",
		"not-utf8-key":   map[string]int{"\xff": 1},
		"unsafe-integer": int64(maxInteger + 1),
		"negative-zero":  math.Copysign(0, -1),
		"repeated-key":   json.RawMessage(`{"a":1,"a":2}`),
	} {
		t.Run(name, func(t *testing.T) {
			if _, err := json.Marshal(value); err != nil {
				t.Fatalf("encoding/json refuses it too: %v", err)
			}
			if got, err := Marshal(value); err == nil {
				t.Errorf("marshalled as %s", got)
			}
		})
	}
}

func TestMarshalKeeps(t *testing.T) {
	// The first is a real U+FFFD, and the second is six ASCII characters.
	for value, want := range map[any]string{
		"\uFFFD": "\"\uFFFD\"", `\ufffd`: `"\\ufffd"`, float32(0.1): "0.1", uint8(7): "7",
	} {
		if got, err := Marshal(value); err != nil || string(got) != want {
			t.Errorf("%v: got %s, %v, want %s", value, got, err, want)
		}
	}
}

type inner struct {
	Deep int `json:"deep"`
}

type outer struct {
	inner
	*Shared
	Name    string           `json:"name"`
	Plain   int              // no tag
	Part    inner            `json:"part"`
	Parts   []inner          `json:"parts"`
	Table   map[string]inner `json:"table"`
	Pair    [2]int           `json:"pair"`
	Small   float32          `json:"small"`
	Maybe   *int             `json:"maybe"`
	Any     any              `json:"any"`
	When    time.Time        `json:"when"`
	Numbers map[int]string   `json:"numbers"`
	Hidden  int              `json:"-"`
}

// Shared is embedded through a pointer.
type Shared struct {
	Both string `json:"both"`
}

func TestUnmarshalRefuses(t *testing.T) {
	for name, raw := range map[string]string{
		"case":          `{"Name":"x"}`,
		"case-untagged": `{"plain":1}`,
		"case-nested":   `{"part":{"Deep":1}}`,
		"case-list":     `{"parts":[{"Deep":1}]}`,
		"case-map":      `{"table":{"x":{"Deep":1}}}`,
		"case-embedded": `{"Deep":1}`,
		"unknown":       `{"other":1}`,
		"ignored":       `{"Hidden":1}`,
		"null-string":   `{"name":null}`,
		"null-struct":   `{"part":null}`,
		"short-array":   `{"pair":[1]}`,
		"long-array":    `{"pair":[1,2,3]}`,
		"float32":       `{"small":16777217}`,
		"integer-key":   `{"numbers":{"07":"x"}}`,
	} {
		t.Run(name, func(t *testing.T) {
			if err := json.Unmarshal([]byte(raw), new(outer)); err != nil {
				t.Fatalf("encoding/json refuses it too: %v", err)
			}
			value := outer{}
			if err := Unmarshal([]byte(raw), &value); err == nil {
				t.Errorf("unmarshalled as %+v", value)
			}
		})
	}
}

// encoding/json drops a value if two embedded structs have a field for it.
func TestUnmarshalRefusesAmbiguousFields(t *testing.T) {
	type left struct{ Same int }
	type right struct{ Same int }
	var value struct {
		left
		right
	}
	raw := []byte(`{"Same":1}`)
	if err := json.Unmarshal(raw, &value); err != nil {
		t.Fatalf("encoding/json refuses it too: %v", err)
	}
	if err := Unmarshal(raw, &value); err == nil {
		t.Error("the value was dropped")
	}
}

func TestUnmarshalKeeps(t *testing.T) {
	raw := `{"deep":1,"both":"b","name":"n","Plain":1e1,"part":{"deep":2},"parts":[{"deep":3}],
		"table":{"X":{"deep":4}},"pair":[5.0,6],"small":0.1,"maybe":null,"any":{"Deep":[null]},
		"when":"2027-01-02T03:04:05Z","numbers":{"-7":"x","0":"y"}}`
	want := outer{
		inner: inner{1}, Shared: &Shared{"b"}, Name: "n", Plain: 10, Part: inner{2},
		Parts: []inner{{3}}, Table: map[string]inner{"X": {4}}, Pair: [2]int{5, 6}, Small: 0.1,
		Any:     map[string]any{"Deep": []any{nil}},
		When:    time.Date(2027, 1, 2, 3, 4, 5, 0, time.UTC),
		Numbers: map[int]string{-7: "x", 0: "y"},
	}
	got := outer{}
	if err := Unmarshal([]byte(raw), &got); err != nil || !reflect.DeepEqual(got, want) {
		t.Errorf("got %+v, %v\nwant %+v", got, err, want)
	}
	if err := Unmarshal([]byte("1"), got); err == nil {
		t.Error("unmarshalled into a value that isn't a pointer")
	}
}
