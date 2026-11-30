# Publisher-only. The non-exportable private key stays in the Windows user's key store.
param([Parameter(Mandatory)][ValidateSet("init","sign")]$Action,
      [Parameter(Mandatory)][string]$PublicKey,
      [string]$Payload, [string]$OutputFile,
      [string]$KeyContainer = "PDFNoter-Stable-RS256-v1")
$ErrorActionPreference = "Stop"
$params = New-Object System.Security.Cryptography.CspParameters
$params.ProviderType = 24
$params.KeyContainerName = $KeyContainer
$params.Flags = if ($Action -eq "init") { "UseNonExportableKey" } else { "UseExistingKey" }
$rsa = New-Object System.Security.Cryptography.RSACryptoServiceProvider(3072,$params)
try {
    $modulus = [Convert]::ToBase64String($rsa.ExportParameters($false).Modulus)
    $utf8 = New-Object System.Text.UTF8Encoding($false)
    if ($Action -eq "init") {
        if (Test-Path -LiteralPath $PublicKey) {
            $previous = Get-Content -LiteralPath $PublicKey -Raw | ConvertFrom-Json
            if ($previous.modulus -ne $modulus) { throw "The pinned key already belongs to another publisher." }
        } else {
            [IO.File]::WriteAllText($PublicKey,(@{algorithm="RS256";modulus=$modulus}|ConvertTo-Json -Compress),$utf8)
        }
    } else {
        $pin = Get-Content -LiteralPath $PublicKey -Raw | ConvertFrom-Json
        if ($pin.modulus -cne $modulus) { throw "Publisher key does not match the reader." }
        $bytes = [IO.File]::ReadAllBytes($Payload)
        $sig = $rsa.SignData($bytes, "SHA256")
        $envelope = @{payload=[Convert]::ToBase64String($bytes);signature=[Convert]::ToBase64String($sig)}
        [IO.File]::WriteAllText($OutputFile,($envelope|ConvertTo-Json -Compress),$utf8)
    }
} finally { $rsa.Dispose() }
