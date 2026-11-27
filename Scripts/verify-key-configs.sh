#!/bin/sh
# 校验 make defconfig 之后的 .config。
# kconfig 对不存在或依赖不满足的符号是【静默丢弃】，编译照样成功，只是固件里少包
# —— 必须显式拦下。
# 用法：在源码树根、make defconfig 之后运行；由 WRT-CORE.yml / WRT-PKG-TEST.yml 调用。
LIST="$(dirname "$0")/key-configs.txt"
[ -f .config ] || { echo "::error::未找到 .config，需在 make defconfig 之后运行" >&2; exit 1; }
[ -f .config.seed ] || { echo "::error::未找到 .config.seed（需在 Settings.sh 之后、make defconfig 之前生成）" >&2; exit 1; }
[ -f "$LIST" ] || { echo "::error::未找到清单 $LIST" >&2; exit 1; }
FAILED=0
INTENT=$(mktemp)

# 第一层：全量意图校验。seed 里同一符号出现多次时 kconfig 取最后一次赋值，这里取同样口径。
awk -F= '!/^#/ && $1 ~ /^CONFIG_PACKAGE_[A-Za-z0-9_-]+$/ { last[$1] = $2 }
	END { for (k in last) if (last[k] == "y") print k }' .config.seed | sort > "$INTENT"
while IFS= read -r KEY; do
	[ -n "$KEY" ] || continue
	if ! grep -q "^$KEY=y\$" .config; then
		echo "MISS $KEY （Config 里声明了 =y，但未入选：包不存在或依赖不满足）"
		FAILED=1
	fi
done < "$INTENT"
echo "意图校验：共检查 $(wc -l < "$INTENT") 个声明为 =y 的包"
rm -f "$INTENT"

# 第二层：关键清单校验（只放靠依赖链拉入、或不在 CONFIG_PACKAGE_ 前缀下的符号）
while IFS= read -r KEY; do
	case "$KEY" in ''|'#'*) continue ;; esac
	if grep -q "^$KEY=y\$" .config; then
		echo "OK   $KEY=y"
	else
		echo "MISS $KEY （依赖不满足或符号不存在）"
		FAILED=1
	fi
done < "$LIST"

if [ "$FAILED" != "0" ]; then
	echo "::error::配置校验未通过，先修配置再编译" >&2
	exit 1
fi
