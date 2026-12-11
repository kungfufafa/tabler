# Harness: window list, screenshot, screen recording (real-time frames piped to ffmpeg VP8; no synthetic video).
Add-Type -AssemblyName System.Drawing, System.Windows.Forms
Add-Type @"
using System; using System.Text; using System.Runtime.InteropServices; using System.Collections.Generic;
public static class W {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc p, IntPtr l);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern IntPtr GetWindow(IntPtr h, uint cmd);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern uint GetDpiForWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr h, int i);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L,T,R,B; }
  public static List<string> List() {
    var o = new List<string>();
    EnumWindows((h,l)=>{ if(!IsWindowVisible(h)) return true;
      var t=new StringBuilder(256); GetWindowText(h,t,256); if(t.Length==0) return true;
      var c=new StringBuilder(128); GetClassName(h,c,128); uint pid; GetWindowThreadProcessId(h,out pid);
      RECT r; GetWindowRect(h,out r); IntPtr ow=GetWindow(h,4);
      o.Add(string.Format("{0}|{1}|{2}|pid={3}|owner={4}|rect={5},{6},{7},{8}|dpi={9}|fg={10}", h.ToInt64(), c, t, pid, ow.ToInt64(), r.L,r.T,r.R-r.L,r.B-r.T, GetDpiForWindow(h), h==GetForegroundWindow()));
      return true;},IntPtr.Zero);
    return o; }
}
"@
[void][W]::SetProcessDPIAware()
function Get-Wins($names) { [W]::List() | ? { $n=$_; (-not $names) -or ($names | ? { $n -match $_ }) } }
function Snap($path,[int[]]$rect) {
  if(-not $rect){ $b=[System.Windows.Forms.SystemInformation]::VirtualScreen; $rect=@($b.X,$b.Y,$b.Width,$b.Height) }
  $bmp=New-Object System.Drawing.Bitmap $rect[2],$rect[3]; $g=[System.Drawing.Graphics]::FromImage($bmp)
  $g.CopyFromScreen($rect[0],$rect[1],0,0,$bmp.Size); $bmp.Save($path,[System.Drawing.Imaging.ImageFormat]::Png); $g.Dispose(); $bmp.Dispose() }
Add-Type @"
using System; using System.Runtime.InteropServices;
public static class M { [DllImport("user32.dll")] public static extern bool SetCursorPos(int x,int y);
 [DllImport("user32.dll")] public static extern void mouse_event(uint f,int dx,int dy,uint d,UIntPtr e);
 [DllImport("user32.dll")] public static extern void keybd_event(byte k,byte s,uint f,UIntPtr e); }
"@
function Click($x,$y){ [M]::SetCursorPos($x,$y); Start-Sleep -Milliseconds 120; [M]::mouse_event(2,0,0,0,[UIntPtr]::Zero); [M]::mouse_event(4,0,0,0,[UIntPtr]::Zero); Start-Sleep -Milliseconds 700 }
function Keys($s){ [System.Windows.Forms.SendKeys]::SendWait($s); Start-Sleep -Milliseconds 700 }
# All top-level windows of a process (including empty titles / owned), with owner handle.
function Get-PidWins($procName,$outFile){
  $p=@((Get-Process $procName).Id); $res=New-Object System.Collections.ArrayList
  $cb=[W+EnumProc]{param($h,$l) $q=0; [void][W]::GetWindowThreadProcessId($h,[ref]$q)
    if($p -contains $q -and [W]::IsWindowVisible($h)){ $r=New-Object W+RECT; [void][W]::GetWindowRect($h,[ref]$r)
      $t=New-Object Text.StringBuilder 128; [void][W]::GetWindowText($h,$t,128); $c=New-Object Text.StringBuilder 64; [void][W]::GetClassName($h,$c,64)
      [void]$res.Add(('{0} cls={1} title=[{2}] owner={3} rect={4},{5},{6},{7}' -f $h,$c,$t,[W]::GetWindow($h,4),$r.L,$r.T,($r.R-$r.L),($r.B-$r.T)))}; return $true}
  [void][W]::EnumWindows($cb,[IntPtr]::Zero); if($outFile){ $res | Out-File $outFile }; $res }
