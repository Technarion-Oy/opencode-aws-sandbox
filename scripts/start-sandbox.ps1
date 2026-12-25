<#
.SYNOPSIS
Starts a fresh sandbox and shows the VS Code tunnel login prompt.
.PARAMETER Workflow
Workflow to run (default: base).
.PARAMETER Name
Name shown in VS Code, at most 20 characters (default: from the project and workflow).
.PARAMETER IdleTimeout
Idle minutes before the sandbox stops; 0 disables (default: from the config).
.PARAMETER Force
Start even if another sandbox is already running.
.PARAMETER ListWorkflows
List the deployed workflows and exit.
.PARAMETER Region
AWS region (default: from the config).
.PARAMETER ProfileName
AWS CLI profile. -Profile works too.
.EXAMPLE
.\scripts\start-sandbox.ps1 -Workflow wails3 -Name dev-wails3
#>
[CmdletBinding(PositionalBinding = $false)]
param(
  [string]$Workflow = 'base',
  [string]$Name,
  [string]$IdleTimeout,
  [switch]$Force,
  [switch]$ListWorkflows,
  [string]$Region,
  [Alias('Profile')][string]$ProfileName
)
. (Join-Path (Join-Path $PSScriptRoot 'lib') 'common.ps1')

if ($Name -and $Name -notmatch '^[A-Za-z0-9][A-Za-z0-9_-]{0,19}\z') {
  Stop-WithError "-Name must be 1-20 letters, digits, '-' or '_' (a VS Code limit)"
}
if ($IdleTimeout -and $IdleTimeout -notmatch '^[0-9]{1,5}\z') {
  Stop-WithError '-IdleTimeout must be a whole number of minutes'
}

Initialize-Aws
Import-StackOutputs
$workflows = @((Get-StackOutput TaskDefinitionArns | ConvertFrom-Json).PSObject.Properties | Sort-Object Name)
if ($ListWorkflows) {
  $workflows.Name
  exit 0
}
$selected = $workflows | Where-Object { $_.Name -eq $Workflow }
if (-not $selected) { Stop-WithError "unknown workflow '$Workflow'. Available: $($workflows.Name -join ', ')" }
$Workflow = $selected.Name # The log stream name is case-sensitive.
$taskDefinition = $selected.Value
$cluster = Get-StackOutput ClusterName
$subnets = Get-StackOutput PublicSubnetIds
$securityGroup = Get-StackOutput SecurityGroupId
$logGroup = Get-StackOutput LogGroupName

$running = @(Get-ActiveTasks $cluster)
if ($running.Count -gt 0 -and -not $Force) {
  Write-Host "A sandbox is already running:`n"
  Write-Tasks $running
  if ([Console]::IsInputRedirected) { Stop-WithError 'not starting another one. Pass -Force to do it anyway.' }
  if ((Read-Host 'Start another one? It is billed separately. [y/N]') -notin 'y', 'yes') {
    Write-Host 'Nothing started.'
    exit 0
  }
}

if (-not $Name) {
  $json = Invoke-Aws ecs describe-task-definition --task-definition $taskDefinition --output json
  if ($LASTEXITCODE -ne 0) { Stop-WithError "cannot read task definition $taskDefinition" }
  $container = ($json -join "`n" | ConvertFrom-Json).taskDefinition.containerDefinitions[0]
  $Name = ($container.environment | Where-Object { $_.name -eq 'TUNNEL_NAME' }).value
}
$environment = @(@{ name = 'TUNNEL_NAME'; value = $Name })
if ($IdleTimeout) { $environment += @{ name = 'IDLE_TIMEOUT_MINUTES'; value = $IdleTimeout } }
$overrides = @{ containerOverrides = @(@{ name = 'sandbox'; environment = $environment }) } | ConvertTo-Json -Depth 5 -Compress
$network = @{ awsvpcConfiguration = @{
    subnets = @($subnets.Split(',')); securityGroups = @($securityGroup); assignPublicIp = 'ENABLED'
  }
} | ConvertTo-Json -Depth 5 -Compress

