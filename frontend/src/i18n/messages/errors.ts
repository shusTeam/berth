export const zh = {
  "err.unknown": "未知错误",
  "err.cmdMissing": "找不到 {cmd} 命令，请先安装并确认已加入 PATH",
  "err.connRefused": "目标拒绝连接，请确认服务或主机已启动、端口正确",
  "err.timeout": "操作超时，请检查网络或主机状态后重试",
  "err.networkUnreachable": "网络连接中断或主机不可达，请检查网络后重试",
  "err.permissionDenied": "权限不足，请确认当前用户有权访问该文件或资源",
  "err.canceled": "操作已取消",
  "err.withLead": "{lead}：{hint}",
  "err.jsonParse": "响应数据解析失败，请重试；仍失败时请更新 Berth",
  "err.daemonConn": "本机守护进程连接异常：{raw}",
  "err.actionFailed": "操作失败：{raw}",
  "err.noDesktopContainer": "当前不在 Berth 桌面容器内，无法连接本机守护服务",
} as const;

export const en: Record<keyof typeof zh, string> = {
  "err.unknown": "Unknown error",
  "err.cmdMissing": "Command \"{cmd}\" not found. Install it and ensure it is in PATH.",
  "err.connRefused": "Connection refused. Ensure the service or host is running on the right port.",
  "err.timeout": "Operation timed out. Check network or host status and try again.",
  "err.networkUnreachable": "Network disconnected or host unreachable. Check network connectivity and retry.",
  "err.permissionDenied": "Permission denied. Verify the current user has access to this file or resource.",
  "err.canceled": "Operation canceled",
  "err.withLead": "{lead}: {hint}",
  "err.jsonParse": "Failed to parse response data. Please retry or update Berth.",
  "err.daemonConn": "Local daemon connection error: {raw}",
  "err.actionFailed": "Operation failed: {raw}",
  "err.noDesktopContainer": "Not running inside the Berth desktop container; cannot reach the local daemon.",
};
