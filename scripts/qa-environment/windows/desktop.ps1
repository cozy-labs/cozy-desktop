# Run by C:\qa\mcp.cmd in the desktop session (configure.ps1 writes it): the screen at 1440x900 (QEMU's VGA offers it
# through its EDID, Windows does not pick it alone), then Twake Desktop started when it does not run.
param([int]$Width = 1440, [int]$Height = 900)
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class QaDisplay {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Ansi)]
  public struct DEVMODE {
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string dmDeviceName;
    public short dmSpecVersion, dmDriverVersion, dmSize, dmDriverExtra; public int dmFields;
    public int dmPositionX, dmPositionY, dmDisplayOrientation, dmDisplayFixedOutput;
    public short dmColor, dmDuplex, dmYResolution, dmTTOption, dmCollate;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string dmFormName;
    public short dmLogPixels; public int dmBitsPerPel, dmPelsWidth, dmPelsHeight, dmDisplayFlags, dmDisplayFrequency;
    public int dmICMMethod, dmICMIntent, dmMediaType, dmDitherType, dmReserved1, dmReserved2, dmPanningWidth, dmPanningHeight;
  }
  [DllImport("user32.dll")] public static extern bool EnumDisplaySettings(string name, int mode, ref DEVMODE dm);
  [DllImport("user32.dll")] public static extern int ChangeDisplaySettings(ref DEVMODE dm, int flags);
  public static int Set(int w, int h) {
    DEVMODE dm = new DEVMODE(); dm.dmSize = (short)Marshal.SizeOf(typeof(DEVMODE));
    if (!EnumDisplaySettings(null, -1, ref dm)) return -99;
    dm.dmPelsWidth = w; dm.dmPelsHeight = h; dm.dmFields = 0x80000 | 0x100000;
    return ChangeDisplaySettings(ref dm, 1);  // CDS_UPDATEREGISTRY: kept
  }
}
"@
"resolution ${Width}x${Height}: " + [QaDisplay]::Set($Width, $Height) | Out-File -Append C:\qa\desktop.log
if (-not (Get-Process "Twake Desktop" -ErrorAction SilentlyContinue)) {
  Start-Process "C:\qa\twake-desktop\Twake Desktop.exe" -WorkingDirectory C:\qa\twake-desktop
  "Twake Desktop started" | Out-File -Append C:\qa\desktop.log
}
