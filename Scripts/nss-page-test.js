#!/usr/bin/env bun
/*
 * RivWRT NSS 加速页面的回归测试。
 *
 * 用法：  bun Scripts/nss-page-test.js
 *
 * 它直接从 Settings.sh 的 heredoc 里取出 nss.js 源码来跑，不需要先构建固件 ——
 * 所以改完 Settings.sh 就能立刻验证，不必等云编译。
 *
 * 为什么值得留这个文件：这个页面的 bug 几乎全在【动态行为与边界】上，静态看
 * 代码都"像对的"。以下都是实际出过的问题，每一条都有对应的断言：
 *   ① draw() 清空 svg 后没把 bindHover() 建的准星/圆点挂回去
 *      → 页面停留 5 秒后悬停十字线永久消失，且不报错
 *   ② monotone() 在样本数 <2 时返回空串、xOf() 以 (n-1) 作分母
 *      → 单点历史产出 d=" LNaN,… LNaN,… Z"，整条曲线画不出来
 *   ③ readStatus() 无条件吞掉错误
 *      → ACL 失效/脚本缺失只表现为"图表一直空着"，提示却说"等待约 30 秒"
 *   ④ conns 数据源按"纯数字"解析，而 ECM 实际给的是
 *      "tcp X udp Y other Z total W" 文本 → 页面永远显示 "—"
 * 仪表台改版后新增覆盖（A–K 保留，L–Q 新增）：
 *   L 连接类型明细（TCP/UDP/其它，缺一或空串都显示 —）
 *   M 状态一致性提示（纯函数 + 渲染路径）
 *   N 60 秒实时走势（12 点上限、末点圆、失败轮不入列）
 *   O 双图十字线联动（同 x、时间戳错开时隐藏、按时间不按索引对齐）
 *   P 轮询策略（5s live / 30s 全量 / 切范围立即全量 / live 不清历史）
 *   Q 硬件转发吞吐（前端差分、量级换算、计数回退、非法输入）
 */

import { readFileSync } from 'fs';
import { dirname } from 'path';

const here = import.meta.dir ?? dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const shPath = process.argv[2] ?? `${here}/Settings.sh`;

/* ── 从 Settings.sh 的 heredoc 取 nss.js ── */
function extractPageSource(sh) {
	const norm = sh.replace(/\r\n/g, '\n');
	const m = norm.match(
		/cat > \$PKGDIR\/root\/www\/luci-static\/resources\/view\/rivwrt\/nss\.js <<'EOF'\n([\s\S]*?)\nEOF\n/
	);
	if (!m) throw new Error(`未能从 ${shPath} 提取 nss.js（heredoc 标记变了？）`);
	return m[1];
}

const src = extractPageSource(readFileSync(shPath, 'utf8'));

/* ── 最小 DOM stub ──
   只需要 el.appendChild/removeChild/children/attrs/textContent/classList/
   style/addEventListener —— 够 render()/apply()/draw()/hoverAt() 跑完即可。 */
class El {
	constructor(tag) {
		this.tagName = tag; this.children = []; this.attrs = {}; this._text = ''; this.parentNode = null;
		this.style = {};   // 气泡定位（hoverAt）会写 style.left/top
	}
	get className() { return this.attrs['class'] || ''; }
	set className(v) { this.attrs['class'] = v; }
	get classList() {
		const self = this, list = () => (self.attrs['class'] || '').split(/\s+/).filter(Boolean);
		return {
			toggle(n, on) {
				const c = list(), has = c.indexOf(n) >= 0, want = on === undefined ? !has : !!on;
				if (want && !has) c.push(n);
				if (!want && has) c.splice(c.indexOf(n), 1);
				self.attrs['class'] = c.join(' ');
			},
			contains: (n) => list().indexOf(n) >= 0,
			add(n) { if (!list().includes(n)) self.attrs['class'] = list().concat(n).join(' '); },
			remove(n) { self.attrs['class'] = list().filter((x) => x !== n).join(' '); }
		};
	}
	get textContent() { return this._text; }
	set textContent(v) { this._text = String(v); }
	get firstChild() { return this.children[0] || null; }
	setAttribute(k, v) { this.attrs[k] = String(v); }
	getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; }
	removeAttribute(k) { delete this.attrs[k]; }
	appendChild(c) { c.parentNode = this; this.children.push(c); return c; }
	removeChild(c) { const i = this.children.indexOf(c); if (i >= 0) this.children.splice(i, 1); return c; }
	addEventListener() {}
	querySelector() { return null; }
	getBoundingClientRect() { return { left: 0, top: 0, width: 940, height: 238 }; }
}
const document = { createElementNS: (ns, tag) => new El(tag) };

