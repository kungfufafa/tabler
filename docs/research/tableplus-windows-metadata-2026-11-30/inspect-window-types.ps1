$tpPath = 'C:\Program Files\TablePlus\TablePlus.exe'
$handler = [ResolveEventHandler]{ param($sender,$e) $name = (New-Object Reflection.AssemblyName($e.Name)).Name + '.dll'; $candidate = Join-Path 'C:\Program Files\TablePlus' $name; if (Test-Path -LiteralPath $candidate) { return [Reflection.Assembly]::ReflectionOnlyLoadFrom($candidate) }; try { return [Reflection.Assembly]::ReflectionOnlyLoad($e.Name) } catch { return $null } }
[AppDomain]::CurrentDomain.add_ReflectionOnlyAssemblyResolve($handler)
$asm = [Reflection.Assembly]::ReflectionOnlyLoadFrom($tpPath)
$errors = 0
try { $types = $asm.GetTypes() } catch [Reflection.ReflectionTypeLoadException] { $types = $_.Exception.Types | Where-Object { $_ }; $errors = $_.Exception.LoaderExceptions.Count }
$types = @($types)
$windows = @($types | Where-Object { try { $_.BaseType.FullName -eq 'System.Windows.Window' } catch { $false } } | ForEach-Object { [pscustomobject]@{ name=$_.FullName; base=$_.BaseType.FullName; token=('0x{0:x8}' -f $_.MetadataToken) } } | Sort-Object name)
[pscustomobject]@{ type_count=$types.Count; loader_error_count=$errors; direct_window_count=$windows.Count; windows=$windows } | ConvertTo-Json -Depth 5