Write-Host "Starting '$Workflow' in $Region..."
$json = Invoke-Aws ecs run-task --cluster $cluster --task-definition $taskDefinition --launch-type FARGATE --count 1 `
  --enable-execute-command --network-configuration $network --overrides $overrides --output json
if ($LASTEXITCODE -ne 0) { Stop-WithError 'ECS did not start the task.' }
$result = $json -join "`n" | ConvertFrom-Json
$taskArn = $result.tasks | Select-Object -First 1 -ExpandProperty taskArn
if (-not $taskArn) { Stop-WithError "ECS did not start the task: $(ConvertTo-Json @($result.failures) -Compress)" }
$taskId = $taskArn.Split('/')[-1]
$stopCommand = ".\scripts\stop-sandbox.ps1 -TaskId $taskId -Region $Region"
if ($ProfileName) { $stopCommand += " -ProfileName '$ProfileName'" }
Write-Host "Task ID: $taskId"
Write-Host "Stop it: $stopCommand"

$Finished = $false
try {
  Write-Host 'Waiting for the container (pulling the image takes a minute or two)...'
  Invoke-Aws ecs wait tasks-running --cluster $cluster --tasks $taskArn
  if ($LASTEXITCODE -ne 0) {
    $json = Invoke-Aws ecs describe-tasks --cluster $cluster --tasks $taskArn --output json
    foreach ($task in ($json -join "`n" | ConvertFrom-Json).tasks) {
      [Console]::Error.WriteLine("Status: $($task.lastStatus)")
      [Console]::Error.WriteLine("Reason: $($task.stoppedReason)")
      $task.containers | Where-Object { $_.reason } | ForEach-Object { [Console]::Error.WriteLine($_.reason) }
    }
    Stop-WithError 'the sandbox did not reach RUNNING. If the image pull failed, check that images are baked and the GitHub secret is populated.'
  }

  Write-Host "Running. Waiting for the VS Code login prompt...`n"
  $pollSeconds = if ($env:POLL_SECONDS) { [int]$env:POLL_SECONDS } else { 3 }
  $token = ''
  $polls = 0
  $prompted = $false
  while ($true) {
    # The log stream appears a few seconds after the container starts.
    $tokenArguments = if ($token) { '--next-token', $token } else { @() }
    $json = Invoke-Aws logs get-log-events --log-group-name $logGroup --log-stream-name "$Workflow/sandbox/$taskId" `
      --start-from-head $tokenArguments --output json 2>$null
    if ($LASTEXITCODE -eq 0) {
      $page = $json -join "`n" | ConvertFrom-Json
      $events = @($page.events | Where-Object { $_ })
      # An empty page's token can point past lines that are still being delivered, so keep the old one.
      if ($events.Count -gt 0) { $token = $page.nextForwardToken }
      foreach ($line in ($events | ForEach-Object { $_.message -split '\r?\n' } | Where-Object { $_ })) {
        Write-Host "  $line"
        if ($line -cmatch '(https://\S+) and use code ([A-Z0-9-]+)') {
          $prompted = $true
          Write-Host ''
          Write-Host '  =================================================='
          Write-Host "   1. Open  $($Matches[1])"
          Write-Host "   2. Enter $($Matches[2])"
          Write-Host "   3. In VS Code: Remote Explorer > Tunnels > $Name"
          Write-Host '      and open the folder /workspace'
          Write-Host "  ==================================================`n"
        } elseif ($line.Contains('https://vscode.dev/tunnel/')) {
          Write-Host "`nTunnel '$Name' is ready. Stop the sandbox when you are done:"
          Write-Host "  $stopCommand"
          $Finished = $true
          exit 0
        }
      }
    }
    $polls++
    if ($polls % 10 -eq 0) {
      $status = Invoke-Aws ecs describe-tasks --cluster $cluster --tasks $taskArn --query 'tasks[0].lastStatus' --output text
      if ($LASTEXITCODE -ne 0) { Stop-WithError "cannot check the sandbox. It may still be running. Stop it: $stopCommand" }
      if ($status -ne 'RUNNING') { Stop-WithError "the sandbox is $status. See log group $logGroup." }
      if (-not $prompted -and $polls -ge 60) {
        Stop-WithError "no login prompt yet. The sandbox is still running; see log group $logGroup. Stop it: $stopCommand"
      }
    }
    Start-Sleep -Seconds $pollSeconds
  }
} finally {
  # Also runs on Ctrl+C.
  if (-not $Finished) { Write-Host "`nThe sandbox keeps running. Stop it: $stopCommand" }
}
