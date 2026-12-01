// Prints one JSON reading per line for Berth's sensors-lhm plugin.
// It reads sensors only and takes no input besides --interval <seconds>.
using System;
using System.Collections.Generic;
using System.IO;
using System.Text.Json;
using System.Threading;
using LibreHardwareMonitor.Hardware;

int interval = 5;
for (int i = 0; i + 1 < args.Length; i++)
    if (args[i] == "--interval" && int.TryParse(args[i + 1], out var parsed)) interval = Math.Clamp(parsed, 5, 60);

var computer = new Computer { IsCpuEnabled = true, IsGpuEnabled = true, IsMotherboardEnabled = true, IsControllerEnabled = true };
computer.Open();
var stdout = Console.OpenStandardOutput();

while (true)
{
    float? cpuTemp = null, gpuTemp = null, gpuLoad = null, fan = null;
    void Visit(IHardware hardware)
    {
        try
        {
            hardware.Update();
        }
        catch
        {
            return;
        }
        bool cpu = hardware.HardwareType == HardwareType.Cpu;
        bool gpu = hardware.HardwareType is HardwareType.GpuNvidia or HardwareType.GpuAmd or HardwareType.GpuIntel;
        foreach (var sensor in hardware.Sensors)
        {
            if (sensor.Value is not float value || !float.IsFinite(value)) continue;
            if (sensor.SensorType == SensorType.Temperature && cpu) cpuTemp = MathF.Max(cpuTemp ?? value, value);
            if (sensor.SensorType == SensorType.Temperature && gpu) gpuTemp = MathF.Max(gpuTemp ?? value, value);
            if (sensor.SensorType == SensorType.Load && gpu && sensor.Name.Contains("Core")) gpuLoad = value;
            if (sensor.SensorType == SensorType.Fan && value > 0) fan = MathF.Max(fan ?? value, value);
        }
        foreach (var sub in hardware.SubHardware) Visit(sub);
    }
    foreach (var hardware in computer.Hardware) Visit(hardware);

    var reading = new Dictionary<string, float?>
    {
        ["cpu_temp_c"] = cpuTemp, ["gpu_temp_c"] = gpuTemp, ["gpu_pct"] = gpuLoad, ["fan_rpm"] = fan,
        ["gpu_mem_used_mb"] = null, ["gpu_mem_total_mb"] = null,
    };
    try
    {
        JsonSerializer.Serialize(stdout, reading);
        stdout.WriteByte((byte)'\n');
        stdout.Flush();
    }
    catch (IOException) { break; } // Berth closed its end of the pipe.
    Thread.Sleep(TimeSpan.FromSeconds(interval));
}
computer.Close();
