# 合成 dtm_merge 用的 9 列合规 CSV
# 输入: intermediate-8col.csv（编号/主要内容/项目/智能体/自由标签/稳定性/时距/状态）
#       shapes-final.tsv（编号<TAB>形态，154 行，仲裁后的最终结果）
# 输出: merge-ready-9col.csv（严格按 schema.columns 顺序）
# 用法: powershell -ExecutionPolicy Bypass -File build-merge.ps1
$ErrorActionPreference = 'Stop'

$dir      = 'G:\program\dsh-SQL\_merge_work'
$src8     = Join-Path $dir 'intermediate-8col.csv'
$shapes   = Join-Path $dir 'shapes-final.tsv'
$out9     = Join-Path $dir 'merge-ready-9col.csv'
$sourceCsv = 'F:\dsh记忆库备份\memory-20261016-100059.csv'

$schemaCols = @('编号','主要内容','形态','项目','智能体','自由标签','稳定性','时距','状态')
$validShapes = @('技能','流程','规则','偏好','事实','模板')
$validStab   = @('观察','稳定','易变')
$validStatus = @('生效','被取代','已归档')

# 1) 读形态表
$shapeMap = @{}
$shapeLines = [System.IO.File]::ReadAllLines($shapes, [System.Text.Encoding]::UTF8)
foreach ($ln in $shapeLines) {
  if ([string]::IsNullOrWhiteSpace($ln)) { continue }
  $parts = $ln -split "`t", 2
  if ($parts.Count -ne 2) { throw "形态表行格式错误: $ln" }
  $shapeMap[$parts[0].Trim()] = $parts[1].Trim()
}
Write-Output "形态表条目数: $($shapeMap.Count)"

# 2) 读 8 列中间数据
$rows8 = Import-Csv -LiteralPath $src8 -Encoding UTF8
Write-Output "中间数据记录数: $($rows8.Count)"

# 3) 合成 9 列（显式属性顺序 = schema 列顺序）
$out = foreach ($r in $rows8) {
  $id = $r.编号.Trim()
  $shape = $shapeMap[$id]
  if (-not $shape) { throw "编号 $id 缺少形态判定" }
  [PSCustomObject]@{
    编号     = $id
    主要内容 = $r.主要内容
    形态     = $shape
    项目     = $r.项目
    智能体   = $r.智能体
    自由标签 = $r.自由标签
    稳定性   = $r.稳定性
    时距     = $r.时距
    状态     = $r.状态
  }
}
$out | Export-Csv -LiteralPath $out9 -NoTypeInformation -Encoding UTF8

# 4) 自检
$chk = Import-Csv -LiteralPath $out9 -Encoding UTF8
$cols = @($chk[0].PSObject.Properties.Name)
Write-Output "输出列顺序: $($cols -join ', ')"
if (($cols -join ',') -ne ($schemaCols -join ',')) { throw '列顺序与 schema 不一致' }

$badShape = @($chk | Where-Object { $validShapes -notcontains $_.形态 })
$badStab  = @($chk | Where-Object { $validStab -notcontains $_.稳定性 })
$badStat  = @($chk | Where-Object { $validStatus -notcontains $_.状态 })
$dupId    = @($chk | Group-Object 编号 | Where-Object { $_.Count -gt 1 })
Write-Output "非法形态=$($badShape.Count) 非法稳定性=$($badStab.Count) 非法状态=$($badStat.Count) 重复编号=$($dupId.Count)"
if ($badShape.Count -or $badStab.Count -or $badStat.Count -or $dupId.Count) { throw '取值校验未通过' }

# 主要内容与源 CSV 逐条严格比对（含换行）
$source = Import-Csv -LiteralPath $sourceCsv -Encoding UTF8
$mm = 0
for ($i = 0; $i -lt $source.Count; $i++) {
  if ($chk[$i].主要内容 -cne $source[$i].内容) { $mm++ }
  if ($chk[$i].编号 -cne $source[$i].id) { $mm++ }
}
Write-Output "与源逐条严格比对不一致数: $mm"
if ($mm) { throw '主要内容/编号与源不一致' }

Write-Output "输出文件: $out9"
Write-Output "字节数: $((Get-Item -LiteralPath $out9).Length)"
Write-Output ''
Write-Output '=== 形态分布 ==='
$chk | Group-Object 形态 | Sort-Object Count -Descending | ForEach-Object { "  {0,-6} {1}" -f $_.Name, $_.Count }
Write-Output '=== 稳定性 / 状态 / 项目 / 智能体 分布 ==='
$chk | Group-Object 稳定性 | ForEach-Object { "  稳定性 {0,-4} {1}" -f $_.Name, $_.Count }
$chk | Group-Object 状态   | ForEach-Object { "  状态   {0,-6} {1}" -f $_.Name, $_.Count }
$chk | Group-Object 项目   | Sort-Object Count -Descending | ForEach-Object { "  项目   {0,-14} {1}" -f $_.Name, $_.Count }
$chk | Group-Object 智能体 | Sort-Object Count -Descending | ForEach-Object { "  智能体 {0,-20} {1}" -f $_.Name, $_.Count }
Write-Output ''
Write-Output 'BUILD OK'
