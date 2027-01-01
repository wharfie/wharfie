// Strict input codec for both external fixtures, independent of the judge.
package main

import (
	"bytes"
	"encoding/json"
	"io"
	"math"
	"math/big"
	"slices"
	"strconv"
	"strings"
	"unicode/utf16"
	"unicode/utf8"
)

type object = map[string]any

func encode(value any) []byte {
	data, err := json.Marshal(value)
	check(err == nil)
	return data
}

// encoding/json alone repairs malformed Unicode and drops duplicate keys.
func unicodeOK(data []byte) bool {
	if !utf8.Valid(data) {
		return false
	}
	for i := 0; i < len(data); i++ {
		if data[i] != '\\' {
			continue
		}
		i++
		if i+4 >= len(data) || data[i] != 'u' {
			continue // the JSON decoder checks escape syntax
		}
		code, _ := strconv.ParseUint(string(data[i+1:i+5]), 16, 16)
		i += 4
		if 0xd800 <= code && code <= 0xdfff {
			if code >= 0xdc00 || i+6 >= len(data) || string(data[i+1:i+3]) != `\u` {
				return false
			}
			low, _ := strconv.ParseUint(string(data[i+3:i+7]), 16, 16)
			if low < 0xdc00 || low > 0xdfff {
				return false
			}
			i += 6
		}
	}
	return true
}

// The caller decides whether a bad frame is an unregistered start or a
// protocol failure for an existing attempt. Never exit from the decoder.
func readValue(d *json.Decoder, depth int) (any, bool) {
	v, err := d.Token()
	if err != nil {
		return nil, false
	}
	switch t := v.(type) {
	case json.Delim:
		if depth == 0 {
			return nil, false
		}
		if t == '[' {
			values := []any{}
			for d.More() {
				item, ok := readValue(d, depth-1)
				if !ok {
					return nil, false
				}
				values = append(values, item)
			}
			end, err := d.Token()
			return values, err == nil && end == json.Delim(']')
		}
		if t != '{' {
			return nil, false
		}
		values := object{}
		for d.More() {
			token, err := d.Token()
			key, ok := token.(string)
			_, duplicate := values[key]
			if err != nil || !ok || duplicate {
				return nil, false
			}
			item, ok := readValue(d, depth-1)
			if !ok {
				return nil, false
			}
			values[key] = item
		}
		end, err := d.Token()
		return values, err == nil && end == json.Delim('}')
	case json.Number:
		n, err := t.Float64()
		if err != nil || math.Abs(n) >= 1<<53 || (n == 0 && math.Signbit(n)) {
			return nil, false
		}
		a, ok := new(big.Rat).SetString(string(t))
		b, valid := new(big.Rat).SetString(strconv.FormatFloat(n, 'g', -1, 64))
		return n, ok && valid && a.Cmp(b) == 0
	}
	return v, true
}

func parse(data []byte) object {
	if !unicodeOK(data) {
		return nil
	}
	d := json.NewDecoder(bytes.NewReader(data))
	d.UseNumber()
	body, valid := readValue(d, 128)
	value, ok := body.(object)
	_, end := d.Token()
	if !valid || !ok || end != io.EOF {
		return nil
	}
	return value
}

func withinDepth(input any, remaining int) bool {
	switch v := input.(type) {
	case []any:
		if remaining == 0 {
			return false
		}
		for _, item := range v {
			if !withinDepth(item, remaining-1) {
				return false
			}
		}
	case object:
		if remaining == 0 {
			return false
		}
		for _, item := range v {
			if !withinDepth(item, remaining-1) {
				return false
			}
		}
	}
	return true
}

func index(key string) uint64 {
	n, err := strconv.ParseUint(key, 10, 32)
	if err == nil && strconv.FormatUint(n, 10) == key {
		return n
	}
	return 0xffffffff
}

func canonical(value any) string {
	parts := []string{}
	switch v := value.(type) {
	case string:
		var b strings.Builder
		b.WriteByte('"')
		for _, r := range v {
			if r < 32 || r == '\\' || r == '"' {
				escaped := encode(string(r))
				b.Write(escaped[1 : len(escaped)-1])
			} else {
				b.WriteRune(r)
			}
		}
		b.WriteByte('"')
		return b.String()
	case []any:
		for _, item := range v {
			parts = append(parts, canonical(item))
		}
		return "[" + strings.Join(parts, ",") + "]"
	case object:
		keys := []string{}
		for key := range v {
			keys = append(keys, key)
		}
		slices.SortFunc(keys, func(a, b string) int {
			if index(a) != index(b) {
				return int(index(a)) - int(index(b))
			}
			return slices.Compare(utf16.Encode([]rune(a)), utf16.Encode([]rune(b)))
		})
		for _, key := range keys {
			parts = append(parts, canonical(key)+":"+canonical(v[key]))
		}
		return "{" + strings.Join(parts, ",") + "}"
	}
	return string(encode(value))
}
