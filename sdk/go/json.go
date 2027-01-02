package wharfie

import (
	"bytes"
	"encoding"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"reflect"
	"slices"
	"strconv"
	"strings"
	"unicode/utf16"
	"unicode/utf8"
)

const (
	maxBytes   = 1 << 20   // one document or frame body
	maxDepth   = 128       // one document
	maxNesting = 64        // one value that an author wrote
	maxInteger = 1<<53 - 1 // JavaScript's Number.MAX_SAFE_INTEGER
)

// Marshal returns the canonical JSON of any value that [json.Marshal] accepts. It refuses what
// another language could read differently: NaN, -0, integers beyond 2^53 - 1, strings that aren't
// UTF-8, repeated keys and more than 128 levels.
func Marshal(value any) ([]byte, error) {
	tree, err := normalize(value)
	if err != nil {
		return nil, err
	}
	return canonical(nil, tree), nil
}

// Unmarshal is [json.Unmarshal] for portable JSON. It also refuses:
//
//   - repeated and unknown keys, and keys that match a field only if you ignore case;
//   - numbers that would change, half of a surrogate pair and other text that Go would repair;
//   - null for a type that has no nil, and an array of another length than the Go array.
//
// A missing key leaves its field alone. Use a pointer to tell that from a zero.
func Unmarshal(data []byte, into any) error {
	tree, err := decode(data)
	if err != nil {
		return err
	}
	return convert(tree, into)
}

// A tree is a checked JSON value: nil, bool, float64, string, []any or map[string]any.

// decode returns the tree of one strict JSON value. encoding/json alone repairs text, rounds
// numbers and keeps the last of two equal keys.
func decode(data []byte) (any, error) {
	if !utf8.Valid(data) || !json.Valid(data) {
		return nil, errors.New("expected one JSON value in UTF-8")
	}
	if half, _ := escapes(data); half {
		return nil, errors.New("a string has half of a surrogate pair")
	}
	tokens := json.NewDecoder(bytes.NewReader(data))
	tokens.UseNumber()
	return build(tokens, maxDepth)
}

// normalize returns the tree of a Go value.
func normalize(value any) (any, error) {
	data, err := json.Marshal(value)
	if err != nil {
		return nil, err
	}
	// json.Marshal writes this escape only for bytes that aren't UTF-8. A json.RawMessage can spell
	// U+FFFD the same way, and is refused too.
	if _, replaced := escapes(data); replaced {
		return nil, errors.New("a string isn't UTF-8")
	}
	return decode(data)
}

// escapes looks through valid JSON for half of a surrogate pair and for an escaped U+FFFD.
func escapes(data []byte) (half, replaced bool) {
	high := false
	for i := 0; i < len(data); i++ {
		var unit uint64
		if data[i] == '\\' {
			i++
			if data[i] == 'u' {
				unit, _ = strconv.ParseUint(string(data[i+1:i+5]), 16, 16)
				i += 4
			}
		}
		low := 0xDC00 <= unit && unit <= 0xDFFF
		half = half || high != low
		high = 0xD800 <= unit && unit <= 0xDBFF
		replaced = replaced || unit == utf8.RuneError
	}
	return half, replaced
}

func build(tokens *json.Decoder, depth int) (any, error) {
	token, err := tokens.Token()
	if err != nil {
		return nil, err
	}
	if spelling, ok := token.(json.Number); ok {
		return number(spelling.String())
	}
	open, ok := token.(json.Delim)
	if !ok {
		return token, nil
	}
	if depth == 0 {
		return nil, errors.New("a value is nested too deeply")
	}
	list, object := []any{}, map[string]any{}
	for tokens.More() {
		key := ""
		if open == '{' {
			token, err := tokens.Token()
			if err != nil {
				return nil, err
			}
			key, _ = token.(string)
			if _, repeated := object[key]; repeated {
				return nil, fmt.Errorf("key %q is repeated", key)
			}
		}
		value, err := build(tokens, depth-1)
		if err != nil {
			return nil, err
		}
		if open == '{' {
			object[key] = value
		} else {
			list = append(list, value)
		}
	}
	if _, err := tokens.Token(); err != nil {
		return nil, err
	}
	if open == '{' {
		return object, nil
	}
	return list, nil
}

