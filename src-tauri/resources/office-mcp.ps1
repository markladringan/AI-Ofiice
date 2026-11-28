$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)

while ($null -ne ($line = [Console]::ReadLine())) {
  try {
    $request = $line | ConvertFrom-Json
    if ($null -eq $request.id) { continue }
    $result = switch ($request.method) {
      'initialize' {
        @{
          protocolVersion = '2025-06-18'
          capabilities = @{ tools = @{} }
          serverInfo = @{ name = 'happy-office'; version = '0.1.0' }
          instructions = "When the user asks you to give work to another Happy Office agent or department, call delegate_task with that target and the exact task. Available departments: $env:HAPPY_OFFICE_DEPARTMENTS. A department target runs its senior-led team workflow; an agent target runs that agent directly. If you are Manager, coordinate the requested work across the relevant departments and report their actual results. Do not claim delegation succeeded without the tool result. For example, 'let Dev count to 5' means delegate_task(target='Dev', task='count to 5')."
        }
      }
      'tools/list' {
        @{ tools = @(@{
          name = 'delegate_task'
          description = 'Give a task to another Happy Office agent or department and wait for its actual CLI result. Use when asked to assign work, such as asking Dev to count to 5.'
          inputSchema = @{ type = 'object'; properties = @{
            target = @{ type = 'string'; description = 'Department or agent name, for example Dev or Senior Dev' }
            task = @{ type = 'string'; description = 'The specific work to perform' }
          }; required = @('target', 'task') }
        }) }
      }
      'tools/call' {
        if ($request.params.name -ne 'delegate_task') { throw 'Unknown Happy Office tool' }
        $target = [string]$request.params.arguments.target
        $task = [string]$request.params.arguments.task
        try {
          $output = (& "$PSScriptRoot\office-team.ps1" delegate $target $task | Out-String).Trim()
          @{ content = @(@{ type = 'text'; text = $output }); isError = $false }
        } catch {
          @{ content = @(@{ type = 'text'; text = $_.Exception.Message }); isError = $true }
        }
      }
      'ping' { @{} }
      default { throw "Unknown MCP method: $($request.method)" }
    }
    [Console]::WriteLine((@{ jsonrpc = '2.0'; id = $request.id; result = $result } | ConvertTo-Json -Depth 20 -Compress))
  } catch {
    if ($null -ne $request.id) {
      [Console]::WriteLine((@{ jsonrpc = '2.0'; id = $request.id; error = @{ code = -32603; message = $_.Exception.Message } } | ConvertTo-Json -Depth 20 -Compress))
    }
  }
}
