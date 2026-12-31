[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [ValidateScript({ Test-Path -LiteralPath $_ -PathType Leaf })]
    [string]$MftProbePath,

    [Parameter(Mandatory = $true)]
    [ValidateScript({ Test-Path -LiteralPath $_ -PathType Leaf })]
    [string]$RtpProbePath
)

$ErrorActionPreference = 'Stop'
$temporaryDirectory = Join-Path ([System.IO.Path]::GetTempPath()) (
    'remoteassist-mft-rtp-' + [guid]::NewGuid().ToString('N')
)
$accessUnitPath = Join-Path $temporaryDirectory 'synthetic-access-unit.h264'

New-Item -ItemType Directory -Path $temporaryDirectory -ErrorAction Stop | Out-Null
try {
    & $MftProbePath '--encode-synthetic' '--write-annex-b' $accessUnitPath
    if ($LASTEXITCODE -ne 0) {
        throw "MFT synthetic encode/export failed with exit code $LASTEXITCODE."
    }

    & $RtpProbePath '--annex-b' $accessUnitPath
    if ($LASTEXITCODE -ne 0) {
        throw "Native RTP loopback failed with exit code $LASTEXITCODE."
    }

    Write-Output 'PASS: one MFT-exported synthetic access unit crossed the isolated RTP loopback.'
}
finally {
    if (Test-Path -LiteralPath $accessUnitPath) {
        Remove-Item -LiteralPath $accessUnitPath -Force -ErrorAction Stop
    }
    if (Test-Path -LiteralPath $temporaryDirectory) {
        Remove-Item -LiteralPath $temporaryDirectory -Force -ErrorAction Stop
    }
}
