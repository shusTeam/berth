// Package clipboard 提供写入系统剪贴板的最小能力，供桌面服务与同步模块共用。
package clipboard

import "errors"

var errEmpty = errors.New("剪贴板内容不能为空")

// Copy 把文本写入系统剪贴板。Windows 走系统剪贴板 API，macOS 走 pbcopy，其他平台返回不支持。
func Copy(text string) error {
	if text == "" {
		return errEmpty
	}
	return copyText(text)
}
