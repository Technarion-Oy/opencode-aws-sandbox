<#
.SYNOPSIS
Creates the IAM user GitHub Actions uses, and prints a new access key once. Run it as an AWS admin.
.DESCRIPTION
Safe to run again: it updates the policy and creates another access key.
.PARAMETER UserName
IAM user (default: <project-name>-gha-deployer).
.PARAMETER ProjectName
Must match projectName in config/sandbox.config.ts (the default).
.PARAMETER Region
Must match awsRegion in config/sandbox.config.ts (the default).
.PARAMETER ProfileName
AWS CLI profile with IAM admin rights. -Profile works too.
#>
[CmdletBinding(PositionalBinding = $false)]
param(
  [string]$UserName,
  [string]$ProjectName,
  [string]$Region,
  [Alias('Profile')][string]$ProfileName
)
. (Join-Path (Join-Path $PSScriptRoot 'lib') 'common.ps1')

if (-not $ProjectName) { $ProjectName = Get-ConfigValue projectName }
if (-not $UserName) { $UserName = "$ProjectName-gha-deployer" }
Initialize-Aws

$result = Invoke-Aws iam get-user --user-name $UserName 2>&1
if ($LASTEXITCODE -eq 0) {
  Write-Host "Reusing IAM user $UserName"
} elseif ("$result" -match 'NoSuchEntity') {
  Write-Host "Creating IAM user $UserName"
  $null = Invoke-Aws iam create-user --user-name $UserName `
    --tags "Key=Project,Value=$ProjectName" 'Key=Purpose,Value=github-actions-ci'
  if ($LASTEXITCODE -ne 0) { Stop-WithError "could not create $UserName" }
} else {
  Stop-WithError "$result"
}

# Keep this in step with create-gha-iam-user.sh. A test compares the two.
$bucket = "arn:aws:s3:::$ProjectName-staging-$AwsAccountId-$Region"
$scope = "${Region}:$AwsAccountId"
$policy = @{
  Version = '2012-10-17'
  Statement = @(
    @{ Sid = 'CdkBootstrapRoles'; Effect = 'Allow'; Action = 'sts:AssumeRole'
      Resource = "arn:aws:iam::${AwsAccountId}:role/cdk-hnb659fds-*" }
    @{ Sid = 'ReadStackOutputs'; Effect = 'Allow'; Action = 'cloudformation:DescribeStacks'
      Resource = "arn:aws:cloudformation:${scope}:stack/$ProjectName-*/*" }
    @{ Sid = 'UploadImageContext'; Effect = 'Allow'; Action = @('s3:PutObject', 's3:GetObject')
      Resource = "$bucket/image-baker/*" }
    @{ Sid = 'ListImageContext'; Effect = 'Allow'; Action = 's3:ListBucket'; Resource = $bucket
      Condition = @{ StringLike = @{ 's3:prefix' = 'image-baker/*' } } }
    @{ Sid = 'BakeImages'; Effect = 'Allow'
      Action = @('codebuild:StartBuildBatch', 'codebuild:BatchGetBuildBatches', 'codebuild:BatchGetBuilds')
      Resource = "arn:aws:codebuild:${scope}:project/$ProjectName-image-baker" }
    @{ Sid = 'ReadBakeLogs'; Effect = 'Allow'; Action = 'logs:GetLogEvents'
      Resource = "arn:aws:logs:${scope}:log-group:/codebuild/$ProjectName/image-baker:*" }
  )
} | ConvertTo-Json -Depth 6 -Compress
Invoke-Aws iam put-user-policy --user-name $UserName --policy-name "$ProjectName-gha-ci-policy" --policy-document $policy
if ($LASTEXITCODE -ne 0) { Stop-WithError 'could not apply the policy' }
Write-Host "Applied policy $ProjectName-gha-ci-policy"

$keyCount = Invoke-Aws iam list-access-keys --user-name $UserName --query 'length(AccessKeyMetadata)' --output text
if ($LASTEXITCODE -ne 0) { Stop-WithError "could not list the access keys of $UserName" }
if ([int]$keyCount -ge 2) {
  Invoke-Aws iam list-access-keys --user-name $UserName --output table | Out-Host
  Stop-WithError ("$UserName already has 2 access keys, the AWS maximum. Delete an unused one and run this again:`n" +
    "  aws iam delete-access-key --user-name $UserName --access-key-id <AccessKeyId>")
}

# The secret key is only ever held in memory and printed here.
$json = Invoke-Aws iam create-access-key --user-name $UserName --output json
if ($LASTEXITCODE -ne 0) { Stop-WithError 'could not create an access key' }
$key = ($json -join "`n" | ConvertFrom-Json).AccessKey
Write-Host @"

================================================================
AWS_ACCESS_KEY_ID:     $($key.AccessKeyId)
AWS_SECRET_ACCESS_KEY: $($key.SecretAccessKey)
AWS_REGION:            $Region
================================================================

Add all three in GitHub: Settings > Secrets and variables > Actions > New repository secret.
AWS_SECRET_ACCESS_KEY is shown only this once. Clear your terminal scrollback afterwards.
"@
