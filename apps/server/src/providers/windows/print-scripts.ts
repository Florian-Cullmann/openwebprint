// Windows PowerShell 5.1, present on Windows 10 and 11.
export const LIST_PRINTERS = `
$printers = @(Get-Printer | Where-Object {
  $_.PortName -notmatch '^(PORTPROMPT:|SHRFAX:|FILE:|nul:)$' -and $_.Name -notmatch 'OneNote'
} | ForEach-Object { $_.Name })
Out-Result @{ printers = $printers }`;

export const INSPECT_PRINTER = `
$printer = Get-Printer | Where-Object { $_.Name -eq $env:OWP_PRINTER } | Select-Object -First 1
if (-not $printer) { throw 'Printer queue not found.' }
Add-Type -AssemblyName System.Printing, ReachFramework
$caps = (New-Object System.Printing.LocalPrintServer).GetPrintQueue($env:OWP_PRINTER).GetPrintCapabilities()
Out-Result @{
  status = "$($printer.PrinterStatus)"
  color = @($caps.OutputColorCapability | ForEach-Object { "$_" })
  duplex = @($caps.DuplexingCapability | ForEach-Object { "$_" })
  media = @($caps.PageMediaSizeCapability | ForEach-Object { "$($_.PageMediaSizeName)" })
}`;

// Renders PDF pages with Windows' own PDF engine and prints them through the driver.
export const PRINT = `
Add-Type -AssemblyName System.Drawing, System.Runtime.WindowsRuntime
$path = [System.IO.Path]::GetFullPath($env:OWP_FILE)
$isPdf = $path -like '*.pdf'
if ($isPdf) {
  $methods = [System.WindowsRuntimeSystemExtensions].GetMethods() |
    Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 }
  $ofResult = $methods | Where-Object { $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation\`1' } | Select-Object -First 1
  $ofAction = $methods | Where-Object { $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncAction' } | Select-Object -First 1
  function Await($operation, $type) {
    $task = $ofResult.MakeGenericMethod($type).Invoke($null, @($operation))
    [void]$task.Wait(-1)
    $task.Result
  }
  [void][Windows.Storage.StorageFile, Windows.Storage, ContentType = WindowsRuntime]
  [void][Windows.Storage.Streams.InMemoryRandomAccessStream, Windows.Storage.Streams, ContentType = WindowsRuntime]
  [void][Windows.Data.Pdf.PdfDocument, Windows.Data.Pdf, ContentType = WindowsRuntime]
  [void][Windows.Data.Pdf.PdfPageRenderOptions, Windows.Data.Pdf, ContentType = WindowsRuntime]
  $file = Await ([Windows.Storage.StorageFile]::GetFileFromPathAsync($path)) ([Windows.Storage.StorageFile])
  $pdf = Await ([Windows.Data.Pdf.PdfDocument]::LoadFromFileAsync($file)) ([Windows.Data.Pdf.PdfDocument])
  $count = [int]$pdf.PageCount
} else { $count = 1 }

function Get-PageImage($index) {
  if (-not $isPdf) { return [System.Drawing.Image]::FromFile($path) }
  $page = $pdf.GetPage($index)
  $stream = New-Object Windows.Storage.Streams.InMemoryRandomAccessStream
  $options = New-Object Windows.Data.Pdf.PdfPageRenderOptions
  $options.DestinationWidth = [uint32][math]::Round($page.Size.Width / 96 * 300)
  $task = $ofAction.Invoke($null, @($page.RenderToStreamAsync($stream, $options)))
  [void]$task.Wait(-1)
  $memory = New-Object System.IO.MemoryStream
  [System.IO.WindowsRuntimeStreamExtensions]::AsStreamForRead($stream.GetInputStreamAt(0)).CopyTo($memory)
  $page.Dispose()
  New-Object System.Drawing.Bitmap $memory
}

$document = New-Object System.Drawing.Printing.PrintDocument
$document.PrinterSettings.PrinterName = $env:OWP_PRINTER
if (-not $document.PrinterSettings.IsValid) { throw 'Printer queue is not valid.' }
$size = $document.PrinterSettings.PaperSizes | Where-Object { "$($_.Kind)" -eq $env:OWP_PAPER } | Select-Object -First 1
if (-not $size) { Out-Result @{ error = 'media' }; return }
$document.DocumentName = "$env:OWP_TOKEN $env:OWP_TITLE"
$document.PrintController = New-Object System.Drawing.Printing.StandardPrintController
$document.PrinterSettings.Copies = [int16]$env:OWP_COPIES
$document.PrinterSettings.Collate = $true
$document.PrinterSettings.Duplex = [System.Drawing.Printing.Duplex]$env:OWP_DUPLEX
$document.DefaultPageSettings.PaperSize = $size
$document.DefaultPageSettings.Color = ($env:OWP_COLOR -eq 'color')
$script:index = 0
$script:image = $null
$document.add_QueryPageSettings({
  param($from, $e)
  $script:image = Get-PageImage $script:index
  $e.PageSettings.Landscape = ($script:image.Width -gt $script:image.Height)
})
$document.add_PrintPage({
  param($from, $e)
  $area = $e.Graphics.VisibleClipBounds
  $scale = [math]::Min($area.Width / $script:image.Width, $area.Height / $script:image.Height)
  $width = $script:image.Width * $scale
  $height = $script:image.Height * $scale
  $e.Graphics.DrawImage($script:image, [single]($area.X + ($area.Width - $width) / 2),
    [single]($area.Y + ($area.Height - $height) / 2), [single]$width, [single]$height)
  $script:image.Dispose()
  $script:index++
  $e.HasMorePages = $script:index -lt $count
})
$document.Print()
Out-Result @{ ok = $true }`;

const FIND_JOB = `
$job = Get-PrintJob -PrinterName $env:OWP_PRINTER |
  Where-Object { $_.DocumentName -like "$($env:OWP_TOKEN)*" } | Select-Object -First 1`;

export const JOB_STATUS = `${FIND_JOB}
$status = $null
if ($job) { $status = "$($job.JobStatus)" }
Out-Result @{ status = $status }`;

export const CANCEL_JOB = `${FIND_JOB}
if (-not $job) { throw 'The job is no longer in the queue.' }
Remove-PrintJob -PrinterName $env:OWP_PRINTER -ID $job.Id
Out-Result @{ ok = $true }`;
