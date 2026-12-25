<#
.SYNOPSIS
Stops running sandboxes and waits until billing has ended.
.DESCRIPTION
Without -TaskId or -All, stops the only running sandbox. Unpushed work in a sandbox is lost.
.PARAMETER TaskId
The sandbox to stop.
.PARAMETER All
Stop every running sandbox.
.PARAMETER Region
AWS region (default: from the config).
.PARAMETER ProfileName
AWS CLI profile. -Profile works too.
#>
[CmdletBinding(PositionalBinding = $false)]
param(
  [string]$TaskId,
  [switch]$All,
  [string]$Region,
  [Alias('Profile')][string]$ProfileName
)
. (Join-Path (Join-Path $PSScriptRoot 'lib') 'common.ps1')

if ($TaskId -and $All) { Stop-WithError 'use either -TaskId or -All' }

Initialize-Aws
Import-StackOutputs
$cluster = Get-StackOutput ClusterName

$running = @(Get-ActiveTasks $cluster)
if ($running.Count -eq 0) {
  Write-Host 'No sandbox is running.'
  exit 0
}
Write-Host 'Running sandboxes:'
Write-Tasks $running
$ids = @($running | ForEach-Object { $_.Id })

if ($TaskId) {
  $TaskId = $TaskId.Split('/')[-1]
  if ($ids -notcontains $TaskId) { Stop-WithError "task '$TaskId' is not running" }
  $ids = @($TaskId)
} elseif (-not $All -and $ids.Count -gt 1) {
  Stop-WithError 'more than one sandbox is running. Pass -TaskId <id> or -All.'
}

foreach ($id in $ids) {
  Write-Host "Stopping $id"
  $null = Invoke-Aws ecs stop-task --cluster $cluster --task $id --reason 'Stopped with stop-sandbox.ps1'
  if ($LASTEXITCODE -ne 0) { Stop-WithError "could not stop $id. It may still be running." }
}
Invoke-Aws ecs wait tasks-stopped --cluster $cluster --tasks $ids
if ($LASTEXITCODE -ne 0) { Stop-WithError 'the sandboxes have not stopped yet. Run this again to check.' }
Write-Host 'STOPPED. Compute and public IP billing has ended.'
