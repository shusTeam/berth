# Third-Party Notices

Berth 组装并使用了以下明确开源许可的组件与规则思路：

1. **process-compose (v1.124.0)**
   - Source: https://github.com/f1bonacc1/process-compose
   - License: Apache License 2.0 (`third_party/process-compose/LICENSE`)
   - Modifications in Berth (`third_party/process-compose/src/command/`): Windows 进程停止改为优先尝试正常退出（`shutdown.command` 或 `CTRL_BREAK_EVENT`），等待超时后再结束受管进程组，不再直接无条件执行 `taskkill /T /F`。

2. **Wails v3 (v3.1.0)**
   - Source: https://github.com/wailsapp/wails
   - License: MIT License

3. **gopsutil v4**
   - Source: https://github.com/shirou/gopsutil
   - License: BSD-3-Clause License

4. **go-keyring**
   - Source: https://github.com/zalando/go-keyring
   - License: MIT License

5. **go-toml v2**
   - Source: https://github.com/pelletier/go-toml
   - License: MIT License

6. **kondo（仅参考构建产物识别目录模式，自写 TOML 规则数据，未嵌入其代码）**
   - Source: https://github.com/tbillington/kondo
   - License: MIT License

7. **golang.org/x/image**
   - Source: https://cs.opensource.google/go/x/image
   - License: BSD-3-Clause License

8. **Base UI (@base-ui/react 1.9.0)**
   - Source: https://github.com/mui/base-ui
   - License: MIT License

9. **LibreHardwareMonitorLib（仅 `native/sensors-lhm` 可选组件引用，不随主程序链接）**
   - Source: https://github.com/LibreHardwareMonitor/LibreHardwareMonitor
   - License: Mozilla Public License 2.0

10. **SMC 读取（`internal/sensors/smc_darwin.go`）**
    - 移植自 DevStop 的 `SMCReader.swift`，后者改编自 Burrow `SMC.swift`（copyright (c) 2026 Henry Zhang）
    - License: MIT License

11. **TrafficMonitor（仅参考任务栏挂载做法，未使用其代码）**
    - Source: https://github.com/zhongyang219/TrafficMonitor

12. **fastwalk (v1.0.14)**
    - Source: https://github.com/charlievieth/fastwalk
    - License: MIT License

13. **golang.org/x/crypto**
    - Source: https://cs.opensource.google/go/x/crypto
    - License: BSD-3-Clause License

14. **外部插件生态对接项目（仅在独立进程外调用官方二进制，未复制或静态链接其源码）**
    - **Winc**: https://github.com/DEEIX-AI/Winc (Apache License 2.0)
    - **Cardinal**: https://github.com/cardisoft/Cardinal (MIT License)
    - **goz**: https://github.com/mustafaahci/goz (MIT License)
