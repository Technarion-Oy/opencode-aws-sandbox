<#
.SYNOPSIS
Asks for a GitHub token without showing it, and stores it in AWS Secrets Manager.
.DESCRIPTION
Without -ImageUserName, stores the token that sandboxes use. With it, stores the classic token for the
container images instead.
.PARAMETER ImageUserName
Your GitHub user name, when storing the image token.
.PARAMETER Region
AWS region (default: from the config).
.PARAMETER ProfileName
AWS CLI profile. -Profile works too.
#>
[CmdletBinding(PositionalBinding = $false)]
param(
  [string]$ImageUserName,
  [string]$Region,
  [Alias('Profile')][string]$ProfileName
)
. (Join-Path (Join-Path $PSScriptRoot 'lib') 'common.ps1')

Initialize-Aws
$kind = if ($ImageUserName) { 'Image' } else { 'Sandbox' }
if ([Console]::IsInputRedirected) {
  $token = [Console]::In.ReadLine()
} else {
  $secure = Read-Host "$kind token" -AsSecureString
  $token = (New-Object Management.Automation.PSCredential 'token', $secure).GetNetworkCredential().Password
}
$token = "$token".Trim()
# Pasting with the wrong shortcut can enter a control character instead of the token.
if ($token -notmatch '^[A-Za-z0-9_]+\z') { Stop-WithError 'that does not look like a GitHub token. Nothing was stored.' }

$project = Get-ConfigValue projectName
if ($ImageUserName) {
  $secretId = "$project/github-credentials"
  $value = @{ username = $ImageUserName; password = $token } | ConvertTo-Json -Compress
} else {
  $secretId = "$project/github-token"
  $value = $token
}
$null = Invoke-Aws secretsmanager put-secret-value --secret-id $secretId --secret-string $value
if ($LASTEXITCODE -ne 0) { Stop-WithError "could not store the token in $secretId" }
Write-Host "Stored the token in $secretId"