function E(tag, attrs, children) {
	const el = new El(tag);
	if (attrs) for (const k in attrs) {
		el.attrs[k] = attrs[k];
		/* 复刻 luci-base 的 dom.attr()：函数值走 addEventListener(key, fn)，
		   非函数值走 setAttribute。我们的 stub 是 El.addEventListener 空实现，
		   所以这里额外把处理器存进 el.handlers，供断言检查绑定是否真的发生
		   （否则"按钮挂了 click"这类断言会因 attrs 里看不到而误判）。 */
		if (typeof attrs[k] === 'function') {
			(el.handlers || (el.handlers = {}))[k] = attrs[k];
		}
	}
	(function add(c) {
		if (c === null || c === undefined || c === false || c === true) return;
		if (Array.isArray(c)) return c.forEach(add);
		if (typeof c === 'object') return void el.appendChild(c);
		el._text += String(c);
	})(children);
	return el;
}

/* LuCI 把 format() 挂在 String.prototype 上（luci.js 的 _() 返回普通字符串） */
String.prototype.format = function (...a) {
	let i = 0;
	return String(this).replace(/%[sd%]/g, (m) => (m === '%%' ? '%' : String(a[i++])));
};

const ui = {
	createHandlerFn: (ctx, f, ...bound) => function (...more) {
		return (typeof f === 'function' ? f : ctx[f]).apply(ctx, bound.concat(more));
	},
	/* 注意签名：addNotification(title, content, type) */
	addNotification: (title, content, type) => {
		ui._notes.push({
			text: content && content.textContent !== undefined ? content.textContent : String(content),
			type
		});
	},
	_notes: []
};
ui.Checkbox = function (value, options) { this.value = value; this.options = options || {}; };
ui.Checkbox.prototype.render = function () {
	const frame = new El('div'); frame.attrs['class'] = 'cbi-checkbox';
	const input = new El('input'); frame.appendChild(input);
	this._input = input; this.node = frame;
	return frame;
};
ui.Checkbox.prototype.setValue = function (v) { this._input.checked = (v == this.value); };
ui.Checkbox.prototype.isChecked = function () { return this._input.checked; };

/* ── rpc stub：按第二参数分流（live=仅实时 / 其他=全量），并记录每次形参 ── */
let STATUS_FULL = '', STATUS_LIVE = '', EXEC_FAIL = false;
const execCalls = [];
const rpc = {
	declare: (o) => function (...args) {
		if (o.object === 'file' && o.method === 'exec') {
			if (EXEC_FAIL) return Promise.reject(new Error('Access denied'));
			if (args[0] === '/usr/libexec/rivwrt/nss-status') {
				// 页面传的 params 是数组（[range]），记录成标量便于断言
				const p = Array.isArray(args[1]) ? String(args[1][0]) : String(args[1]);
				execCalls.push(p);
				return Promise.resolve({ code: 0, stdout: (p === 'live' ? STATUS_LIVE : STATUS_FULL), stderr: '' });
			}
			return Promise.resolve({ code: 0, stdout: '', stderr: '' });
		}
		if (o.object === 'rc') return Promise.resolve(0);
		return Promise.resolve(null);
	}
};

/* 设全量输出；STATUS_LIVE 同步派生：去掉历史行（live 模式后端不回历史） */
function setStatus(text) {
	STATUS_FULL = text;
	STATUS_LIVE = text.split('\n').filter((l) => !/^(hist|hist_conn)=/.test(l)).join('\n');
}

/* poll stub：记录注册的间隔与回调，供断言（轮询是这页唯一的持续行为） */
const poll = {
	calls: [],
	add(fn, interval) { poll.calls.push({ fn, interval }); }
};

const page = new Function('view', 'poll', 'rpc', 'dom', 'ui', 'E', '_', 'L', 'document', src)(
	{ extend: (o) => o }, poll, rpc, {}, ui, E, (s) => s,
	{ bind: (f, c) => f.bind(c) }, document
);

/* ── 断言工具 ── */
const fails = [];
const check = (name, ok, extra) => {
	if (!ok) fails.push(name);
	console.log((ok ? '  ✓ ' : '  ✗ ') + name + (!ok && extra !== undefined ? `  [${extra}]` : ''));
};

