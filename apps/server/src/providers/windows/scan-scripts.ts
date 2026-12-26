// Windows Image Acquisition (WIA) automation. Property ids are WIA constants.
export const LIST_SCANNERS = `
$manager = New-Object -ComObject WIA.DeviceManager
$scanners = @(foreach ($info in $manager.DeviceInfos) {
  if ($info.Type -eq 1) { @{ id = $info.DeviceID; name = "$($info.Properties.Item('Name').Value)" } }
})
Out-Result @{ scanners = $scanners }`;

const CONNECT = `
$manager = New-Object -ComObject WIA.DeviceManager
$found = $null
foreach ($info in $manager.DeviceInfos) { if ($info.DeviceID -eq $env:OWP_DEVICE) { $found = $info } }
if (-not $found) { Out-Result @{ error = 'scanner-missing' }; return }
$device = $found.Connect()
$item = $device.Items.Item(1)
function Find-Property($owner, $id) {
  foreach ($property in $owner.Properties) { if ($property.PropertyID -eq $id) { return $property } }
}`;

export const SCANNER_CAPABILITIES = `${CONNECT}
$resolutions = $null
$dpi = Find-Property $item 6147
if ($dpi) {
  if ($dpi.SubType -eq 2) { $resolutions = @($dpi.SubTypeValues | ForEach-Object { [int]$_ }) }
  elseif ($dpi.SubType -eq 1) {
    $resolutions = @{ min = [int]$dpi.SubTypeMin; max = [int]$dpi.SubTypeMax; step = [int]$dpi.SubTypeStep }
  }
}
$dataTypes = $null
$type = Find-Property $item 4103
if ($type -and $type.SubType -eq 2) { $dataTypes = @($type.SubTypeValues | ForEach-Object { [int]$_ }) }
$width = Find-Property $device 3074
$height = Find-Property $device 3075
$bed = $null
if ($width -and $height) { $bed = @{ width = [int]$width.Value; height = [int]$height.Value } }
Out-Result @{ resolutions = $resolutions; dataTypes = $dataTypes; bed = $bed }`;

export const SCAN = `${CONNECT}
function Set-Value($id, $value) {
  $property = Find-Property $item $id
  if ($property) { $property.Value = [int]$value }
}
function Set-Extent($id, $bedId, $dpi) {
  $property = Find-Property $item $id
  $bed = Find-Property $device $bedId
  if (-not $property -or -not $bed) { return }
  $value = [int][math]::Floor($bed.Value * $dpi / 1000)
  if ($property.SubType -eq 1) { $value = [math]::Min($value, $property.SubTypeMax) }
  $property.Value = [int]$value
}
$dpi = [int]$env:OWP_DPI
Set-Value 6146 $env:OWP_INTENT
Set-Value 6147 $dpi
Set-Value 6148 $dpi
Set-Value 6149 0
Set-Value 6150 0
Set-Extent 6151 3074 $dpi
Set-Extent 6152 3075 $dpi
$image = $item.Transfer('{B96B3CAB-0728-11D3-9D7B-0000F81EF32E}')
Add-Type -AssemblyName System.Drawing
$raw = "$env:OWP_OUTPUT.bmp"
try {
  $image.SaveFile($raw)
  $bitmap = New-Object System.Drawing.Bitmap $raw
  $bitmap.SetResolution($dpi, $dpi)
  $bitmap.Save($env:OWP_OUTPUT, [System.Drawing.Imaging.ImageFormat]::Png)
  $bitmap.Dispose()
} finally { Remove-Item -LiteralPath $raw -ErrorAction SilentlyContinue }
Out-Result @{ ok = $true }`;
