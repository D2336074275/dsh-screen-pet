param(
  [int]$Ms = 400
)

$ErrorActionPreference = 'Stop'

Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;

namespace DshAudio {
  [ComImport, Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  public interface IMMDeviceEnumerator {
    [PreserveSig] int EnumAudioEndpoints(int dataFlow, int stateMask, out IntPtr devices);
    [PreserveSig] int GetDefaultAudioEndpoint(int dataFlow, int role, out IMMDevice device);
    [PreserveSig] int GetDevice(string id, out IMMDevice device);
    [PreserveSig] int RegisterEndpointNotificationCallback(IntPtr client);
    [PreserveSig] int UnregisterEndpointNotificationCallback(IntPtr client);
  }

  [ComImport, Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  public interface IMMDevice {
    [PreserveSig] int Activate(ref Guid iid, int clsCtx, IntPtr activationParams, [MarshalAs(UnmanagedType.IUnknown)] out object iface);
    [PreserveSig] int OpenPropertyStore(int access, out IntPtr store);
    [PreserveSig] int GetId(out IntPtr id);
    [PreserveSig] int GetState(out int state);
  }

  [ComImport, Guid("C02216F6-8C67-4B5B-9D00-D008E73E0064"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  public interface IAudioMeterInformation {
    [PreserveSig] int GetPeakValue(out float peak);
    [PreserveSig] int GetMeteringChannelCount(out int count);
    [PreserveSig] int GetChannelsPeakValues(int channelCount, [Out] float[] peaks);
    [PreserveSig] int QueryHardwareSupport(out int support);
  }

  public static class PeakMeter {
    public static float GetPeak() {
      Guid clsid = new Guid("BCDE0395-E52F-467C-8E3D-C4579291692E");
      Type t = Type.GetTypeFromCLSID(clsid);
      object enumeratorObj = Activator.CreateInstance(t);
      IMMDeviceEnumerator enumerator = (IMMDeviceEnumerator)enumeratorObj;
      IMMDevice device;
      int hr = enumerator.GetDefaultAudioEndpoint(0, 1, out device);
      if (hr != 0) return -1f;
      Guid iid = new Guid("C02216F6-8C67-4B5B-9D00-D008E73E0064");
      object ifaceObj;
      hr = device.Activate(ref iid, 23, IntPtr.Zero, out ifaceObj);
      if (hr != 0) return -2f;
      IAudioMeterInformation meter = (IAudioMeterInformation)ifaceObj;
      float peak = 0f;
      hr = meter.GetPeakValue(out peak);
      if (hr != 0) return -3f;
      return peak;
    }
  }
}
"@

<# 多次采样取最大值，避免刚好落在静音间隙 #>
$max = 0.0
for ($i = 0; $i -lt 12; $i++) {
  try {
    $p = [DshAudio.PeakMeter]::GetPeak()
    if ($p -gt $max) { $max = $p }
  } catch { }
  Start-Sleep -Milliseconds ([Math]::Max(30, [int]($Ms / 12)))
}
[Console]::Out.WriteLine([string]::Format([System.Globalization.CultureInfo]::InvariantCulture, 'PEAK={0:F5}', $max))
