# Bind the Win32 APIs in memory. Setup's hidden PowerShell child may be unable to launch csc.exe.
$assembly = [Reflection.Emit.AssemblyBuilder]::DefineDynamicAssembly(
  [Reflection.AssemblyName]::new('ClowderDesktopPath'), [Reflection.Emit.AssemblyBuilderAccess]::Run)
$pathType = $assembly.DefineDynamicModule('Path').DefineType('ClowderDesktopPath')
$dllImport = [Runtime.InteropServices.DllImportAttribute]
$import = [Reflection.Emit.CustomAttributeBuilder]::new(
  $dllImport.GetConstructor([type[]]@([string])), [object[]]@('kernel32.dll'),
  [Reflection.FieldInfo[]]@($dllImport.GetField('CharSet'), $dllImport.GetField('SetLastError'), $dllImport.GetField('ExactSpelling')),
  [object[]]@([Runtime.InteropServices.CharSet]::Unicode, $true, $true))
$attributes = [Reflection.MethodAttributes]'Public, Static, PinvokeImpl'
$openDirectory = $pathType.DefineMethod('CreateFileW', $attributes, [Microsoft.Win32.SafeHandles.SafeFileHandle],
  [type[]]@([string], [uint32], [uint32], [IntPtr], [uint32], [uint32], [IntPtr]))
$finalPath = $pathType.DefineMethod('GetFinalPathNameByHandleW', $attributes, [uint32],
  [type[]]@([Microsoft.Win32.SafeHandles.SafeFileHandle], [Text.StringBuilder], [uint32], [uint32]))
foreach ($method in $openDirectory, $finalPath) {
  $method.SetCustomAttribute($import)
  $method.SetImplementationFlags($method.GetMethodImplementationFlags() -bor [Reflection.MethodImplAttributes]::PreserveSig)
}
$installerPathNative = $pathType.CreateType()

function Resolve-InstallPath([string]$path) {
  # Open directories for metadata only, allowing read/write/delete sharing.
  $handle = $installerPathNative::CreateFileW($path, 0, 7, [IntPtr]::Zero, 3, 0x02000000, [IntPtr]::Zero)
  $nativeError = [Runtime.InteropServices.Marshal]::GetLastWin32Error()
  try {
    if ($handle.IsInvalid) { throw [ComponentModel.Win32Exception]::new($nativeError) }
    $text = [Text.StringBuilder]::new(32768)
    $count = $installerPathNative::GetFinalPathNameByHandleW($handle, $text, $text.Capacity, 0)
    $nativeError = [Runtime.InteropServices.Marshal]::GetLastWin32Error()
    if ($count -eq 0 -or $count -ge $text.Capacity) {
      throw [ComponentModel.Win32Exception]::new($nativeError)
    }
    $final = $text.ToString()
    if ($final.StartsWith('\\?\UNC\')) { return '\\' + $final.Substring(8) }
    if ($final.StartsWith('\\?\')) { return $final.Substring(4) }
    return $final
  } finally {
    $handle.Dispose()
  }
}
