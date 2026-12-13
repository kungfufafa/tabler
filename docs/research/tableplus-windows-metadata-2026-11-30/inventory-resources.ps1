param(
    [string] $AssemblyPath = 'C:\Program Files\TablePlus\TablePlus.exe',
    [string] $OutputPath = (Join-Path $PSScriptRoot 'baml-resource-keys.txt')
)

# Read PE metadata and resource *names* only. Do not load the assembly or execute target code.
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Reflection.Metadata
$file = [System.IO.File]::OpenRead($AssemblyPath)
$pe = [System.Reflection.PortableExecutable.PEReader]::new($file)
try {
    if (-not $pe.HasMetadata) { throw 'The file does not contain managed metadata.' }
    $md = [System.Reflection.Metadata.PEReaderExtensions]::GetMetadataReader($pe)
    $assembly = $md.GetAssemblyDefinition()
    $manifest = $md.ManifestResources | Where-Object {
        $md.GetString($md.GetManifestResource($_).Name) -eq 'TablePlus.g.resources'
    } | Select-Object -First 1
    if (-not $manifest) { throw 'TablePlus.g.resources was not found.' }
    $res = $md.GetManifestResource($manifest)
    if (-not $res.Implementation.IsNil) { throw 'Expected an embedded resource.' }
    $blob = $pe.GetSectionData($pe.PEHeaders.CorHeader.ResourcesDirectory.RelativeVirtualAddress).GetReader()
    $blob.Offset = [int] $res.Offset
    $length = $blob.ReadInt32()
    $stream = [System.IO.MemoryStream]::new($blob.ReadBytes($length), $false)
    $resources = [System.Resources.ResourceReader]::new($stream)
    try {
        $entries = $resources.GetEnumerator()
        $names = @()
        while ($entries.MoveNext()) { $names += [string] $entries.Key }
        $baml = @($names | Where-Object { $_ -like '*.baml' } | Sort-Object)
        $baml | Set-Content -LiteralPath $OutputPath -Encoding utf8
        [pscustomobject]@{
            Assembly = $md.GetString($assembly.Name)
            Version = $assembly.Version.ToString()
            Sha256 = (Get-FileHash -LiteralPath $AssemblyPath -Algorithm SHA256).Hash
            ResourceCount = $names.Count
            BamlCount = $baml.Count
            Output = $OutputPath
        } | Format-List
    } finally {
        $resources.Dispose()
        $stream.Dispose()
    }
} finally {
    $pe.Dispose()
    $file.Dispose()
}
