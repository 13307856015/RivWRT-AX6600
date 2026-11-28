#!/bin/sh
# RivWRT NSS 负载采集脚本的回归测试（针对 usr/libexec/rivwrt/nss-collectd.sh）。
#
# 用法：  sh Scripts/nss-collectd-test.sh
#
# 该采集脚本向 collectd exec 插件的标准输出写一行协议数据。历史 bug：输出行
# 缺 "PUTVAL " 前缀 —— collectd src/exec.c parse_line() 只认 PUTVAL/PUTNOTIF
# 开头的行，其余直接 "Unable to parse command, ignoring line" 丢弃，RRD 永不
# 建立，NSS 页历史图永远空白。本测试抽取 heredoc 原文（测的就是要上机跑的
# 代码），用 debugfs fixture 驱动一次采集，校验输出行的协议形态。
#
# ★ fixture 取设备实测格式（Core 0: + Min/Avg/Max 表头 + 一行百分比），
#   断言取的是 Avg 列（第 2 个字段）而非 Min/Max。

set -u

# 路径形态注意：Windows(MSYS) 下 pwd 返回反斜杠路径，直接用于 shell 加载会被
# 当转义符静默失败，统一归一化成正斜杠（照抄 rivwrt-netfix-test.sh）。
HERE=$(dirname "$0"); HERE=$(cd "$HERE" && pwd | tr '\\\\' '/')
SH="$HERE/Settings.sh"
MOCK="$HERE/.nsscollect-test.$$"
mkdir -p "$MOCK"
# 清理临时目录。**不要 trap PIPE**：被测脚本走管道输出，SIGPIPE 会把 trap 当
# 退出信号中断测试。EXIT 已覆盖正常与中断退出。
trap 'rm -rf "$MOCK"' EXIT INT TERM HUP

[ -f "$SH" ] || { echo "找不到 $SH"; exit 1; }

# ── 从 Settings.sh 抽取采集脚本正文 ──
SCRIPT="$MOCK/collectd.sh"
awk '
	/cat > "\$NSSCOLLECT" <<.RIVWRT_NSSCOLLECT./ { f = 1; next }
	f && /^RIVWRT_NSSCOLLECT$/ { exit }
	f { print }
' "$SH" > "$SCRIPT"

[ -s "$SCRIPT" ] || { echo "✗ 未能从 Settings.sh 提取 nss-collectd.sh（heredoc 标记变了？）"; exit 1; }
grep -q 'PUTVAL' "$SCRIPT" || { echo "✗ 提取内容与预期不符（缺 PUTVAL）"; exit 1; }

# ── debugfs fixture：设备实测格式 ──
FIXTURE="$MOCK/cpu_load_ubi"
printf 'CPU Utilization:\nNote: Averaged over 1 second\nCore 0:\nMin     Avg     Max\n 2%%      7%%      34%%\n' > "$FIXTURE"
# ── ECM fixture：u32 纯数字 ──
printf '46\n' > "$MOCK/ecm_count"

# 把脚本里的 debugfs / ECM 叶子文件替换为 fixture 路径
sed -e "s#^F=/sys/kernel/debug/.*#F=$FIXTURE#" -e "s#^ECM=/sys/kernel/debug/.*#ECM=$MOCK/ecm_count#" \
	"$SCRIPT" > "$SCRIPT.2" && mv "$SCRIPT.2" "$SCRIPT"
grep -q "^F=$FIXTURE\$" "$SCRIPT" || { echo "✗ fixture 路径替换失败"; exit 1; }
grep -q "^ECM=$MOCK/ecm_count\$" "$SCRIPT" || { echo "✗ ECM fixture 路径替换失败"; exit 1; }

# ── 与被测脚本相同的 HOST 推导规则，用于构造期望输出 ──
HOST=$(cat /proc/sys/kernel/hostname 2>/dev/null)
case "$HOST" in ''|*[!a-zA-Z0-9-]*) HOST=localhost ;; esac

# ── 运行一次采集：常驻循环里的首个 sleep 直接退出子壳 ──
OUT="$MOCK/out.txt"
export COLLECTD_INTERVAL=30
run_collect() { : > "$OUT"; ( sleep() { exit 0; }; . "$SCRIPT" ) > "$OUT" 2>&1; }

EXPECT_LOAD="PUTVAL ${HOST}/nss-load/gauge-core0 interval=30 N:7"
EXPECT_CONN="PUTVAL ${HOST}/nss-conn/gauge-accelerated interval=30 N:46"

# ── 情形 1：ECM 正常 → 负载 + 连接数两行 PUTVAL ──
run_collect
LINES=$(wc -l < "$OUT")
if [ "$LINES" != "2" ] || [ "$(sed -n 1p "$OUT")" != "$EXPECT_LOAD" ] || [ "$(sed -n 2p "$OUT")" != "$EXPECT_CONN" ]; then
	echo "✗ 输出不符合 collectd exec 协议（期望负载+连接数两行）："
	echo "  期望: $EXPECT_LOAD"
	echo "        $EXPECT_CONN"
	echo "  实际($LINES 行): $(tr '\n' '|' < "$OUT")"
	exit 1
fi
# 取 Avg 列断言：负载行尾不能是 Min(2) 或 Max(34)
case "$(sed -n 1p "$OUT")" in
	*" 2"|*" 34") echo "✗ 取到了 Min/Max 列而非 Avg：$(sed -n 1p "$OUT")"; exit 1 ;;
esac

# ── 情形 2：ECM 未加载（文件不存在）→ 连接数不输出（RRD 留空洞而非记 0）──
rm "$MOCK/ecm_count"
run_collect
if [ "$(wc -l < "$OUT")" != "1" ] || [ "$(cat "$OUT")" != "$EXPECT_LOAD" ]; then
	echo "✗ ECM 缺失时应只输出负载 1 行，实际："
	cat "$OUT"
	exit 1
fi

# ── 情形 3：ECM 文件内容非数字 → 不输出 ──
printf 'tcp 1 udp 2\n' > "$MOCK/ecm_count"
run_collect
if [ "$(wc -l < "$OUT")" != "1" ] || [ "$(cat "$OUT")" != "$EXPECT_LOAD" ]; then
	echo "✗ ECM 内容非法时应只输出负载 1 行，实际："
	cat "$OUT"
	exit 1
fi

echo "✓ nss-collectd.sh 输出符合 collectd exec 协议（PUTVAL 前缀/interval/Avg 列/连接数）"
