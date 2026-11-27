#!/bin/sh
# RivWRT 无线看护 init.d 的回归测试（针对 init.d/rivwrt-wifi）。
#
# 用法：  sh Scripts/rivwrt-wifi-test.sh
#
# 被测脚本的职责是把没起来的 AP 拉起来，且【不许改任何用户可见参数】。
# 本测试从 Settings.sh 的 heredoc 里按标记抽取脚本原文（测的就是要上机跑的
# 代码），配 mock（config_* / uci / iw / ubus / logger / reboot）跑 run()。
#
# mock 契约（照真实语义）：
#   config_load/config_foreach/config_get —— 纯 shell 实现，数据来自 fixture
#   （每行 section<TAB>type<TAB>device<TAB>mode<TAB>disabled<TAB>ssid）；
#   config_get sec opt 输出值（空值输出空、退出码 0）。
#   uci —— 只实现 `-q show wireless`（配置未生成时不输出 =wifi-device 行）；
#   一旦被以写动作调用，把动作追加到 log（场景 I 断言从不改配置）。
#   iw dev X info —— 状态文件 air 记录"在广播的接口→SSID"。
#   ubus call network.wireless down/up —— 记录到 log；up 时若 UP_FIXES 含该
#   radio，则把它名下的 AP 接口写回 air（模拟重启后恢复）。
#
# 抽取后把 /sys/class/net 与 /etc/.rivwrt-wifi-rebooted 替换为临时目录下的
# 路径（MSYS 下 [ -e ] 对 /sys 不存在，glob 才能落在可控目录）。

set -u

# 路径归一化照抄 rivwrt-netfix-test.sh：MSYS 下 pwd 返回反斜杠路径，
# 直接点号加载会被当转义符静默失败。
HERE=$(dirname "$0"); HERE=$(cd "$HERE" && pwd | tr '\\\\' '/')
SH="$HERE/Settings.sh"
MOCK="$HERE/.wifi-test.$$"
DB="$MOCK/wireless.db"
AIR="$MOCK/air"
LOG="$MOCK/log"
NET="$MOCK/net"
GUARD="$MOCK/guard"
mkdir -p "$MOCK" "$NET"
mkdir -p "$NET/phy0-ap0" "$NET/phy1-ap0" "$NET/phy2-ap0"
# 不要 trap PIPE（同 netfix 测试：SIGPIPE 会把 trap 当退出信号中断测试）
trap 'rm -rf "$MOCK"' EXIT INT TERM HUP

[ -f "$SH" ] || { echo "找不到 $SH"; exit 1; }

# ── 从 Settings.sh 抽取无线 init.d 正文 ──
SCRIPT="$MOCK/wifi-init.sh"
awk '
	/cat > "\$WIFI_INIT" <<.RIVWRT_WIFI./ { f = 1; next }
	f && /^RIVWRT_WIFI$/ { exit }
	f { print }
' "$SH" > "$SCRIPT"

[ -s "$SCRIPT" ] || { echo "✗ 未能从 Settings.sh 提取 rivwrt-wifi init.d（heredoc 标记变了？）"; exit 1; }
grep -q 'radio_ready' "$SCRIPT" || { echo "✗ 提取内容与预期不符（缺 radio_ready）"; exit 1; }

# 路径替换：/sys/class/net → 临时 net 目录；guard 文件 → 临时路径
sed -e "s|/sys/class/net|$NET|g" -e "s|/etc/.rivwrt-wifi-rebooted|$GUARD|g" \
	"$SCRIPT" > "$SCRIPT.2" && mv "$SCRIPT.2" "$SCRIPT"

# POSIX sh（本测试的运行环境）里 `.` 加载失败会中止整个脚本（特殊内建语义），
# 而被测脚本的 `. /lib/functions.sh` 在开发机上必然失败。抽取副本把它改为
# 条件加载：mock 已提供 config_* 时跳过；设备上 config_get 不存在，行为与
# 原版一致（无条件加载）。仅改抽取副本，生产 init.d 不动。
sed -i 's|^\. /lib/functions\.sh$|command -v config_get >/dev/null 2>\&1 \|\| . /lib/functions.sh|' "$SCRIPT"
grep -q '^command -v config_get' "$SCRIPT" || { echo "✗ dot 加载守卫未生效"; exit 1; }

