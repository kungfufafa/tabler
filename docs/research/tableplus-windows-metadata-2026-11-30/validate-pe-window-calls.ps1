$ErrorActionPreference='Stop'
Add-Type -AssemblyName System.Reflection.Metadata
$path='C:\Program Files\TablePlus\TablePlus.exe'
$sha=(Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash
if($sha -ne 'F3310CB3A7382E606ECB150E404B743EC299B0D012E984AA641C4BD7AC81BF3F'){throw 'Executable SHA-256 differs from the audited target.'}
$f=[System.IO.File]::OpenRead($path)
$pe=[System.Reflection.PortableExecutable.PEReader]::new($f)
$md=[System.Reflection.Metadata.PEReaderExtensions]::GetMetadataReader($pe)
$inventory=Get-Content (Join-Path $PSScriptRoot 'window-types.json') -Raw | ConvertFrom-Json
$selected=@{}; foreach($t in $inventory.windows){if($t.name -like 'TablePlus.*'){$selected[$t.name]=$true}}
$opcodes=@{}; [System.Reflection.Emit.OpCodes].GetFields([System.Reflection.BindingFlags]'Public,Static') | ForEach-Object {$op=$_.GetValue($null); $opcodes[([int]$op.Value -band 0xffff)]=$op}
$wanted=@('Show','ShowDialog','set_Owner','DragMove','set_Top','set_Left','set_WindowStartupLocation')
$matchesOut=[System.Collections.Generic.List[object]]::new(); $counts=@{}; foreach($n in $wanted){$counts[$n]=0}; $resolved=0; $unresolved=0; $bodyErrors=@(); $boundaryErrors=@(); $typeCount=0; $bodies=0
foreach($th in $md.TypeDefinitions){
  $td=$md.GetTypeDefinition($th); $ns=$md.GetString($td.Namespace); $name=$md.GetString($td.Name); $full=if($ns){$ns+'.'+$name}else{$name}
  if(-not $selected.ContainsKey($full)){continue}; $typeCount++
  foreach($mh in $td.GetMethods()){
    $method=$md.GetMethodDefinition($mh); $methodName=$md.GetString($method.Name); if($method.RelativeVirtualAddress -eq 0){continue}
    try{$body=[System.Reflection.Metadata.PEReaderExtensions]::GetMethodBody($pe,$method.RelativeVirtualAddress); $il=$body.GetILBytes(); $bodies++}catch{$bodyErrors+=($full+'::'+$methodName);continue}
    try {
      $i=0; while($i -lt $il.Length){
        $offset=$i; $key=[int]$il[$i]; $i++; if($key -eq 254){if($i -ge $il.Length){throw 'opcode EOF'}; $key=0xfe00 -bor [int]$il[$i]; $i++}
        if(-not $opcodes.ContainsKey($key)){throw ('unknown opcode 0x{0:x4}' -f $key)}
        $op=$opcodes[$key]; $kind=$op.OperandType.ToString(); $size=switch($kind){ InlineNone {0} {$_ -in 'ShortInlineBrTarget','ShortInlineI','ShortInlineVar'} {1} InlineVar {2} {$_ -in 'InlineI8','InlineR'} {8} ShortInlineR {4} InlineSwitch {if($i+4 -gt $il.Length){throw 'switch EOF'}; 4+4*[BitConverter]::ToInt32($il,$i)} default {4} }
        if($size -lt 0 -or $i+$size -gt $il.Length){throw ('operand EOF at 0x{0:x}' -f $offset)}
        if($kind -eq 'InlineMethod' -and $op.Name -in @('call','callvirt')) {
          $v=[BitConverter]::ToInt32($il,$i); $table=($v -shr 24) -band 255; $row=$v -band 0xffffff
          if($table -eq 10) {try {$mr=$md.GetMemberReference([System.Reflection.Metadata.Ecma335.MetadataTokens]::MemberReferenceHandle($row)); $mn=$md.GetString($mr.Name); if($mr.Parent.Kind.ToString() -eq 'TypeReference'){$tr=$md.GetTypeReference([System.Reflection.Metadata.TypeReferenceHandle]$mr.Parent); $parent=$md.GetString($tr.Namespace)+'.'+$md.GetString($tr.Name); if($parent -eq 'System.Windows.Window' -and $mn -in $wanted){$counts[$mn]++; $matchesOut.Add([pscustomobject]@{type=$full; method=$methodName; il_offset=('0x{0:x}' -f $offset); opcode=$op.Name; target=$parent+'::'+$mn})}; $resolved++}else{$unresolved++}} catch {$unresolved++}}
        }
        $i+=$size
      }
      if($i -ne $il.Length){throw 'invalid boundary'}
    }catch {$boundaryErrors+=($full+'::'+$methodName+': '+$_.Exception.Message)}
  }
}
[pscustomobject]@{types=$typeCount; bodies=$bodies; counts=$counts; memberReferenceResolved=$resolved; memberReferenceNonTypeRefOrUnresolved=$unresolved; bodyErrors=$bodyErrors; boundaryErrors=$boundaryErrors; calls=@($matchesOut)} | ConvertTo-Json -Depth 6
$pe.Dispose();$f.Dispose()