// number reads a JSON number only if a double's shortest spelling is the same decimal.
func number(spelling string) (float64, error) {
	digits, exponent, err := decimal(spelling)
	if err != nil {
		return 0, err
	}
	negative := spelling[0] == '-'
	if digits == "" {
		if negative {
			return 0, errors.New("a number is -0")
		}
		return 0, nil
	}
	value, err := strconv.ParseFloat("0."+digits+"e"+strconv.Itoa(exponent), 64)
	if err != nil {
		return 0, errors.New("a number is too large")
	}
	shortest, power, _ := decimal(strconv.FormatFloat(value, 'e', -1, 64))
	if digits != shortest || exponent != power {
		return 0, errors.New("a number would be rounded")
	}
	if value > maxInteger {
		return 0, errors.New("an integer is beyond 2^53 - 1")
	}
	if negative {
		value = -value
	}
	return value, nil
}

// decimal returns the d and e of a number's magnitude, 0.d × 10^e, without the zeros around d. Zero
// has no digits.
func decimal(spelling string) (digits string, exponent int, err error) {
	mantissa, power, scaled := strings.Cut(strings.ToLower(strings.TrimPrefix(spelling, "-")), "e")
	whole, fraction, _ := strings.Cut(mantissa, ".")
	digits = strings.TrimLeft(whole+fraction, "0")
	if digits == "" {
		return "", 0, nil
	}
	if scaled {
		if exponent, err = strconv.Atoi(power); err != nil {
			return "", 0, errors.New("an exponent is too large")
		}
	}
	return strings.TrimRight(digits, "0"), exponent + len(digits) - len(fraction), nil
}

func within(tree any, depth int) bool {
	switch tree := tree.(type) {
	case []any:
		return depth > 0 && !slices.ContainsFunc(tree, func(value any) bool {
			return !within(value, depth-1)
		})
	case map[string]any:
		for _, value := range tree {
			if !within(value, depth-1) {
				return false
			}
		}
		return depth > 0
	}
	return true
}

// canonical appends the contract's one spelling of a tree.
func canonical(out []byte, tree any) []byte {
	switch tree := tree.(type) {
	case nil:
		return append(out, "null"...)
	case bool:
		return strconv.AppendBool(out, tree)
	case string:
		return quote(out, tree)
	case float64:
		if size := math.Abs(tree); size != 0 && size < 1e-6 {
			// Go pads an exponent to two digits.
			spelling := strconv.FormatFloat(tree, 'e', -1, 64)
			return append(out, strings.Replace(spelling, "e-0", "e-", 1)...)
		}
		return strconv.AppendFloat(out, tree, 'f', -1, 64)
	case []any:
		out = append(out, '[')
		for i, value := range tree {
			if i > 0 {
				out = append(out, ',')
			}
			out = canonical(out, value)
		}
		return append(out, ']')
	case map[string]any:
		out = append(out, '{')
		for i, key := range order(tree) {
			if i > 0 {
				out = append(out, ',')
			}
			out = append(quote(out, key), ':')
			out = canonical(out, tree[key])
		}
		return append(out, '}')
	}
	panic(fmt.Sprintf("%T isn't part of a JSON tree", tree))
}

// order sorts keys as JavaScript does: array indexes by value, then the rest by UTF-16 code unit.
func order(object map[string]any) []string {
	type place struct {
		key   string
		index uint64
		units []uint16
	}
	places := make([]place, 0, len(object))
	for key := range object {
		index, err := strconv.ParseUint(key, 10, 32)
		if err != nil || strconv.FormatUint(index, 10) != key {
			index = math.MaxUint32
		}
		places = append(places, place{key, index, utf16.Encode([]rune(key))})
	}
	slices.SortFunc(places, func(a, b place) int {
		if a.index != b.index {
			return int(int64(a.index) - int64(b.index))
		}
		return slices.Compare(a.units, b.units)
	})
	keys := make([]string, len(places))
	for i, place := range places {
		keys[i] = place.key
	}
	return keys
}

// quote escapes only what ECMAScript does. json.Marshal also escapes HTML, U+2028 and U+2029.
func quote(out []byte, text string) []byte {
	out = append(out, '"')
	for i := range len(text) {
		b := text[i]
		short := strings.IndexByte("\b\t\n\f\r", b)
		switch {
		case b == '"' || b == '\\':
			out = append(out, '\\', b)
		case short >= 0:
			out = append(out, '\\', "btnfr"[short])
		case b < ' ':
			out = fmt.Appendf(out, `\u%04x`, b)
		default:
			out = append(out, b)
		}
	}
	return append(out, '"')
}

// encodeFrame returns a tree behind its four-byte length, or nil if it is too large.
func encodeFrame(tree any) []byte {
	out := canonical(make([]byte, 4), tree)
	size := len(out) - 4
	if size > maxBytes {
		return nil
	}
	binary.BigEndian.PutUint32(out, uint32(size))
	return out
}

