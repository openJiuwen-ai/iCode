// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { CliUsageError } from '../registry.js'
import { shellQuote } from '../../../installation/src/management/assets.js'

const windowsArgument = (value: string) => '"' + value.replace(/(\\*)"/g, (_match, slashes: string) => slashes + slashes + '\\"').replace(/\\+$/, '$&$&') + '"'
const powershellString = (value: string) => "'" + value.replaceAll("'", "''") + "'"

export function sshShareCommand(options: { target: unknown; sshPort?: unknown; container?: unknown; commandPath: string; webPort: number; callbackPort: number }): string {
  const { target, sshPort, container, commandPath, webPort, callbackPort } = options
  if (typeof target !== 'string' || target.length > 255 || !/^(?:[a-zA-Z0-9_][a-zA-Z0-9_.-]*@)?[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(target)) {
    throw new CliUsageError('expected an SSH host or user@host')
  }
  if (sshPort !== undefined && (typeof sshPort !== 'number' || !Number.isInteger(sshPort) || sshPort < 1 || sshPort > 65535)) throw new CliUsageError('invalid SSH port')
  if (container !== undefined && (typeof container !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(container))) throw new CliUsageError('invalid Docker container name')

  const launcher = container === undefined ? shellQuote(commandPath) : `docker exec ${shellQuote(container)} ${shellQuote(commandPath)}`
  const remote = `${launcher} share ssh-url && while sleep 15; do printf '\\n' || exit; done`
  const forward = (port: number) => `127.0.0.1:${port}:127.0.0.1:${port}`
  const args = ['-n', '-T', '-o', 'ExitOnForwardFailure=yes', '-o', 'ConnectTimeout=10', '-L', forward(webPort), '-L', forward(callbackPort),
    ...(sshPort === undefined ? [] : ['-p', String(sshPort)]), target]
  const commandLine = powershellString(`${args.join(' ')} ${windowsArgument(remote)}`)
  return `& {
  $ErrorActionPreference = 'Stop'
  $info = New-Object System.Diagnostics.ProcessStartInfo
  $info.FileName = 'ssh.exe'
  $info.Arguments = ${commandLine}
  $info.UseShellExecute = $false
  $info.RedirectStandardOutput = $true
  $tunnel = [Diagnostics.Process]::Start($info)
  try {
    $read = $tunnel.StandardOutput.ReadLineAsync()
    if (-not $read.Wait(60000)) { throw 'SSH did not return a Teams share link' }
    $url = $read.Result
    if ($url -cnotmatch '^http://127[.]0[.]0[.]1:${webPort}/s/[A-Za-z0-9_-]{43}$') { throw 'Invalid Teams share link from SSH' }
    $null = $tunnel.StandardOutput.BaseStream.CopyToAsync([IO.Stream]::Null)
    Add-Type -AssemblyName System.Net.Http
    $handler = New-Object System.Net.Http.HttpClientHandler
    $handler.UseProxy = $false
    $handler.AllowAutoRedirect = $false
    $http = New-Object System.Net.Http.HttpClient($handler)
    try {
      $http.Timeout = [TimeSpan]::FromSeconds(10)
      $grant = $http.GetAsync($url).GetAwaiter().GetResult()
      try {
        if ([int]$grant.StatusCode -ne 303 -or $grant.Headers.Location.OriginalString -ne '/') { throw 'Teams share link verification failed' }
      } finally { $grant.Dispose() }
      $health = $http.GetStringAsync('http://127.0.0.1:${webPort}/health').GetAwaiter().GetResult() | ConvertFrom-Json
      if ($health.status -ne 'healthy' -or $health.service -ne 'gateway') { throw 'Teams Gateway did not pass its health check' }
    } finally { $http.Dispose() }
    Start-Process -FilePath $url
    while (-not $tunnel.WaitForExit(500)) {}
    if ($tunnel.ExitCode -ne 0) { throw 'The Teams SSH tunnel exited with an error' }
  } finally {
    if (-not $tunnel.HasExited) { $tunnel.Kill(); $tunnel.WaitForExit() }
    $tunnel.Dispose()
  }
}`
}
