# Shared helpers for the Windows scripts. Must stay compatible with Windows PowerShell 5.1, so keep
# these files ASCII: 5.1 misreads UTF-8 without a byte order mark.

$ErrorActionPreference = 'Stop'
$RootDir = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)

function Stop-WithError([string]$Message) {
  $script:Finished = $true
  [Console]::Error.WriteLine("Error: $Message")
  exit 1
}

# Reads a plain string setting, e.g. `Get-ConfigValue awsRegion`, from config/sandbox.config.ts.
function Get-ConfigValue([string]$Key) {
  $file = Join-Path (Join-Path $RootDir 'config') 'sandbox.config.ts'
  $match = Select-String -LiteralPath $file -CaseSensitive -Pattern "^  ${Key}: '([^']*)'," | Select-Object -First 1
  if ($match) { $match.Matches[0].Groups[1].Value }
}

# Runs the AWS CLI with $Region and $ProfileName. Check $LASTEXITCODE afterwards.
function Invoke-Aws {
  # Otherwise redirecting stderr turns any message from the CLI into a terminating error.
  $ErrorActionPreference = 'Continue'
  $PSNativeCommandUseErrorActionPreference = $false
  $arguments = @($args | ForEach-Object { $_ })
  if ($Region) { $arguments += '--region', $Region }
  if ($ProfileName) { $arguments += '--profile', $ProfileName }
  # Before PowerShell 7.3, double quotes inside arguments are lost unless they are escaped.
  $passing = Get-Variable PSNativeCommandArgumentPassing -ValueOnly -ErrorAction SilentlyContinue
  if (-not $passing -or "$passing" -eq 'Legacy') { $arguments = @($arguments | ForEach-Object { "$_" -replace '"', '\"' }) }
  & $script:AwsCli @arguments
}

# Uses $Region and $ProfileName when set. These are passed as options, not as environment variables,
# because those would stay set in the caller's PowerShell session.
function Initialize-Aws {
  $command = Get-Command aws -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
  if (-not $command) { Stop-WithError 'the AWS CLI is not installed: https://docs.aws.amazon.com/cli/' }
  $script:AwsCli = $command.Path
  if (-not $script:Region) { $script:Region = Get-ConfigValue awsRegion }
  if (-not $script:Region) { Stop-WithError 'no region: pass -Region' }
  $script:AwsAccountId = Invoke-Aws sts get-caller-identity --query Account --output text
  if ($LASTEXITCODE -ne 0) {
    Stop-WithError "no valid AWS credentials. Log in (e.g. 'aws sso login') or pass -ProfileName."
  }
}

function Import-StackOutputs {
  $stack = "$(Get-ConfigValue projectName)-sandbox"
  $json = Invoke-Aws cloudformation describe-stacks --stack-name $stack --query 'Stacks[0].Outputs' --output json
  if ($LASTEXITCODE -ne 0) {
    Stop-WithError "cannot read stack '$stack' in $Region. Has the infrastructure been deployed?"
  }
  $script:StackOutputs = @{}
  foreach ($output in ($json -join "`n" | ConvertFrom-Json)) { $script:StackOutputs[$output.OutputKey] = $output.OutputValue }
}

function Get-StackOutput([string]$Key) {
  if (-not $script:StackOutputs[$Key]) { Stop-WithError "stack output '$Key' is missing. Redeploy the infrastructure." }
  $script:StackOutputs[$Key]
}

# Returns the Id, Workflow, Status and StartedAt of each active task.
function Get-ActiveTasks([string]$Cluster) {
  $json = Invoke-Aws ecs list-tasks --cluster $Cluster --desired-status RUNNING --output json
  if ($LASTEXITCODE -ne 0) { Stop-WithError 'cannot list running sandboxes' }
  $arns = @(($json -join "`n" | ConvertFrom-Json).taskArns | Where-Object { $_ })
  if ($arns.Count -eq 0) { return }
  $json = Invoke-Aws ecs describe-tasks --cluster $Cluster --tasks $arns --output json
  if ($LASTEXITCODE -ne 0) { Stop-WithError 'cannot list running sandboxes' }
  foreach ($task in ($json -join "`n" | ConvertFrom-Json).tasks) {
    [pscustomobject]@{
      Id = $task.taskArn.Split('/')[-1]
      Workflow = $task.taskDefinitionArn.Split('/')[-1].Split(':')[0]
      Status = $task.lastStatus
      StartedAt = if ($task.startedAt) { "$($task.startedAt)" } else { 'not started' }
    }
  }
}

function Write-Tasks($Tasks) {
  Write-Host (($Tasks | ForEach-Object { $_.Id, $_.Workflow, $_.Status, $_.StartedAt -join "`t" }) -join "`n")
  Write-Host ''
}
