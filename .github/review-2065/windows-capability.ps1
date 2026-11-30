function Record-WindowsInteractionCapability {
  $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
  $principal = [Security.Principal.WindowsPrincipal]::new($identity)
  $policy = Get-ItemProperty -LiteralPath 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System'
  $values = [ordered]@{}
  foreach ($name in @('EnableLUA','PromptOnSecureDesktop','ConsentPromptBehaviorAdmin','FilterAdministratorToken')) {
    $entry = $policy.PSObject.Properties[$name]
    $values[$name] = if ($entry) { $entry.Value } else { $null }
  }
  Save-Receipt 'windows-interaction-capability' @{
    verifierSid=$identity.User.Value
    verifierIsAdministrator=$principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
    processSessionId=(Get-Process -Id $PID).SessionId
    userInteractive=[Environment]::UserInteractive
    uacPolicy=$values
    policyChanged=$false
    ordinaryABandAdminCUac=$false
  }
}