const svgHasCross = (svg) => svg.children.some((c) => c.tagName === 'line' && c.attrs['stroke-dasharray'] === '3 3');
const svgHasHoverDot = (svg) =>
	svg.children.some((c) => c.tagName === 'circle' && c.attrs.r === '4' && c.attrs.visibility === 'hidden');
const svgPaths = (svg) => svg.children.filter((c) => c.tagName === 'path');
/* 空状态提示：居中且 y = viewBox 高度 / 2。不能只按 text-anchor=middle 找 ——
   有数据时时间轴中间三个标签（frac .25/.5/.75）也是 middle。
   midY：负载图 190/2=95；连接数图 150/2=75。 */
const svgEmptyText = (svg, midY) =>
	(svg.children.find((c) =>
		c.tagName === 'text' && c.attrs['text-anchor'] === 'middle' && Number(c.attrs.y) === midY
	) || {}).textContent || '';
const walk = (n, out = []) => { out.push(n); n.children.forEach((c) => walk(c, out)); return out };
/* 按词匹配 class：'rw-strip'（容器）不应被当成 'rw-stat'（卡片）等前缀误判 */
const hasClass = (el, cls) => new RegExp(`\\b${cls}\\b`).test(el.className);

/* nss-status 在健康状态下的输出（与脚本内各 echo 的格式一致） */
const HEALTHY = [
	'ecm=running', 'autostart=1', 'freq=748.8', 'freqlevel=mid', 'stats=ok', 'load_0=5.0'
];
const HIST3 = ['hist=1757800000:5.0,1757800030:7.5,1757800060:6.0'];
const HISTC3 = ['hist_conn=1757800000:40.0,1757800030:46.0,1757800060:44.0'];
const TYPES = ['conns_tcp=10', 'conns_udp=30', 'conns_other=2'];
/* 健康态最小全量：双历史序列齐全，无 conns / 类型 / fwbytes（对应字段显示 —） */
const base = () => HEALTHY.concat(HIST3, HISTC3).join('\n') + '\n';
/* 常用全量：带连接数 / 类型明细 / 转发字节。extra 里写同名字段可覆盖默认值
   （readStatus 按出现顺序赋值，后者覆盖前者），如 full(['freqlevel=high'])。 */
const full = (extra) =>
	HEALTHY.concat(['conns=42'], TYPES, ['fwbytes=1000000000'], extra || [], HIST3, HISTC3).join('\n') + '\n';

