#!/usr/bin/env bash
# 把本地目录的 .md 交付到 PrivHub（含覆盖、校验和、清回收站）
# 用法: ./deliver.sh <本地目录> <项目名> <目标子目录> [--purge]
set -euo pipefail

SRC="${1:?用法: deliver.sh <本地目录> <项目名> <目标子目录> [--purge]}"
PROJ="${2:?缺项目名}"
DIR="${3:?缺目标子目录}"
PURGE="${4:-}"

BASE="${PRIVHUB_BASE:-http://host.docker.internal:3180}"
TOKEN="${PRIVHUB_TOKEN:-$(cat /tmp/.ph_token 2>/dev/null || true)}"
[ -z "$TOKEN" ] && { echo "✗ 没有 token：设 PRIVHUB_TOKEN 或把 token 写到 /tmp/.ph_token"; exit 1; }

enc(){ node -p "encodeURIComponent(process.argv[1])" "$1"; }

echo "═══ 1. 建目录 $PROJ/$DIR ═══"
# mkdir 的参数是 path（父目录的项目内相对路径），不是 parent。
# 建项目根下的目录时 path 传空字符串；已存在会返回失败，属正常。
PARENT="$(dirname "$DIR")"
[ "$PARENT" = "." ] && PARENT=""
curl -s -X POST -H "authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d "$(node -p 'JSON.stringify({project:process.argv[1],path:process.argv[2],name:process.argv[3]})' "$PROJ" "$PARENT" "$(basename "$DIR")")" \
  "$BASE/privhub/api/mkdir" | head -c 120; echo

echo "═══ 2. 上传 ═══"
ok=0; fail=0
for f in "$SRC"/*.md; do
  name=$(basename "$f")
  # 覆盖：先 delete（进回收站）
  curl -s -X POST -H "authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
    -d "{\"project\":\"$PROJ\",\"path\":\"$DIR/$name\"}" \
    "$BASE/privhub/api/delete" >/dev/null 2>&1 || true
  # 上传：query 参数自行 encodeURIComponent，请求用 POST + 原始字节 body
  URL="$BASE/privhub/api/upload?project=$(enc "$PROJ")&path=$(enc "$DIR")&name=$(enc "$name")"
  r=$(curl -s -X POST -H "authorization: Bearer $TOKEN" \
      -H 'content-type: application/octet-stream' --data-binary "@$f" "$URL")
  if echo "$r" | grep -q '"ok":true'; then ok=$((ok+1)); printf "  ok   %s\n" "$name"
  else fail=$((fail+1)); printf "  FAIL %s → %s\n" "$name" "$(echo "$r" | head -c 150)"; fi
done
echo "  上传: 成功 $ok / 失败 $fail"

echo "═══ 3. 校验和比对 ═══"
bad=0
for f in "$SRC"/*.md; do
  name=$(basename "$f")
  L=$(md5sum "$f" | cut -d' ' -f1)
  R=$(curl -s -G -H "authorization: Bearer $TOKEN" \
      --data-urlencode "project=$PROJ" --data-urlencode "path=$DIR/$name" \
      "$BASE/privhub/api/preview-raw" | md5sum | cut -d' ' -f1)
  if [ "$L" = "$R" ]; then printf "  ✅ %s\n" "$name"; else printf "  ❌ %s\n" "$name"; bad=$((bad+1)); fi
done

if [ "$PURGE" = "--purge" ]; then
  echo "═══ 4. 清回收站 ═══"
  ids=$(curl -s -H "authorization: Bearer $TOKEN" \
        "$BASE/privhub/api/trash-list?project=$(enc "$PROJ")" \
        | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{
            try{for(const t of JSON.parse(s).trash||[])console.log(t.id)}catch{}})')
  n=0
  for id in $ids; do
    curl -s -X POST -H "authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
      -d "{\"id\":\"$id\"}" "$BASE/privhub/api/trash-purge" >/dev/null 2>&1 && n=$((n+1))
  done
  echo "  已彻底清除 $n 条"
fi

[ "$fail" -eq 0 ] && [ "$bad" -eq 0 ] && echo "✅ 全部完成" || { echo "❌ 有失败项"; exit 1; }
