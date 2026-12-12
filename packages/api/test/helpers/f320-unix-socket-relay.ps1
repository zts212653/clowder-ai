param([string] $SocketPath, [int] $TimeoutMs)
$ErrorActionPreference = 'Stop'
$endpoint = [Net.Sockets.UnixDomainSocketEndPoint]::new($SocketPath)
$deadline = [Threading.CancellationTokenSource]::new($TimeoutMs)
try {
  while ($true) {
    $deadline.Token.ThrowIfCancellationRequested()
    $socket = [Net.Sockets.Socket]::new([Net.Sockets.AddressFamily]::Unix, [Net.Sockets.SocketType]::Stream, [Net.Sockets.ProtocolType]::Unspecified)
    try {
      [void]$socket.ConnectAsync($endpoint, $deadline.Token).AsTask().GetAwaiter().GetResult()
      break
    } catch {
      $socket.Dispose()
      if ($_.Exception.GetBaseException() -isnot [Net.Sockets.SocketException]) { throw }
      [void][Threading.Tasks.Task]::Delay(30, $deadline.Token).GetAwaiter().GetResult()
    }
  }
} finally {
  $deadline.Dispose()
}
$stream = [Net.Sockets.NetworkStream]::new($socket, $true)
try {
  [Console]::Error.WriteLine('f320_socket_connected')
  $upload = [Console]::OpenStandardInput().CopyToAsync($stream)
  $download = $stream.CopyToAsync([Console]::OpenStandardOutput())
  [void][Threading.Tasks.Task]::WhenAny([Threading.Tasks.Task[]]@($upload, $download)).GetAwaiter().GetResult().GetAwaiter().GetResult()
} finally {
  $stream.Dispose()
}
