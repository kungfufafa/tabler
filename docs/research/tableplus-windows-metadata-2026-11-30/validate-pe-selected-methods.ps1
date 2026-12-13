$ErrorActionPreference='Stop'
Add-Type -AssemblyName System.Reflection.Metadata
$path='C:\Program Files\TablePlus\TablePlus.exe'
$sha=(Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash
if($sha -ne 'F3310CB3A7382E606ECB150E404B743EC299B0D012E984AA641C4BD7AC81BF3F'){throw 'Executable SHA-256 differs from the audited target.'}
"SHA256 $sha"
$f=[System.IO.File]::OpenRead($path)
$pe=[System.Reflection.PortableExecutable.PEReader]::new($f)
$md=[System.Reflection.Metadata.PEReaderExtensions]::GetMetadataReader($pe)
$opcodes=@{}
[System.Reflection.Emit.OpCodes].GetFields([System.Reflection.BindingFlags]'Public,Static') | ForEach-Object { $op=$_.GetValue($null); $opcodes[([int]$op.Value -band 0xffff)]=$op }
$tokens=@(0x06006f41,0x0600663d,0x0600756e,0x06006f84,0x060072b5)
foreach($token in $tokens) {
  $handle=[System.Reflection.Metadata.Ecma335.MetadataTokens]::MethodDefinitionHandle($token -band 0x00ffffff)
  $def=$md.GetMethodDefinition($handle)
  $body=[System.Reflection.Metadata.PEReaderExtensions]::GetMethodBody($pe,$def.RelativeVirtualAddress)
  $il=$body.GetILBytes()
  "METHOD $($md.GetString($def.Name)) TOKEN 0x$($token.ToString('x8')) LENGTH $($il.Length)"
  $i=0
  while($i -lt $il.Length) {
    $offset=$i; $key=[int]$il[$i]; $i++
    if($key -eq 254) {$key=0xfe00 -bor [int]$il[$i]; $i++}
    if(-not $opcodes.ContainsKey($key)){throw "Unknown opcode $key at $offset"}
    $op=$opcodes[$key]; $kind=$op.OperandType.ToString(); $size=switch($kind){
       InlineNone {0} {$_ -in 'ShortInlineBrTarget','ShortInlineI','ShortInlineVar'} {1} InlineVar {2}
       {$_ -in 'InlineI8','InlineR'} {8} ShortInlineR {4} InlineSwitch {4+4*[BitConverter]::ToInt32($il,$i)} default {4}
    }
    if($i+$size -gt $il.Length){throw "Operand overflow at $offset"}
    $operand=''
    if($size -eq 4){$v=[BitConverter]::ToInt32($il,$i); $operand=('0x{0:x8}' -f ($v -band 0xffffffff)); if($kind -eq 'InlineMethod'){
      $table=($v -shr 24) -band 255; $row=$v -band 0xffffff
      if($table -eq 10){$m=$md.GetMemberReference([System.Reflection.Metadata.Ecma335.MetadataTokens]::MemberReferenceHandle($row)); $operand+=' '+$md.GetString($m.Name)}
      elseif($table -eq 6){$m=$md.GetMethodDefinition([System.Reflection.Metadata.Ecma335.MetadataTokens]::MethodDefinitionHandle($row)); $operand+=' '+$md.GetString($m.Name)}
    } elseif($kind -eq 'InlineField' -and (($v -shr 24) -band 255) -eq 4) {
      $field=$md.GetFieldDefinition([System.Reflection.Metadata.Ecma335.MetadataTokens]::FieldDefinitionHandle($v -band 0xffffff)); $operand+=' '+$md.GetString($field.Name)
    }} elseif($size -eq 1){$operand=('{0:x2}' -f $il[$i])}
    if($op.Name -in @('call','callvirt','newobj','ldftn','ldvirtftn') -or ($token -eq 0x0600756e) -or ($token -eq 0x06006f84 -and $offset -ge 0x90 -and $offset -le 0x120)){ '{0:x4}: {1} {2}' -f $offset,$op.Name,$operand }
    $i+=$size
  }
  if($i -ne $il.Length){throw 'Decoder did not end at body boundary'}
}
$pe.Dispose(); $f.Dispose()

