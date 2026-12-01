//go:build !windows && !darwin

package clipboard

import "errors"

func copyText(string) error {
	return errors.New("当前平台不支持写入系统剪贴板")
}
