param(
  [string]$Proc = '',
  [int]$Ms = 400
)

$ErrorActionPreference = 'Stop'

Add-Type -TypeDefinition @"
using System;
using System.Diagnostics;
using System.Runtime.InteropServices;

namespace DshAudioProc {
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

  [ComImport, Guid("77AA99A0-1BD6-484F-8BC7-2C654C9A9B6F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  public interface IAudioSessionManager2 {
    [PreserveSig] int GetAudioSessionControl(IntPtr audioSessionGuid, int streamFlags, out IAudioSessionControl sessionControl);
    [PreserveSig] int GetSimpleAudioVolume(IntPtr audioSessionGuid, int streamFlags, out IntPtr audioVolume);
    [PreserveSig] int GetSessionEnumerator(out IAudioSessionEnumerator sessionEnum);
    [PreserveSig] int RegisterSessionNotification(IntPtr sessionNotification);
    [PreserveSig] int UnregisterSessionNotification(IntPtr sessionNotification);
    [PreserveSig] int RegisterDuckNotification(IntPtr sessionID, IntPtr duckNotification);
    [PreserveSig] int UnregisterDuckNotification(IntPtr duckNotification);
  }

  [ComImport, Guid("E2F5BB11-0570-40CA-ACDD-3AA01277DEE8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  public interface IAudioSessionEnumerator {
    [PreserveSig] int GetCount(out int sessionCount);
    [PreserveSig] int GetSession(int sessionIndex, out IAudioSessionControl session);
  }

  [ComImport, Guid("F4B1A599-7266-4319-A8CA-E70ACB11E8CD"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  public interface IAudioSessionControl {
    [PreserveSig] int GetState(out int retVal);
    [PreserveSig] int GetDisplayName(out IntPtr retVal);
    [PreserveSig] int SetDisplayName(IntPtr value, IntPtr eventContext);
    [PreserveSig] int GetIconPath(out IntPtr retVal);
    [PreserveSig] int SetIconPath(IntPtr value, IntPtr eventContext);
    [PreserveSig] int GetGroupingParam(out Guid retVal);
    [PreserveSig] int SetGroupingParam(ref Guid groupingParam, ref Guid eventContext);
    [PreserveSig] int RegisterAudioSessionNotification(IntPtr newNotifications);
    [PreserveSig] int UnregisterAudioSessionNotification(IntPtr newNotifications);
  }

  [ComImport, Guid("BFB7FF88-7239-4FC9-8FA2-07C950BE9C6D"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  public interface IAudioSessionControl2 {
    [PreserveSig] int GetState(out int retVal);
    [PreserveSig] int GetDisplayName(out IntPtr retVal);
    [PreserveSig] int SetDisplayName(IntPtr value, IntPtr eventContext);
    [PreserveSig] int GetIconPath(out IntPtr retVal);
    [PreserveSig] int SetIconPath(IntPtr value, IntPtr eventContext);
    [PreserveSig] int GetGroupingParam(out Guid retVal);
    [PreserveSig] int SetGroupingParam(ref Guid groupingParam, ref Guid eventContext);
    [PreserveSig] int RegisterAudioSessionNotification(IntPtr newNotifications);
    [PreserveSig] int UnregisterAudioSessionNotification(IntPtr newNotifications);
    [PreserveSig] int GetSessionIdentifier(out IntPtr retVal);
    [PreserveSig] int GetSessionInstanceIdentifier(out IntPtr retVal);
    [PreserveSig] int GetProcessId(out uint retVal);
    [PreserveSig] int IsSystemSoundsSession();
    [PreserveSig] int SetDuckingPreference(bool optOut);
  }

  [ComImport, Guid("C02216F6-8C67-4B5B-9D00-D008E73E0064"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  public interface IAudioMeterInformation {
    [PreserveSig] int GetPeakValue(out float peak);
    [PreserveSig] int GetMeteringChannelCount(out int count);
    [PreserveSig] int GetChannelsPeakValues(int channelCount, [Out] float[] peaks);
    [PreserveSig] int QueryHardwareSupport(out int support);
  }

  public static class ProcPeakMeter {
    public static float GetPeak(string procName) {
      string want = (procName ?? "").ToLowerInvariant();
      if (want.EndsWith(".exe")) want = want.Substring(0, want.Length - 4);
      if (want.Length == 0) return -1f;
      Guid clsid = new Guid("BCDE0395-E52F-467C-8E3D-C4579291692E");
      object enumeratorObj = Activator.CreateInstance(Type.GetTypeFromCLSID(clsid));
      IMMDeviceEnumerator enumerator = (IMMDeviceEnumerator)enumeratorObj;
      IMMDevice device;
      int hr = enumerator.GetDefaultAudioEndpoint(0, 1, out device);
      if (hr != 0) return -2f;
      Guid iidManager = new Guid("77AA99A0-1BD6-484F-8BC7-2C654C9A9B6F");
      object managerObj;
      hr = device.Activate(ref iidManager, 23, IntPtr.Zero, out managerObj);
      if (hr != 0) return -3f;
      IAudioSessionManager2 manager = (IAudioSessionManager2)managerObj;
      IAudioSessionEnumerator sessionEnum;
      hr = manager.GetSessionEnumerator(out sessionEnum);
      if (hr != 0 || sessionEnum == null) return -4f;
      int count = 0;
      hr = sessionEnum.GetCount(out count);
      if (hr != 0) return -5f;
      float max = 0f;
      for (int i = 0; i < count; i++) {
        IAudioSessionControl control;
        hr = sessionEnum.GetSession(i, out control);
        if (hr != 0 || control == null) continue;
        IAudioSessionControl2 control2;
        try { control2 = (IAudioSessionControl2)control; } catch { continue; }
        uint pid = 0;
        hr = control2.GetProcessId(out pid);
        if (hr != 0 || pid == 0) continue;
        string pname = "";
        try { pname = Process.GetProcessById((int)pid).ProcessName.ToLowerInvariant(); } catch { continue; }
        if (!pname.Equals(want) && !pname.Contains(want)) continue;
        IAudioMeterInformation meter;
        try { meter = (IAudioMeterInformation)control; } catch { continue; }
        float peak = 0f;
        hr = meter.GetPeakValue(out peak);
        if (hr == 0 && peak > max) max = peak;
      }
      return max;
    }
  }
}
"@

$max = 0.0
for ($i = 0; $i -lt 12; $i++) {
  try {
    $p = [DshAudioProc.ProcPeakMeter]::GetPeak($Proc)
    if ($p -gt $max) { $max = $p }
  } catch { }
  Start-Sleep -Milliseconds ([Math]::Max(30, [int]($Ms / 12)))
}
[Console]::Out.WriteLine([string]::Format([System.Globalization.CultureInfo]::InvariantCulture, 'PROC_PEAK={0:F5}', $max))
