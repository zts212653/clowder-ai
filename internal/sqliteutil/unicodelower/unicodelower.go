// Package unicodelower registers SQLite's "unicode_lower" deterministic scalar
// function on modernc.org/sqlite. It lives in a subpackage of sqliteutil so
// lightweight callers (such as clowder-desktop) can keep importing sqliteutil
// without linking the SQLite driver.
package unicodelower

import (
	"database/sql/driver"
	"strings"

	sqlite "modernc.org/sqlite"
)

func init() {
	_ = sqlite.RegisterDeterministicScalarFunction("unicode_lower", 1, func(_ *sqlite.FunctionContext, args []driver.Value) (driver.Value, error) {
		switch s := args[0].(type) {
		case string:
			return strings.ToLower(s), nil
		case []byte:
			return strings.ToLower(string(s)), nil
		default:
			return args[0], nil
		}
	})
}