FAILED=0
ck() { if [ "$2" = "$3" ]; then echo "  ✓ $1"; else echo "  ✗ $1  [期望 '$3' 实际 '$2']"; FAILED=$((FAILED + 1)); fi }

# ── fixture：默认三 radio 各一个启用 AP，SSID 互不相同 ──
# 参数：$1=radio2 的 disabled（默认空） $2=wifinet1 的 disabled（默认空）
gen_db() {
	{
		printf 'radio0\twifi-device\t\t\t\t\n'
		printf 'radio1\twifi-device\t\t\t\t\n'
		printf 'radio2\twifi-device\t\t\t%s\t\n' "${1:-}"
		printf 'wifinet0\twifi-iface\tradio0\tap\t\tRivWRT-5.2G\n'
		printf 'wifinet1\twifi-iface\tradio1\tap\t%s\tRivWRT-2.4G\n' "${2:-}"
		printf 'wifinet2\twifi-iface\tradio2\tap\t\tRivWRT-5.8G\n'
	} > "$DB"
}

# ── mock（必须在 source 被测脚本之前定义：脚本里的 `. /lib/functions.sh`
#    在开发机上不存在，source 失败不致命，函数靠这里提供）──
config_load() { :; }

config_get() {	# $1=section $2=option → 输出值（列：device=3 mode=4 disabled=5 ssid=6）
	awk -F'\t' -v sec="$1" -v opt="$2" '
		BEGIN { split("device mode disabled ssid", nm, " "); nm1 = nm[1]; nm2 = nm[2]; nm3 = nm[3]; nm4 = nm[4]
			col[nm1] = 3; col[nm2] = 4; col[nm3] = 5; col[nm4] = 6 }
		$1 == sec { print $col[opt]; f = 1; exit }
		END { exit !f }
	' "$DB" 2>/dev/null
}

config_foreach() {	# $1=cb $2=type [$3=arg]
	# $3 必须带默认值：enabled_radios 只传 2 参，set -u 下未绑定会让管道子壳
	# 静默退出 → cb 永不执行 → 所有 radio 被"看不见"（场景 A/C 假通过）
	awk -F'\t' -v type="$2" '$2 == type { print $1 }' "$DB" 2>/dev/null | \
		while IFS= read -r SEC; do "$1" "$SEC" "${3:-}"; done
}

uci() {
	if [ "$1" = "-q" ]; then shift; fi
	case "$1" in
	show)
		# 只有配置生成后（uci-ready 存在）才输出 section 声明行
		if [ -f "$MOCK/uci-ready" ]; then
			awk -F'\t' '$2 == "wifi-device" { print "wireless." $1 "=wifi-device" }' "$DB" 2>/dev/null
		fi
		;;
	*)
		# 任何写动作都记录（场景 I 断言写动作数为 0）
		printf 'uci %s\n' "$*" >> "$LOG"
		;;
	esac
}

iw() {	# $1=dev $2=<ifname> $3=info
	# 场景 C 的计数器：phy2-ap0 前 5 次查询查不到，之后"自然起来"
	if [ "$2" = "phy2-ap0" ] && [ -f "$MOCK/count-later" ]; then
		C=$(cat "$MOCK/count" 2>/dev/null || echo 0)
		C=$((C + 1)); printf '%s\n' "$C" > "$MOCK/count"
		if [ "$C" -ge 5 ]; then
			grep -q '^phy2-ap0' "$AIR" 2>/dev/null || \
				printf 'phy2-ap0\tRivWRT-5.8G\n' >> "$AIR"
		fi
	fi
	S=$(awk -F'\t' -v i="$2" '$1 == i { print $2; exit }' "$AIR" 2>/dev/null)
	if [ -n "$S" ]; then
		printf 'Interface %s\n\tssid %s\n\ttype AP\n' "$2" "$S"
	else
		printf 'Interface %s\n\ttype AP\n' "$2"
	fi
}

