package cli

import (
	"encoding/json"
	"io"

	"berth/internal/safety"
)

const schemaVersion = 1

func writeSchema(stdout io.Writer, args []string) int {
	if len(args) != 0 {
		return writeOut(stdout, safety.ExitInvalid, "", nil, "用法: berth schema [--json]")
	}
	return writeOut(stdout, safety.ExitOK, "", json.RawMessage(cliMethodSchema), "")
}