// frameBody returns the body of the first frame once all of it has arrived. An excessive length fails
// at once.
func frameBody(data []byte) ([]byte, error) {
	if len(data) < 4 {
		return nil, nil
	}
	size := binary.BigEndian.Uint32(data)
	if size > maxBytes {
		return nil, errors.New("a frame exceeds 1 MiB")
	}
	if len(data)-4 < int(size) {
		return nil, nil
	}
	return data[4 : 4+size], nil
}

// convert fills a Go value from a tree.
func convert(tree, into any) error {
	if target := reflect.TypeOf(into); target != nil && target.Kind() == reflect.Pointer {
		if err := fits(tree, target.Elem()); err != nil {
			return err
		}
	}
	decoder := json.NewDecoder(bytes.NewReader(canonical(nil, tree)))
	decoder.DisallowUnknownFields()
	return decoder.Decode(into)
}

var (
	jsonUnmarshaler = reflect.TypeFor[json.Unmarshaler]()
	textUnmarshaler = reflect.TypeFor[encoding.TextUnmarshaler]()
)

// fits refuses what encoding/json would drop or change without an error. It leaves every other mismatch
// to encoding/json.
func fits(tree any, t reflect.Type) error {
	if t.Kind() == reflect.Pointer {
		if tree == nil {
			return nil
		}
		return fits(tree, t.Elem())
	}
	if p := reflect.PointerTo(t); p.Implements(jsonUnmarshaler) || p.Implements(textUnmarshaler) {
		return nil
	}
	kind := t.Kind()
	switch tree := tree.(type) {
	case nil:
		if kind != reflect.Interface && kind != reflect.Map && kind != reflect.Slice {
			return fmt.Errorf("null doesn't fit %s", t)
		}
	case float64:
		if kind == reflect.Float32 {
			short, _ := strconv.ParseFloat(strconv.FormatFloat(tree, 'g', -1, 32), 64)
			if short != tree {
				return fmt.Errorf("a number would be rounded to fit %s", t)
			}
		}
	case []any:
		if kind == reflect.Array && len(tree) != t.Len() {
			return fmt.Errorf("an array of %d values doesn't fit %s", len(tree), t)
		}
		if kind == reflect.Array || kind == reflect.Slice {
			for _, value := range tree {
				if err := fits(value, t.Elem()); err != nil {
					return err
				}
			}
		}
	case map[string]any:
		if kind != reflect.Map && kind != reflect.Struct {
			return nil
		}
		var fields map[string]reflect.Type
		if kind == reflect.Struct {
			fields = fieldsOf(t)
		}
		for key, value := range tree {
			member, known := fields[key]
			if kind == reflect.Map {
				member, known = t.Elem(), plainKey(key, t.Key())
			}
			if !known {
				return fmt.Errorf("key %q doesn't fit %s", key, t)
			}
			if err := fits(value, member); err != nil {
				return fmt.Errorf("%s: %w", key, err)
			}
		}
	}
	return nil
}

// plainKey refuses the other spellings of an integer key. Go reads both "7" and "07" as 7, and would
// keep only one of their values.
func plainKey(key string, t reflect.Type) bool {
	if t.Kind() == reflect.String || reflect.PointerTo(t).Implements(textUnmarshaler) {
		return true
	}
	digits := strings.TrimPrefix(key, "-")
	return key == "0" || digits != "" && '1' <= digits[0] && digits[0] <= '9'
}

// fieldsOf returns a struct's exact JSON names, outermost first like encoding/json.
func fieldsOf(t reflect.Type) map[string]reflect.Type {
	fields := map[string]reflect.Type{}
	seen := map[reflect.Type]bool{}
	for level := []reflect.Type{t}; len(level) > 0; {
		var embedded []reflect.Type
		for _, t := range level {
			if seen[t] {
				continue
			}
			seen[t] = true
			for i := range t.NumField() {
				field := t.Field(i)
				tag := field.Tag.Get("json")
				name, _, _ := strings.Cut(tag, ",")
				inner := field.Type
				if inner.Kind() == reflect.Pointer {
					inner = inner.Elem()
				}
				if tag == "-" {
					continue
				}
				if field.Anonymous && name == "" && inner.Kind() == reflect.Struct {
					embedded = append(embedded, inner)
					continue
				}
				if name == "" {
					name = field.Name
				}
				if _, taken := fields[name]; !taken && field.IsExported() {
					fields[name] = field.Type
				}
			}
		}
		level = embedded
	}
	return fields
}
