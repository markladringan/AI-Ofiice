param(
  [Parameter(Position=0)][string]$Action,
  [Parameter(ValueFromRemainingArguments=$true)][string[]]$Words
)

switch ($Action) {
  'read' {
    if (-not $env:HAPPY_OFFICE_INBOX) { throw 'Open an agent terminal to read office context.' }
    Get-Content -LiteralPath $env:HAPPY_OFFICE_INBOX -Raw
    break
  }
  'send' {
    if (-not $env:HAPPY_OFFICE_TASK_ID -or -not $env:HAPPY_OFFICE_OUTBOX) { throw 'This terminal is not linked to a task. Use office-team delegate to assign another agent.' }
    $body = ($Words -join ' ').Trim()
    if (-not $body) { throw 'Usage: office-team send "message"' }
    $line = @{ body = $body } | ConvertTo-Json -Compress
    Add-Content -LiteralPath $env:HAPPY_OFFICE_OUTBOX -Value $line -Encoding UTF8
    Write-Output 'Sent to the task conversation.'
    break
  }
  'delegate' {
    if (-not $env:HAPPY_OFFICE_TEAM_DIR) { throw 'Open an agent terminal in Happy Office before delegating.' }
    if ($Words.Count -lt 2) { throw 'Usage: office-team delegate Dev "count to 5"' }
    $target = $Words[0]
    $body = ($Words[1..($Words.Count - 1)] -join ' ').Trim()
    if (-not $target -or -not $body) { throw 'Choose an agent or department and a task.' }
    $id = [Guid]::NewGuid().ToString()
    $requests = Join-Path $env:HAPPY_OFFICE_TEAM_DIR 'requests'
    $responses = Join-Path $env:HAPPY_OFFICE_TEAM_DIR 'responses'
    $request = Join-Path $requests "$id.json"
    $temporary = Join-Path $requests "$id.tmp"
    $json = @{ target = $target; task = $body } | ConvertTo-Json -Compress
    [System.IO.File]::WriteAllText($temporary, $json, [System.Text.UTF8Encoding]::new($false))
    Move-Item -LiteralPath $temporary -Destination $request
    $response = Join-Path $responses "$id.json"
    $deadline = [DateTime]::UtcNow.AddMinutes(10)
    while (-not (Test-Path -LiteralPath $response)) {
      if ([DateTime]::UtcNow -ge $deadline) { throw 'The delegated agent did not respond within 10 minutes. Check its task output.' }
      Start-Sleep -Milliseconds 250
    }
    $result = Get-Content -LiteralPath $response -Raw | ConvertFrom-Json
    Remove-Item -LiteralPath $response
    if (-not $result.ok) { throw $result.result }
    Write-Output $result.result
    break
  }
  default { Write-Output 'office-team read  |  office-team send "message"  |  office-team delegate Dev "count to 5"' }
}
