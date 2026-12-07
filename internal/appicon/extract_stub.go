//go:build !windows && !(darwin && cgo)

package appicon

import "context"

// platformExtract 在无原生提取器的构建（Linux、CGO_ENABLED=0 的 darwin）上恒返回 ErrUnsupported，路由回 404。
func platformExtract(context.Context, string) ([]byte, error) { return nil, ErrUnsupported }