ubus() {
	[ "$1" = "call" ] || return 0
	case "${3:-}" in
	status) return 0 ;;
	down|up)
		DEV=$(printf '%s' "${4:-}" | sed -n 's/.*"device":"\([^"]*\)".*/\1/p')
		printf '%s %s\n' "$3" "$DEV" >> "$LOG"
		if [ "$3" = "up" ]; then
			case " ${UP_FIXES:-} " in
				*" $DEV "*)
					# 该 radio 名下启用的 AP 写回 air（模拟 hostapd 起来）
					awk -F'\t' -v d="$DEV" \
						'$2 == "wifi-iface" && $3 == d && $4 == "ap" && $5 != "1" { printf "phy%s-ap0\t%s\n", substr(d, 6), $6 }' \
						"$DB" >> "$AIR"
					;;
			esac
		fi
		;;
	esac
}

sleep() { :; }
sync() { :; }
wifi() { :; }
logger() { shift 2; printf '%s\n' "$*" >> "$LOG"; }
reboot() { printf 'REBOOT\n' >> "$LOG"; }

# ── 载入被测脚本（其函数与上面 mock 共存）──
. "$SCRIPT" 2>/dev/null

# 每个场景在子壳里执行（函数已继承），避免 UP_FIXES 等串扰
run_in_sub() { ( run ); }

# air 状态快捷写入（常量按"哪个 radio 缺席"命名）
air_set() { printf '%b' "$1" > "$AIR"; }
AIR_ALL='phy0-ap0\tRivWRT-5.2G\nphy1-ap0\tRivWRT-2.4G\nphy2-ap0\tRivWRT-5.8G\n'
AIR_NO0='phy1-ap0\tRivWRT-2.4G\nphy2-ap0\tRivWRT-5.8G\n'
AIR_NO1='phy0-ap0\tRivWRT-5.2G\nphy2-ap0\tRivWRT-5.8G\n'
AIR_NO2='phy0-ap0\tRivWRT-5.2G\nphy1-ap0\tRivWRT-2.4G\n'
AIR_NO02='phy1-ap0\tRivWRT-2.4G\n'

echo "───────── 场景 A：全部就绪 ─────────"
gen_db; air_set "$AIR_ALL"; : > "$LOG"; : > "$MOCK/uci-ready"
printf x > "$GUARD"   # 预置 guard：就绪时应被清掉
run_in_sub
ck "log 含 无线全部就绪" "$(grep -c '无线全部就绪' "$LOG")" "1"
ck "无 down/up" "$(grep -cE '^(down|up) radio' "$LOG")" "0"
ck "无 REBOOT" "$(grep -c 'REBOOT' "$LOG")" "0"
ck "预置 guard 被删除" "$([ -e "$GUARD" ] && echo y || echo n)" "n"
echo "  ── 场景 I（顺带）：不改用户配置 ──"
ck "uci 写动作数为 0" "$(grep -c '^uci ' "$LOG")" "0"

echo ""
echo "───────── 场景 B：一个未就绪可恢复（radio0）─────────"
gen_db; air_set "$AIR_NO0"; : > "$LOG"; : > "$MOCK/uci-ready"
( UP_FIXES=radio0; run )
ck "恰好一对 down/up radio0" "$(grep -cE '^(down|up) radio0$' "$LOG")" "2"
ck "无其它 radio 的 down/up" "$(grep -cE '^(down|up) radio[12]$' "$LOG")" "0"
ck "无 REBOOT" "$(grep -c 'REBOOT' "$LOG")" "0"
ck "重启后全部就绪" "$(grep -c '串行重启后无线全部就绪' "$LOG")" "1"

echo ""
echo "───────── 场景 C：宽限期内自然起来（radio2 前 5 次查不到）─────────"
gen_db; air_set "$AIR_NO2"; : > "$LOG"; : > "$MOCK/uci-ready"
: > "$MOCK/count-later"
run_in_sub
rm -f "$MOCK/count-later"   # 不清理会泄漏到后续场景，污染 air
ck "无任何 down/up" "$(grep -cE '^(down|up) radio' "$LOG")" "0"
ck "宽限后就绪" "$(grep -c '无线全部就绪' "$LOG")" "1"

