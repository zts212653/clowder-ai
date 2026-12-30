# Activate the DevEco toolchain in this terminal only.
param([string]$Studio = "$env:ProgramFiles\Huawei\DevEco Studio")
& {
  $sdk = "$Studio\sdk"
  $node = "$Studio\tools\node"
  $jdk = "$Studio\jbr"
  $bins = @($node, "$Studio\tools\ohpm\bin", "$Studio\tools\hvigor\bin", "$sdk\default\openharmony\toolchains", "$jdk\bin")
  foreach ($file in @("$node\node.exe", "$Studio\tools\ohpm\bin\ohpm.bat", "$Studio\tools\hvigor\bin\hvigorw.bat", "$sdk\default\openharmony\toolchains\hdc.exe", "$jdk\bin\java.exe", "$sdk\default\sdk-pkg.json")) {
    if (!(Test-Path -LiteralPath $file -PathType Leaf)) { throw "Missing DevEco tool: $file" }
  }
  # ohpm.bat relies on OS to enable delayed expansion in cmd.
  if (!$env:OS) { $env:OS = 'Windows_NT' }
  $env:DEVECO_SDK_HOME = $sdk
  $env:JAVA_HOME = $jdk
  $env:NODE_HOME = $node
  $env:PATH = ($bins + @($env:PATH -split ';' | Where-Object { $_ -notin $bins })) -join ';'
}
