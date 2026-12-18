function Test-PrivateEnvFileAcl {
  param(
    [bool]$AreAccessRulesProtected,
    [string]$OwnerSid,
    [string]$CurrentUserSid,
    [object[]]$AccessRules
  )

  if (!$AreAccessRulesProtected -or [string]::IsNullOrWhiteSpace($CurrentUserSid) -or
      $OwnerSid -cne $CurrentUserSid -or $AccessRules.Count -eq 0) { return $false }

  $grantedRights = 0
  foreach ($rule in $AccessRules) {
    if ($rule.IdentityReference.Value -cne $CurrentUserSid -or $rule.IsInherited -or
        $rule.AccessControlType -ne [System.Security.AccessControl.AccessControlType]::Allow) { return $false }
    $grantedRights = $grantedRights -bor [int]$rule.FileSystemRights
  }

  $readPermission = [int][System.Security.AccessControl.FileSystemRights]::Read
  $writePermission = [int][System.Security.AccessControl.FileSystemRights]::Write
  return (($grantedRights -band $readPermission) -eq $readPermission) -and
    (($grantedRights -band $writePermission) -eq $writePermission)
}