(async () => {
	console.log('═══ A. 轮询后悬停层仍在（缺陷①：draw 清空 svg 后未补挂）');
	setStatus(base());
	page.render(await page.load());
	check('render 后准星在', svgHasCross(page.svg));
	check('render 后圆点在', svgHasHoverDot(page.svg));
	check('render 后连接数图准星在', svgHasCross(page.svgConn));
	check('render 后连接数图圆点在', svgHasHoverDot(page.svgConn));
	await page.refresh();
	check('轮询 1 次后准星仍在', svgHasCross(page.svg));
	check('轮询 1 次后圆点仍在', svgHasHoverDot(page.svg));
	check('准星 parentNode 未断链', page.svg.children.some((c) => c === page.cross && c.parentNode === page.svg));
	await page.refresh(); await page.refresh();
	check('轮询 3 次后准星仍在', svgHasCross(page.svg));
	check('轮询 3 次后连接数图准星仍在', svgHasCross(page.svgConn));
	check('连接数图准星未断链', page.crossConn.parentNode === page.svgConn);
	check('悬停层叠在绘图元素之上', page.svg.children.indexOf(page.cross) > page.svg.children.indexOf(svgPaths(page.svg)[0]));

	console.log('═══ B. 单点历史不产生非法坐标（缺陷②：NaN）');
	setStatus(HEALTHY.concat(['hist=1757800000:5.0', 'hist_conn=1757800000:40.0']).join('\n') + '\n');
	page.st = await page.load(); page.parseHist(page.st); page.draw();
	const dsOne = svgPaths(page.svg).map((p) => p.attrs.d || '');
	check('路径无 NaN/Infinity', !dsOne.some((d) => /NaN|Infinity/.test(d)), JSON.stringify(dsOne).slice(0, 80));
	const single = page.svg.children.filter((c) => c.tagName === 'circle' && c.attrs.r === '4.5');
	check('画出了单点标记', single.length === 1);
	check('单点坐标有限', single.length === 1 && isFinite(+single[0].attrs.cx) && isFinite(+single[0].attrs.cy));
	check('单点时不画叠在一起的刻度',
		page.svg.children.filter((c) => c.tagName === 'text' && /^\d{2}:\d{2}/.test(c.textContent)).length === 0);
	const dsOneC = svgPaths(page.svgConn).map((p) => p.attrs.d || '');
	check('连接数图路径无 NaN/Infinity', !dsOneC.some((d) => /NaN|Infinity/.test(d)), JSON.stringify(dsOneC).slice(0, 80));
	const singleC = page.svgConn.children.filter((c) => c.tagName === 'circle' && c.attrs.r === '4.5');
	check('连接数图画出了单点标记', singleC.length === 1);

	console.log('═══ C. 多点恢复正常曲线');
	setStatus(HEALTHY.concat(['hist=1757800000:5.0,1757800030:7.5', 'hist_conn=1757800000:40.0,1757800030:46.0']).join('\n') + '\n');
	page.st = await page.load(); page.parseHist(page.st); page.draw();
	const dsTwo = svgPaths(page.svg).map((p) => p.attrs.d || '');
	check('曲线路径非空且无 NaN', dsTwo.length === 2 && dsTwo.every((d) => d && !/NaN/.test(d)));
	check('曲线为贝塞尔 C 段', dsTwo.some((d) => /C/.test(d)));
	const dsTwoC = svgPaths(page.svgConn).map((p) => p.attrs.d || '');
	check('连接数图面积路径无 NaN', dsTwoC.length === 1 && dsTwoC.every((d) => d && !/NaN/.test(d)),
		JSON.stringify(dsTwoC).slice(0, 80));
	check('连接数图为直线折线（polyline，计数不做插值）',
		page.svgConn.children.some((c) => c.tagName === 'polyline'));

	console.log('═══ D. 采集失败不再静默（缺陷③）');
	EXEC_FAIL = true; ui._notes.length = 0;
	page.st = await page.load(); page.parseHist(page.st); page.draw(); page.apply();
	check('失败时弹出一次通知', ui._notes.length === 1, '次数 ' + ui._notes.length);
	check('通知含失败原因', /Access denied/.test(ui._notes[0] ? ui._notes[0].text : ''), ui._notes[0]?.text);
	check('通知级别为 error', ui._notes[0] && ui._notes[0].type === 'error');
	await page.refresh(); await page.refresh();
	check('后续轮询不重复弹通知', ui._notes.length === 1, '次数 ' + ui._notes.length);
	check('空图提示指向失败而非"等待 30 秒"', /失败/.test(svgEmptyText(page.svg, 95)), svgEmptyText(page.svg, 95));
	check('连接数图空态同样指向失败', /失败/.test(svgEmptyText(page.svgConn, 75)), svgEmptyText(page.svgConn, 75));
	EXEC_FAIL = false; ui._notes.length = 0;
	page.st = await page.load(); page.apply();
	check('恢复后不再提示', ui._notes.length === 0);

	console.log('═══ E. debugfs 不可用与"尚未采到"要区分');
	setStatus(['ecm=running', 'autostart=1', 'freq=748.8', 'freqlevel=mid', 'stats=unavailable'].join('\n') + '\n');
	page.st = await page.load(); page.parseHist(page.st); page.draw();
	check('提示指明 debugfs 原因', /debugfs/.test(svgEmptyText(page.svg, 95)), svgEmptyText(page.svg, 95));

	setStatus(['ecm=stopped', 'autostart=1', 'freq=748.8', 'freqlevel=mid', 'stats=ok'].concat(HIST3).join('\n') + '\n');
	page.st = await page.load(); page.parseHist(page.st); page.draw();
	check('连接数空态：停用时说明原因', /加速已停用/.test(svgEmptyText(page.svgConn, 75)), svgEmptyText(page.svgConn, 75));

	setStatus(HEALTHY.concat(HIST3).join('\n') + '\n');   // 无 hist_conn = 尚未采到
	page.st = await page.load(); page.parseHist(page.st); page.draw();
	check('连接数空态：ECM 在跑但尚未采到', /30 秒/.test(svgEmptyText(page.svgConn, 75)), svgEmptyText(page.svgConn, 75));
	check('有数据时不出现空图提示', svgEmptyText(page.svg, 95) === '', svgEmptyText(page.svg, 95));

	console.log('═══ F. 频率档位按钮');
	page.st = await page.load(); page.apply();
	check('恰好 2 个档位按钮', page.modeEl.children.length === 2);
	check('标签为 748.8/1497.6 MHz',
		page.modeEl.children[0].textContent === '748.8 MHz' && page.modeEl.children[1].textContent === '1497.6 MHz');
	check('按钮类含 btn', page.modeEl.children.every((b) => /\bbtn\b/.test(b.className)));
	/* ★ 回归：曾用 ui.createHandlerFn(self, function () {...}) —— 该工厂内部读
	   arguments[args.length].currentTarget，传匿名函数时为 undefined → 抛 TypeError，
	   点击完全无反应。故这里断言 click 是自带事件处理的普通函数：能接收 ev 且自行
	   做禁用/恢复，不依赖外部工厂。
	   判定方式：给一个假的 ev（含 currentTarget）调用它，若抛错或没消费 ev 即失败。 */
	check('档位按钮 click 自带事件处理（不依赖 createHandlerFn）', page.modeEl.children.every((b) => {
		if (typeof b.attrs.click !== 'function') return false;
		if (b.attrs.click.length < 1) return false;      // 未声明 ev 形参
		const fake = { currentTarget: b, preventDefault() {} };
		try {
			const r = b.attrs.click(fake);
			if (r && typeof r.then === 'function') r.catch(() => {});
			return true;
		} catch (e) { return false; }
	}));
	check('type=button（不误触发表单提交）', page.modeEl.children.every((b) => b.attrs.type === 'button'));
	check('mid 档高亮', page.modeBtn.mid.classList.contains('cbi-button-action'));
	check('high 档未高亮', !page.modeBtn.high.classList.contains('cbi-button-action'));
	check('未用 [disabled] 标当前档（主题会给它加 opacity，像失效）',
		page.modeEl.children[0].getAttribute('disabled') === null);
	page.st = Object.assign({}, page.st, { freqlevel: 'high' }); page.apply();
	check('切 high 后高亮反转',
		page.modeBtn.high.classList.contains('cbi-button-action') &&
		!page.modeBtn.mid.classList.contains('cbi-button-action'));
	check('classList 切换未抹掉 btn 类', page.modeBtn.high.className.split(/\s+/).includes('btn'));

	console.log('═══ G. 加速连接数（缺陷④：数据源是文本而非纯数字）');
	setStatus(full(['conns=1234']));
	page.st = await page.load(); page.apply();
	check('有值时显示数值', page.connEl.textContent === '1234', page.connEl.textContent);
	setStatus(full(['conns=0']));
	page.st = await page.load(); page.apply();
	check('为 0 时显示 0（而非 —）', page.connEl.textContent === '0', page.connEl.textContent);
	setStatus(base());     // 无 conns 行 = ECM 未加载
	page.st = await page.load(); page.apply();
	check('取不到时显示 —（而非 0）', page.connEl.textContent === '—', page.connEl.textContent);
	setStatus(full(['conns=']));
	page.st = await page.load(); page.apply();
	check('空值显示 —', page.connEl.textContent === '—', page.connEl.textContent);

	console.log('═══ H. 数据源字段与页面消费点一一对齐');
	const emitted = ['ecm', 'autostart', 'freq', 'freqlevel', 'stats', 'conns',
		'conns_tcp', 'conns_udp', 'conns_other', 'fwbytes', 'hist', 'hist_conn'];
	const unused = emitted.filter((k) => !new RegExp('(st|this\\.st)\\.' + k).test(src));
	check('无页面未消费的输出字段', unused.length === 0, unused.join(', '));

	console.log('═══ I. 基础状态渲染');
	setStatus(full());
	page.st = await page.load(); page.parseHist(page.st); page.draw(); page.apply();
	check('徽章=运行中', page.tagTxt.textContent === '运行中', page.tagTxt.textContent);
	check('硬件加速开关选中', page.cbRun.isChecked() === true);
	check('自启开关选中', page.cbAuto.isChecked() === true);
	check('频率读数=748.8', page.freqEl.textContent === '748.8', String(page.freqEl.textContent));
	check('实时负载=5.0', page.nowEl.textContent === '5.0', String(page.nowEl.textContent));
	check('历史点解析 3 个', page.hist.length === 3, String(page.hist.length));
	check('连接数历史点解析 3 个', page.histConn.length === 3, String(page.histConn.length));
	check('档位小字=mid', page.freqSubEl.textContent === '当前档位 mid · 748.8 MHz', page.freqSubEl.textContent);
	setStatus(full(['freqlevel=high']));
	page.st = await page.load(); page.apply();
	check('档位小字=high', page.freqSubEl.textContent === '当前档位 high · 1497.6 MHz', page.freqSubEl.textContent);

	console.log('═══ J. 仪表台 DOM 结构');
	setStatus(full());
	const res = page.render(await page.load());
	const nodes = walk(res);
	const labels = nodes.filter((n) => n.tagName === 'em').map((n) => n.textContent);
	const units = nodes.filter((n) => n.tagName === 'u').map((n) => n.textContent);
	check('状态条 4 格', nodes.filter((n) => hasClass(n, 'rw-stat')).length === 4);
	check('四个状态格标签齐全',
		['加速连接', '硬件转发吞吐', '核心负载', 'NSS 频率'].every((l) => labels.includes(l)),
		JSON.stringify(labels));
	check('控制卡恰 1 个', nodes.filter((n) => hasClass(n, 'rw-ctl-card')).length === 1);
	const ctl = nodes.find((n) => hasClass(n, 'rw-ctl-card'));
	const inside = walk(ctl);
	check('控制卡内恰 2 个开关', inside.filter((n) => hasClass(n, 'cbi-checkbox')).length === 2,
		String(inside.filter((n) => hasClass(n, 'cbi-checkbox')).length));
	check('控制卡内恰 2 个档位按钮', inside.filter((n) => hasClass(n, 'btn')).length === 2,
		String(inside.filter((n) => hasClass(n, 'btn')).length));
	const det = nodes.find((n) => n.tagName === 'details');
	check('存在「关于 NSS 加速」折叠块',
		!!det && !!walk(det).find((n) => n.tagName === 'summary' && n.textContent === '关于 NSS 加速'));
	check('连接数元素在 DOM 树中', nodes.includes(page.connEl));
	check('连接数容器为 .rw-v', page.connEl.parentNode && page.connEl.parentNode.className === 'rw-v');
	check('单位含 条/%/MHz', ['条', '%', 'MHz'].every((u) => units.includes(u)), JSON.stringify(units));

	console.log('═══ L. 连接类型明细');
	setStatus(full(['conns_tcp=10', 'conns_udp=20', 'conns_other=3']));
	page.st = await page.load(); page.apply();
	check('三类型齐全时显示明细',
		page.connSubEl.textContent === 'TCP 10 · UDP 20 · 其它 3', page.connSubEl.textContent);
	setStatus(HEALTHY.concat(['conns=42', 'conns_tcp=10', 'conns_udp=20'], HIST3, HISTC3).join('\n') + '\n');
	page.st = await page.load(); page.apply();
	check('缺任一类型显示 —', page.connSubEl.textContent === '—', page.connSubEl.textContent);
	setStatus(full(['conns_tcp=']));   // 空串覆盖默认值 → 视为取不到
	page.st = await page.load(); page.apply();
	check('类型为空串显示 —', page.connSubEl.textContent === '—', page.connSubEl.textContent);

	console.log('═══ M. 状态一致性提示');
	const okSt = { ecm: 'running', autostart: '1', stats: 'ok', conns: '5' };
	check('健康态无提示', page.hints(okSt).length === 0);
	const h1 = page.hints(Object.assign({}, okSt, { autostart: '0' }));
	check('跑着但没自启 → 1 条 warn 含「自启」',
		h1.length === 1 && h1[0][0] === 'warn' && /自启/.test(h1[0][1]), JSON.stringify(h1));
	const h2 = page.hints(Object.assign({}, okSt, { ecm: 'stopped' }));
	check('停着但自启开着 → 1 条 warn', h2.length === 1 && h2[0][0] === 'warn', JSON.stringify(h2));
	const h3 = page.hints(Object.assign({}, okSt, { stats: 'unavailable' }));
	check('统计接口不可用 → 1 条 warn',
		h3.length === 1 && h3[0][0] === 'warn' && /统计接口/.test(h3[0][1]), JSON.stringify(h3));
	const h4 = page.hints({ ecm: 'running', autostart: '1', stats: 'ok' });
	check('读不到连接数 → 1 条 warn',
		h4.length === 1 && h4[0][0] === 'warn' && /连接数/.test(h4[0][1]), JSON.stringify(h4));
	const h5 = page.hints(Object.assign({}, okSt, { stats: 'error' }));
	check('读取失败 → 恰 1 条 danger', h5.length === 1 && h5[0][0] === 'danger', JSON.stringify(h5));

	setStatus('ecm=running\nautostart=0\nstats=ok\nconns=5\n');
	page.st = await page.load(); page.apply();
	check('渲染路径：1 条 warn',
		page.hintWrap.children.length === 1 && page.hintWrap.children[0].attrs['data-level'] === 'warn',
		JSON.stringify(page.hintWrap.children.map((c) => c.attrs['data-level'])));
	setStatus(full());
	page.st = await page.load(); page.apply();
	check('健康全量：无提示', page.hintWrap.children.length === 0, String(page.hintWrap.children.length));
	setStatus('ecm=stopped\nautostart=1\nstats=ok\nconns=5\n');
	page.st = await page.load(); page.apply();
	check('停用但自启开着：渲染 1 条 warn',
		page.hintWrap.children.length === 1 && page.hintWrap.children[0].attrs['data-level'] === 'warn');

	console.log('═══ N. 实时走势（60 秒窗口）');
	setStatus(full());
	page.st = await page.load(); page.apply();
	for (let i = 0; i < 13; i++) await page.refresh();
	check('样本上限 12', page.spark.length === 12, String(page.spark.length));
	const circles = page.sparkSvg.children.filter((c) => c.tagName === 'circle');
	check('末点圆恰 1 个', circles.length === 1, String(circles.length));
	check('末点圆在 x=157（3+154）', circles.length === 1 && circles[0].attrs.cx === '157',
		circles.length ? circles[0].attrs.cx : '');
	const pls = page.sparkSvg.children.filter((c) => c.tagName === 'polyline');
	check('折线恰 1 条', pls.length === 1);
	check('折线从 x=3 开始', pls.length === 1 && pls[0].attrs.points.startsWith('3.0,'),
		pls.length ? pls[0].attrs.points.slice(0, 12) : '');
	setStatus(full().split('\n').filter((l) => !/^load_0=/.test(l)).join('\n') + '\n');
	await page.refresh();
	check('取不到负载时样本不入列', page.spark.length === 12, String(page.spark.length));

	console.log('═══ O. 双图十字线联动');
	setStatus(full());
	page.st = await page.load();
	page.render(page.st); page.draw();
	page.hoverAt(1, page.wrap, 500);
	check('两图准星同一 x', page.cross.attrs.x1 === page.crossConn.attrs.x1,
		`${page.cross.attrs.x1} vs ${page.crossConn.attrs.x1}`);
	check('准星 x = xOf(1)', page.cross.attrs.x1 === String(page.geom.xOf(1)),
		`${page.cross.attrs.x1} vs ${page.geom.xOf(1)}`);
	check('两图准星可见',
		page.cross.attrs.visibility === 'visible' && page.crossConn.attrs.visibility === 'visible');
	check('气泡含 % 与 条', /^\d+\.\d % {2}· {1,}\d+ 条$/.test(page.tipV.textContent), page.tipV.textContent);
	check('负载气泡 on、连接数气泡 off',
		page.tip.classList.contains('on') && !page.tipConn.classList.contains('on'));
	check('两气泡同文', page.tipConnV.textContent === page.tipV.textContent);

	// hist_conn 时间戳整体 +7 → 时间戳对不上：连接数侧标记隐藏
	setStatus(full().replace(/hist_conn=([\d:,.]+)/, (_, s) => 'hist_conn=' +
		s.split(',').map((p) => { const [t, v] = p.split(':'); return (Number(t) + 7) + ':' + v; }).join(',')));
	page.st = await page.load(); page.parseHist(page.st); page.draw();
	page.hoverAt(1, page.wrapConn, 500);
	check('时间戳错开 → 连接数准星隐藏', page.crossConn.getAttribute('visibility') === 'hidden');
	check('连接数气泡 on、负载气泡 off',
		page.tipConn.classList.contains('on') && !page.tip.classList.contains('on'));
	check('气泡不含 条', !/条/.test(page.tipV.textContent), page.tipV.textContent);

	// 点数不同但时间戳对齐 → xOf 一致（按时间映射，不按索引）
	setStatus(HEALTHY.concat([
		'hist=1757800000:5.0,1757800030:7.5,1757800060:6.0,1757800090:8.0,1757800120:5.5',
		'hist_conn=1757800000:40.0,1757800060:44.0,1757800120:42.0'
	]).join('\n') + '\n');
	page.st = await page.load(); page.parseHist(page.st); page.draw();
	check('按时间对齐：首点 x 一致', page.geomConn.xOf(0) === page.geom.xOf(0));
	check('按时间对齐：末点 x 一致', page.geomConn.xOf(2) === page.geom.xOf(4));

	console.log('═══ P. 轮询策略：实时 5s / 历史 30s');
	execCalls.length = 0;
	const st0 = await page.load();
	check('load 取全量（2h）', execCalls.at(-1) === '2h', execCalls.join(','));
	page.render(st0);
	await page.refresh();
	check('render 后立即轮询走 live', execCalls.at(-1) === 'live', execCalls.join(','));
	page.histAt = Date.now() - 31000;
	await page.refresh();
	check('超 30 秒回全量', execCalls.at(-1) === '2h', execCalls.join(','));
	await page.setRange('1d');
	check('切范围立即取 1d', execCalls.at(-1) === '1d' && page.range === '1d', execCalls.join(','));
	setStatus(full());
	execCalls.length = 0;
	page.st = await page.load(); page.parseHist(page.st);
	check('全量后双序列各 3 点', page.hist.length === 3 && page.histConn.length === 3);
	await page.refresh(); await page.refresh(); await page.refresh();
	check('live 轮询不清历史', page.hist.length === 3 && page.histConn.length === 3,
		`${page.hist.length}/${page.histConn.length}`);

	console.log('═══ Q. 硬件转发吞吐（前端差分）');
	page.fw = [];   // 前面 P 组的 live 轮询已累积过样本；load 本身不采样，这里显式归零
	setStatus(full());
	page.st = await page.load(); page.apply();
	check('load 不采样：样本为空', page.fw.length === 0, String(page.fw.length));
	check('样本不足 → 数值 —', page.fwEl.textContent === '—', page.fwEl.textContent);
	check('累计小字', page.fwSubEl.textContent === 'NSS IPv4 累计 1.00 GB', page.fwSubEl.textContent);

	// 构造样本后 apply()：fwRate 只读样本自带时间戳，不依赖真实时钟，结果确定。
	// b2 = 第二个样本的绝对累计字节数（基线 1000000000）。
	const T = Date.now() / 1000;
	const fwCase = (b2, ev, eu) => {
		page.fw = [{ t: T - 10, b: 1000000000 }, { t: T, b: b2 }];
		page.apply();
		check(`差分 ${b2 - 1000000000}B/10s → ${ev} ${eu}`,
			page.fwEl.textContent === ev && page.fwUnitEl.textContent === eu,
			`${page.fwEl.textContent} ${page.fwUnitEl.textContent}`);
	};
	fwCase(1025000000, '20', 'Mbps');
	fwCase(2250000000, '1.00', 'Gbps');
	fwCase(1005000000, '4.00', 'Mbps');
	fwCase(1000025000, '20', 'Kbps');
	fwCase(1000000000, '0', 'Kbps');

	page.fw = [{ t: T - 10, b: 1000000000 }, { t: T, b: 900000000 }];
	const r1 = page.fwRate();
	check('计数回退 → null 且样本清空', r1 === null && page.fw.length === 0);

	page.fw = [{ t: T - 3, b: 1000000000 }, { t: T, b: 1000000000 + 1025000000 }];
	const r2 = page.fwRate();
	check('跨度不足（<8s）→ null 且样本保留', r2 === null && page.fw.length === 2);

	setStatus(base());
	page.st = await page.load(); page.apply();
	check('无 fwbytes → 数值 —', page.fwEl.textContent === '—', page.fwEl.textContent);
	check('无 fwbytes → 小字「统计节点不可用」', page.fwSubEl.textContent === '统计节点不可用', page.fwSubEl.textContent);
	setStatus(full(['fwbytes=']));
	page.st = await page.load(); page.apply();
	check('fwbytes 空串 → 同「不可用」',
		page.fwEl.textContent === '—' && page.fwSubEl.textContent === '统计节点不可用');
	page.pushFw(page.st.fwbytes);
	check('空串不采样', page.fw.length === 0, String(page.fw.length));

	page.pushFw('12x');
	check('非数字不采样', page.fw.length === 0);
	page.pushFw(undefined);
	check('undefined 不采样', page.fw.length === 0);
	page.pushFw('-5');
	check('负数不采样', page.fw.length === 0);
	page.pushFw('123');
	check('合法样本入列', page.fw.length === 1 && page.fw[0].b === 123);

	console.log('═══ K. 轮询注册（这页唯一的持续行为）');
	check('注册了轮询', poll.calls.length >= 1, '次数 ' + poll.calls.length);
	check('轮询间隔为 5 秒', poll.calls.every((c) => c.interval === 5),
		JSON.stringify(poll.calls.map((c) => c.interval)));
	check('轮询回调可执行且返回 Promise', (() => {
		const r = poll.calls[0].fn();
		return r && typeof r.then === 'function';
	})());

	console.log('');
	if (fails.length) {
		console.log(`❌ 失败 ${fails.length} 项:`);
		fails.forEach((f) => console.log('   - ' + f));
		process.exit(1);
	}
	console.log(`✅ 全部通过（${shPath}）`);
})();
