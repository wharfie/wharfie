// Small independent codec for the external process fixture.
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

func token(d *json.Decoder) any {
	v, err := d.Token()
	check(err == nil)
	return v
}

func readValue(d *json.Decoder, depth int) any {
	v := token(d)
	switch t := v.(type) {
	case json.Delim:
		check(depth > 0)
		if t == '[' {
			values := []any{}
			for d.More() {
				values = append(values, readValue(d, depth-1))
			}
			check(token(d) == json.Delim(']'))
			return values
		}
		check(t == '{')
		values := object{}
		for d.More() {
			key, ok := token(d).(string)
			_, duplicate := values[key]
			check(ok && !duplicate)
			values[key] = readValue(d, depth-1)
		}
		check(token(d) == json.Delim('}'))
		return values
	case json.Number:
		n, err := t.Float64()
		check(err == nil && math.Abs(n) < 1<<53 && !(n == 0 && math.Signbit(n)))
		a, ok := new(big.Rat).SetString(string(t))
		b, valid := new(big.Rat).SetString(strconv.FormatFloat(n, 'g', -1, 64))
		check(ok && valid && a.Cmp(b) == 0)
		return n
	}
	return v
}

func parse(data []byte) object {
	check(unicodeOK(data))
	d := json.NewDecoder(bytes.NewReader(data))
	d.UseNumber()
	value, ok := readValue(d, 128).(object)
	_, end := d.Token()
	check(ok && end == io.EOF)
	return value
}

func checkDepth(input any, remaining int) {
	switch v := input.(type) {
	case []any:
		check(remaining > 0)
		for _, item := range v {
			checkDepth(item, remaining-1)
		}
	case object:
		check(remaining > 0)
		for _, item := range v {
			checkDepth(item, remaining-1)
		}
	}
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
