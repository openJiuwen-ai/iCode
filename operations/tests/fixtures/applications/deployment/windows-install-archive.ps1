# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

param([Parameter(Mandatory=$true)][string]$Installer,[Parameter(Mandatory=$true)][string]$EvidenceRoot)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem
$Tokens = $null; $Errors = $null
$Ast = [Management.Automation.Language.Parser]::ParseFile($Installer, [ref]$Tokens, [ref]$Errors)
if ($Errors.Count) { throw "installer parse errors: $Errors" }
$Functions = @('Write-InstallTraceRecord','Start-InstallTrace','Write-InstallTraceEvent','Complete-InstallTrace','Assert-TransportArchive')
foreach ($Name in $Functions) {
  $Function = $Ast.Find({ param($Node) $Node -is [Management.Automation.Language.FunctionDefinitionAst] -and $Node.Name -eq $Name }, $true)
  if (!$Function) { throw "missing installer function: $Name" }; Invoke-Expression $Function.Extent.Text
}
$Root=$EvidenceRoot; $Profile='test'; $InstallOperation='client.install'; $script:InstallTraceEnded=$false; Start-InstallTrace
$Root = Join-Path ([IO.Path]::GetTempPath()) ('icode-archive-' + [guid]::NewGuid())
New-Item -ItemType Directory -Path $Root | Out-Null
function New-Archive($Entries) {
  $Path = Join-Path $Root ([guid]::NewGuid().ToString() + '.zip')
  $Zip = [IO.Compression.ZipFile]::Open($Path, [IO.Compression.ZipArchiveMode]::Create)
  try {
    foreach ($Item in $Entries) {
      $Entry = $Zip.CreateEntry($Item.Name)
      if ($Item.Kind) { $Entry.ExternalAttributes = $Item.Kind -shl 16 }
      if (!$Item.Name.EndsWith('/')) {
        $Stream = $Entry.Open()
        try { $Bytes = [Text.Encoding]::UTF8.GetBytes('fixture'); $Stream.Write($Bytes,0,$Bytes.Length) } finally { $Stream.Dispose() }
      }
    }
  } finally { $Zip.Dispose() }
  return $Path
}
try {
  $Cases = @(
    @(@{Name='../outside'}), @(@{Name='/absolute'}), @(@{Name='C:relative'}), @(@{Name='dir\file'}),
    @(@{Name='CON.txt'}), @(@{Name='dir./file'}), @(@{Name='dir//file'}), @(@{Name='dir/file:stream'}),
    @(@{Name='same'},@{Name='SAME'}), @(@{Name='file'},@{Name='file/child'}),
    @(@{Name='link';Kind=40960}), @(@{Name='pipe';Kind=4096})
  )
  foreach ($Case in $Cases) {
    $Archive = New-Archive $Case
    $Rejected = $false
    try { Assert-TransportArchive $Archive } catch { $Rejected = $true }
    if (!$Rejected) { throw "unsafe fixture accepted: $($Case | ConvertTo-Json -Compress)" }
  }
  $Valid = New-Archive @(@{Name='dist/'},@{Name='dist/core/index.js';Kind=32768})
  Assert-TransportArchive $Valid
  Complete-InstallTrace 0
  [IO.Compression.ZipFile]::ExtractToDirectory($Valid, "$Root\output")
  if ([IO.File]::ReadAllText("$Root\output\dist\core\index.js") -cne 'fixture') { throw 'valid archive did not extract' }
  Write-Output "PASS Windows archive validation rejected $($Cases.Count) unsafe fixtures and extracted valid ZIP"
} finally { Remove-Item -LiteralPath $Root -Recurse -Force }
