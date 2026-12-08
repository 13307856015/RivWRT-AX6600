#
# honk —— eBPF 透明代理引擎（honk-core）+ 内嵌 doona 面板
#
# 为什么不照上游 honk/Makefile 走 Rust 源码编译：
#   上游需要 Rust nightly 工具链 + 与 LLVM 版本强绑定的 bpf-linker，还要求
#   预先拉取 doona 前端源码，在 GitHub Action 里既慢又不可靠。
# 这里改为直接取上游 GitHub Release 的 aarch64-musl “full” 预编译包：
#   - 已内嵌 doona Web 面板（默认 http://<路由IP>:9527/）
#   - musl 静态链接，不依赖目标机 libstdc++/libgcc
# 包内 files/（honk.init / honk.config / honk.uci-defaults / config.dae）与上游一致，
# 由 Scripts/Packages.sh 从 daeuniverse/openwrt-packages 整包提取后套用本 Makefile。
#
include $(TOPDIR)/rules.mk

PKG_NAME:=honk
PKG_VERSION:=0.1.0-beta.7
PKG_RELEASE:=1

PKG_SOURCE:=honk-core-v$(PKG_VERSION)-aarch64-unknown-linux-musl-full.tar.gz
PKG_SOURCE_URL:=https://github.com/daeuniverse/honk/releases/download/v$(PKG_VERSION)
PKG_HASH:=27f7ec240766f0147f309dcd46393bb8a20c7661140523a202574d89309e398d
PKG_LICENSE:=GPL-3.0-only

PKG_BUILD_DIR:=$(BUILD_DIR)/honk-$(PKG_VERSION)
PKG_BUILD_PARALLEL:=1

include $(INCLUDE_DIR)/package.mk

define Package/honk
  SECTION:=net
  CATEGORY:=Network
  SUBMENU:=Web Servers/Proxies
  TITLE:=eBPF transparent proxy engine (honk-core) with embedded doona UI
  URL:=https://github.com/daeuniverse/honk
  DEPENDS:=+libstdcpp +kmod-veth +kmod-sched-core +kmod-sched-bpf \
           +kmod-nft-core +kmod-nft-queue +kmod-nfnetlink-queue \
           +kmod-nf-conntrack +v2ray-geoip +v2ray-geosite
endef

define Package/honk/description
 honk-core is an eBPF transparent proxy engine (successor of dae). This package
 ships the upstream prebuilt aarch64 musl binary with the doona UI embedded.
 Requires kernel 6.12+ with BTF and bpffs, and cannot run at the same time as dae.
endef

define Package/honk/conffiles
/etc/config/honk
/etc/honk/config.dae
endef

HONK_BIN:=$(PKG_BUILD_DIR)/honk-core

define Build/Prepare
	$(call Build/Prepare/Default)
	[ -x $(HONK_BIN) ] || find $(PKG_BUILD_DIR) -maxdepth 3 -name honk-core -exec cp -f {} $(HONK_BIN) \;
endef

define Build/Compile
endef

define Package/honk/install
	$(INSTALL_DIR) $(1)/usr/bin
	$(INSTALL_BIN) $(HONK_BIN) $(1)/usr/bin/honk-core
	$(INSTALL_DIR) $(1)/etc/init.d
	$(INSTALL_BIN) ./files/honk.init $(1)/etc/init.d/honk
	$(INSTALL_DIR) $(1)/etc/config
	$(INSTALL_CONF) ./files/honk.config $(1)/etc/config/honk
	$(INSTALL_DIR) $(1)/etc/uci-defaults
	$(INSTALL_BIN) ./files/honk.uci-defaults $(1)/etc/uci-defaults/90-honk-autostart
	$(INSTALL_DIR) $(1)/etc/honk
	$(INSTALL_CONF) ./files/config.dae $(1)/etc/honk/config.dae
	$(INSTALL_DIR) $(1)/lib/upgrade/keep.d
	echo "/etc/honk/data/" > $(1)/lib/upgrade/keep.d/honk
	$(INSTALL_DIR) $(1)/usr/share/honk
	ln -sf ../v2ray/geoip.dat $(1)/usr/share/honk/geoip.dat
	ln -sf ../v2ray/geosite.dat $(1)/usr/share/honk/geosite.dat
endef

$(eval $(call BuildPackage,honk))
