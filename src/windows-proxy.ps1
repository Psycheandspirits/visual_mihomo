$root = [Microsoft.Win32.Registry]::CurrentUser
$base = 'Software\Microsoft\Windows\CurrentVersion\Internet Settings'
$mainNames = @('ProxyEnable', 'ProxyServer', 'ProxyOverride', 'AutoConfigURL', 'AutoDetect')
$connectionNames = @('DefaultConnectionSettings', 'SavedLegacySettings')
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
public static class VisualMihomoWinInet {
    [StructLayout(LayoutKind.Sequential)] struct Opt { public uint Id; public IntPtr Value; }
    [StructLayout(LayoutKind.Sequential)] struct List { public uint Size; public IntPtr Connection; public uint Count; public uint Error; public IntPtr Options; }
    [DllImport("wininet.dll", ExactSpelling=true, SetLastError=true)] static extern bool InternetQueryOptionW(IntPtr h, uint option, ref List data, ref uint size);
    [DllImport("wininet.dll", EntryPoint="InternetSetOptionW", ExactSpelling=true, SetLastError=true)] static extern bool SetOptions(IntPtr h, uint option, ref List data, uint size);
    [DllImport("wininet.dll", EntryPoint="InternetSetOptionW", ExactSpelling=true, SetLastError=true)] static extern bool NotifyOption(IntPtr h, uint option, IntPtr data, uint size);
    static List Create(IntPtr options, uint count) { return new List { Size=(uint)Marshal.SizeOf(typeof(List)), Count=count, Options=options }; }
    public static int Flags() {
        IntPtr p=Marshal.AllocHGlobal(Marshal.SizeOf(typeof(Opt)));
        try {
            foreach(uint id in new uint[]{10,1}) {
                Marshal.StructureToPtr(new Opt { Id=id },p,false);
                List list=Create(p,1); uint size=list.Size;
                if(InternetQueryOptionW(IntPtr.Zero,75,ref list,ref size)) return (int)(((Opt)Marshal.PtrToStructure(p,typeof(Opt))).Value.ToInt64() & 15);
            }
            throw new Win32Exception(Marshal.GetLastWin32Error());
        } finally { Marshal.FreeHGlobal(p); }
    }
    public static void Inject(string server, string bypass) {
        int stride=Marshal.SizeOf(typeof(Opt));
        IntPtr p=Marshal.AllocHGlobal(stride*3);
        IntPtr address=IntPtr.Zero, exclusions=IntPtr.Zero;
        try {
            address=Marshal.StringToHGlobalUni(server); exclusions=Marshal.StringToHGlobalUni(bypass);
            Marshal.StructureToPtr(new Opt { Id=1, Value=new IntPtr(3) },p,false);
            Marshal.StructureToPtr(new Opt { Id=2, Value=address },IntPtr.Add(p,stride),false);
            Marshal.StructureToPtr(new Opt { Id=3, Value=exclusions },IntPtr.Add(p,stride*2),false);
            List list=Create(p,3);
            if(!SetOptions(IntPtr.Zero,75,ref list,list.Size)) throw new Win32Exception(Marshal.GetLastWin32Error());
        } finally { Marshal.FreeHGlobal(address); Marshal.FreeHGlobal(exclusions); Marshal.FreeHGlobal(p); }
    }
    public static void Notify() {
        bool changed=NotifyOption(IntPtr.Zero,39,IntPtr.Zero,0);
        bool refreshed=NotifyOption(IntPtr.Zero,37,IntPtr.Zero,0);
        if(!changed || !refreshed) throw new Win32Exception(Marshal.GetLastWin32Error());
    }
}
'@
function Read-Values($path, $names) {
    $key = $root.OpenSubKey($path)
    $out = [ordered]@{}
    try {
        foreach ($name in $names) {
            $out[$name] = $null
            if ($null -eq $key -or $key.GetValueNames() -notcontains $name) { continue }
            $kind = $key.GetValueKind($name).ToString()
            $data = $key.GetValue($name, $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
            switch ($kind) {
                'Binary' { $data = [Convert]::ToBase64String($data) }
                'DWord' { $data = [int]$data }
                'String' { }
                'ExpandString' { }
                default { throw 'VM: Unsupported Windows proxy registry value type' }
            }
            $out[$name] = [ordered]@{kind=$kind; data=$data}
        }
    } finally { if ($key) { $key.Dispose() } }
    return $out
}
function Read-Snapshot {
    return [ordered]@{flags=[VisualMihomoWinInet]::Flags(); values=(Read-Values $base $mainNames); connections=(Read-Values ($base + '\Connections') $connectionNames)}
}
function Write-Values($path, $names, $values) {
    $key = $root.CreateSubKey($path)
    try {
        foreach ($name in $names) {
            $item = $values.$name
            if ($null -eq $item) { $key.DeleteValue($name, $false); continue }
            switch ($item.kind) {
                'Binary' { $key.SetValue($name, [Convert]::FromBase64String($item.data), 'Binary') }
                'DWord' { $key.SetValue($name, [int]$item.data, 'DWord') }
                'String' { $key.SetValue($name, [string]$item.data, 'String') }
                'ExpandString' { $key.SetValue($name, [string]$item.data, 'ExpandString') }
                default { throw 'VM: Invalid Windows proxy recovery value type' }
            }
        }
    } finally { $key.Dispose() }
}
function Write-Snapshot($snap) {
    Write-Values $base $mainNames $snap.values
    Write-Values ($base + '\Connections') $connectionNames $snap.connections
    [VisualMihomoWinInet]::Notify()
}
function Canonical($snap) {
    $r = [ordered]@{flags=($snap.flags -band 15); values=[ordered]@{}; connections=[ordered]@{}}
    foreach ($name in $mainNames) { $r.values[$name] = $snap.values.$name }
    foreach ($name in $connectionNames) {
        $item = $snap.connections.$name
        if ($null -ne $item -and $item.kind -eq 'Binary') {
            $bytes = [Convert]::FromBase64String($item.data)
            if ($bytes.Length -ge 8) { [Array]::Clear($bytes, 4, 4) }
            $item = [ordered]@{kind='Binary'; data=[Convert]::ToBase64String($bytes)}
        }
        $r.connections[$name] = $item
    }
    return ConvertTo-Json -InputObject $r -Depth 8 -Compress
}
if ($request.operation -eq 'read') { ConvertTo-Json -InputObject (Read-Snapshot) -Depth 8 -Compress; exit }
$policy = 'SOFTWARE\Policies\Microsoft\Windows\CurrentVersion\Internet Settings'
foreach ($hive in @([Microsoft.Win32.Registry]::LocalMachine, $root)) {
    $key = $hive.OpenSubKey($policy)
    if ($key) {
        try { if ($key.GetValue('ProxySettingsPerUser', 1) -eq 0) { throw 'VM: Windows policy disables per-user proxy settings' } }
        finally { $key.Dispose() }
    }
}
$current = Read-Snapshot
if ((Canonical $current) -cne (Canonical $request.expected)) { throw 'VM: Windows proxy changed before write; no settings overwritten' }
if ($request.operation -eq 'inject') {
    if ($request.target.server -notmatch '^127\.0\.0\.1:\d+$') { throw 'VM: Refusing a non-loopback proxy' }
    try {
        [VisualMihomoWinInet]::Inject($request.target.server, $request.target.bypass)
        $key = $root.OpenSubKey($base, $true)
        try { $key.DeleteValue('AutoConfigURL', $false) } finally { $key.Dispose() }
        [VisualMihomoWinInet]::Notify()
    } catch { Write-Snapshot $request.expected; throw }
} elseif ($request.operation -eq 'restore') {
    Write-Snapshot $request.before
} else { throw 'VM: Unknown Windows proxy operation' }
ConvertTo-Json -InputObject (Read-Snapshot) -Depth 8 -Compress
