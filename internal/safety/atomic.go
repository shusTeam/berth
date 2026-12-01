package safety

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"
)

const (
	ExitOK      = 0
	ExitPartial = 1
	ExitInvalid = 2
	ExitBlocked = 3
)

type CodedError struct {
	Code    int
	Reason  string
	Message string
	Err     error
}

func (e *CodedError) Error() string {
	if e.Err != nil {
		return fmt.Sprintf("%s: %v", e.Message, e.Err)
	}
	return e.Message
}

func (e *CodedError) Unwrap() error {
	return e.Err
}

func NewInvalidError(msg string) error {
	return &CodedError{Code: ExitInvalid, Reason: "invalid_input", Message: msg}
}

func NewBlockedError(reason, msg string) error {
	return &CodedError{Code: ExitBlocked, Reason: reason, Message: msg}
}

func NewPartialError(msg string) error {
	return &CodedError{Code: ExitPartial, Reason: "partial_failure", Message: msg}
}

func ExitCodeOf(err error) int {
	if err == nil {
		return ExitOK
	}
	var ce *CodedError
	if ok := asCodedError(err, &ce); ok {
		return ce.Code
	}
	return ExitInvalid
}

func asCodedError(err error, target **CodedError) bool {
	for err != nil {
		if ce, ok := err.(*CodedError); ok {
			*target = ce
			return true
		}
		u, ok := err.(interface{ Unwrap() error })
		if !ok {
			return false
		}
		err = u.Unwrap()
	}
	return false
}

func RandomHex(bytesLen int) (string, error) {
	buf := make([]byte, bytesLen)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	return hex.EncodeToString(buf), nil
}

func WriteFileAtomic(path string, content []byte, perm os.FileMode) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	rnd, err := RandomHex(8)
	if err != nil {
		return err
	}
	tmp := fmt.Sprintf("%s.%s.tmp", path, rnd)
	f, err := os.OpenFile(tmp, os.O_CREATE|os.O_EXCL|os.O_WRONLY, perm)
	if err != nil {
		return err
	}
	if _, err := f.Write(content); err != nil {
		_ = f.Close()
		_ = os.Remove(tmp)
		return err
	}
	if err := f.Sync(); err != nil {
		_ = f.Close()
		_ = os.Remove(tmp)
		return err
	}
	if err := f.Close(); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	var renameErr error
	maxAttempts := 1
	if runtime.GOOS == "windows" {
		maxAttempts = 6
	}
	for attempt := 0; attempt < maxAttempts; attempt++ {
		renameErr = os.Rename(tmp, path)
		if renameErr == nil {
			return nil
		}
		if runtime.GOOS != "windows" || !isTransientWindowsRenameErr(renameErr) {
			break
		}
		time.Sleep(time.Duration(5<<attempt) * time.Millisecond)
	}
	_ = os.Remove(tmp)
	return renameErr
}

func isTransientWindowsRenameErr(err error) bool {
	if err == nil {
		return false
	}
	if errors.Is(err, os.ErrPermission) {
		return true
	}
	low := strings.ToLower(err.Error())
	return strings.Contains(low, "access is denied") || strings.Contains(low, "used by another process")
}

func WriteJSONAtomic(path string, v any) error {
	raw, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		return err
	}
	return WriteFileAtomic(path, append(raw, '\n'), 0o600)
}

func ReadJSON(path string, out any) error {
	raw, err := os.ReadFile(path)
	if err != nil {
		return err
	}
	if len(raw) >= 3 && raw[0] == 0xEF && raw[1] == 0xBB && raw[2] == 0xBF {
		raw = raw[3:]
	}
	return json.Unmarshal(raw, out)
}

func DigestValue(v any) (string, error) {
	raw, err := json.Marshal(v)
	if err != nil {
		return "", err
	}
	sum := sha256.Sum256(raw)
	return hex.EncodeToString(sum[:]), nil
}