echo ""
echo "───────── 场景 D：radio 被用户禁用（不干预、视为就绪）─────────"
gen_db "1"; air_set "$AIR_NO2"; : > "$LOG"; : > "$MOCK/uci-ready"
run_in_sub
ck "无 down radio2" "$(grep -cE '^down radio2$' "$LOG")" "0"
ck "无 up radio2" "$(grep -cE '^up radio2$' "$LOG")" "0"
ck "结果全部就绪" "$(grep -c '无线全部就绪' "$LOG")" "1"

echo ""
echo "───────── 场景 E：iface 被用户禁用（radio1 无 AP，不干预）─────────"
gen_db "" "1"; air_set "$AIR_NO1"; : > "$LOG"; : > "$MOCK/uci-ready"
run_in_sub
ck "无 down radio1" "$(grep -cE '^down radio1$' "$LOG")" "0"
ck "无 up radio1" "$(grep -cE '^up radio1$' "$LOG")" "0"

echo ""
echo "───────── 场景 F：始终不起、无 guard → 兜底重启一次 ─────────"
gen_db; air_set "$AIR_NO0"; : > "$LOG"; : > "$MOCK/uci-ready"
rm -f "$GUARD"   # 显式保证初始无 guard（前面场景可能遗留）
run_in_sub
ck "恰好 1 个 REBOOT" "$(grep -c 'REBOOT' "$LOG")" "1"
ck "guard 被创建" "$([ -e "$GUARD" ] && echo y || echo n)" "y"

echo ""
echo "───────── 场景 G：始终不起、guard 已存在 → 不再重启 ─────────"
gen_db; air_set "$AIR_NO0"; : > "$LOG"; : > "$MOCK/uci-ready"
printf x > "$GUARD"
run_in_sub
ck "无 REBOOT" "$(grep -c 'REBOOT' "$LOG")" "0"
ck "guard 仍在" "$([ -e "$GUARD" ] && echo y || echo n)" "y"
ck "log 说明兜底已用过" "$(grep -c '兜底重启已用过' "$LOG")" "1"

echo ""
echo "───────── 场景 H：两个未就绪 → 串行重启（radio0 在 radio2 之前）─────────"
gen_db; air_set "$AIR_NO02" ; : > "$LOG"; : > "$MOCK/uci-ready"
( UP_FIXES="radio0 radio2"; run )
U0=$(grep -n '^up radio0$' "$LOG" | cut -d: -f1 | head -1)
D2=$(grep -n '^down radio2$' "$LOG" | cut -d: -f1 | head -1)
if [ -n "$U0" ] && [ -n "$D2" ] && [ "$U0" -lt "$D2" ]; then
	echo "  ✓ 串行顺序正确（up radio0 @${U0} 早于 down radio2 @${D2}）"
else
	echo "  ✗ 串行顺序错误 [up radio0@$U0 down radio2@$D2]"; FAILED=$((FAILED + 1))
fi
ck "两个都恢复" "$(grep -c '串行重启后无线全部就绪' "$LOG")" "1"

echo ""
echo "───────── 场景 J：配置迟迟不生成 → 返回非 0，不重启 ─────────"
gen_db; air_set "$AIR_ALL"; : > "$LOG"
rm -f "$MOCK/uci-ready"
run_in_sub; RC=$?
if [ "$RC" != "0" ]; then
	echo "  ✓ 返回非 0（rc=$RC）"
else
	echo "  ✗ 应返回非 0"; FAILED=$((FAILED + 1))
fi
ck "log 含 无线配置未就绪" "$(grep -c '无线配置未就绪' "$LOG")" "1"
ck "无 REBOOT" "$(grep -c 'REBOOT' "$LOG")" "0"

echo ""
if [ "$FAILED" -eq 0 ]; then
	echo "✅ 全部通过"
else
	echo "❌ 失败 $FAILED 项"
	exit 1
fi
