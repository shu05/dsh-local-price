window.__ModuleLoader__.load({
	id: "dsh-local-price",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
		let react = require("react");

		/**
		 * dsh-local-price — Client half.
		 *
		 * What would this development have cost on paid models? The Host folds
		 * the whole session tree's own logs and answers with money at every
		 * configured reference rate; this half asks for that answer about the
		 * current chat and shows it next to the composer.
		 */
		const name = "dsh-local-price";
		const inject = ["connection"];
		const SUMMARY_PATH = "/api/plugins/dsh-local-price/summary";
		const REFRESH_MS = 90000;
		const PENDING_REFRESH_MS = 10000;

		const STRINGS = {
			en: {
				title: "What local work would have cost on paid models",
				hostDownTip: "The Host half of dsh-local-price did not answer.",
				pendingNote: (n) => n + " session(s) still folding in background...",
				refreshTip: "Recalculate everything now",
				lead: "this chat",
				total: "total (chat + agents)",
				line: (usd, tokens) => "$" + usd + " \u00b7 " + tokens + " tokens",
				rateLine: (rate, usd) => rate.padEnd(18, " ") + "$" + usd
			},
			ru: {
				title: "\u0421\u043a\u043e\u043b\u044c\u043a\u043e \u0441\u0442\u043e\u0438\u043b\u0430 \u0431\u044b \u044d\u0442\u0430 \u0440\u0430\u0431\u043e\u0442\u0430 \u043d\u0430 \u043f\u043b\u0430\u0442\u043d\u044b\u0445 \u043c\u043e\u0434\u0435\u043b\u044f\u0445",
				hostDownTip: "\u0425\u043e\u0441\u0442-\u043f\u043e\u043b\u043e\u0432\u0438\u043d\u0430 dsh-local-price \u043d\u0435 \u043e\u0442\u0432\u0435\u0442\u0438\u043b\u0430.",
				pendingNote: (n) => "\u0434\u043e\u0441\u0447\u0438\u0442\u044b\u0432\u0430\u0435\u0442\u0441\u044f \u0432 \u0444\u043e\u043d\u0435: " + n + " \u0441\u0435\u0441. ...",
				refreshTip: "\u041f\u0435\u0440\u0435\u0441\u0447\u0438\u0442\u0430\u0442\u044c \u0432\u0441\u0451 \u0441\u0435\u0439\u0447\u0430",
				lead: "\u044d\u0442\u043e\u0442 \u0447\u0430\u0442",
				total: "\u0438\u0442\u043e\u0433\u043e (\u0447\u0430\u0442 + \u0430\u0433\u0435\u043d\u0442\u044b)",
				line: (usd, tokens) => "$" + usd + " \u00b7 " + tokens + " \u0442\u043e\u043a\u0435\u043d\u043e\u0432",
				rateLine: (rate, usd) => rate.padEnd(18, " ") + "$" + usd
			}
		};

		function strings(language) {
			return STRINGS[typeof language === "string" && language.startsWith("ru") ? "ru" : "en"];
		}

		function formatUsd(value) {
			if (typeof value !== "number" || !Number.isFinite(value)) return "?";
			return value >= 100 ? value.toFixed(0) : value.toFixed(2);
		}

		const stores = new Map();

		function summaryStore(sessionId) {
			let entry = stores.get(sessionId);
			if (entry === undefined) {
				entry = { sessionId, summary: null, failed: false, loaded: false, inflight: null, timer: null, subscribers: new Set() };
				stores.set(sessionId, entry);
			}
			return entry;
		}

		function publish(entry) {
			for (const listener of [...entry.subscribers]) {
				try { listener(); } catch { /* a broken subscriber must not stop the others */ }
			}
		}

		function loadSummary(entry, force) {
			if (entry.inflight !== null && force !== true) return entry.inflight;
			const promise = window.fetch(SUMMARY_PATH + "?sessionId=" + encodeURIComponent(entry.sessionId) + (force === true ? "&force=1" : ""), { headers: { accept: "application/json" } })
				.then((response) => (response.ok ? response.json() : Promise.reject(new Error(String(response.status)))))
				.then((body) => { entry.summary = body && body.ok === true ? body : null; entry.failed = body && body.ok === true ? false : true; })
				.catch(() => { entry.summary = null; entry.failed = true; })
				.then(() => {
					if (entry.inflight === promise) entry.inflight = null;
					// while anything is still folding, poll fast so the numbers catch up
					const pending = entry.summary !== null && typeof entry.summary.pending === "number" ? entry.summary.pending : 0;
					entry.nextAt = Date.now() + (pending > 0 ? PENDING_REFRESH_MS : REFRESH_MS);
					entry.loaded = true;
					publish(entry);
				});
			if (force !== true) entry.inflight = promise;
			return promise;
		}

		function useSummary(sessionId) {
			const entry = summaryStore(sessionId);
			const [, tick] = react.useState(0);
			react.useEffect(() => {
				const listener = () => tick((value) => value + 1);
				entry.subscribers.add(listener);
				loadSummary(entry);
				if (entry.timer === null) {
					entry.timer = window.setInterval(() => {
						if (entry.subscribers.size === 0) { window.clearInterval(entry.timer); entry.timer = null; return; }
						if (Date.now() >= (entry.nextAt || 0)) loadSummary(entry);
					}, PENDING_REFRESH_MS);
				}
				return () => {
					entry.subscribers.delete(listener);
				};
			}, [entry]);
			return entry;
		}

		const apply = (ctx) => {
			const slots = ctx.get("slots");
			if (slots === undefined) return;
			const language = typeof navigator !== "undefined" && typeof navigator.language === "string" ? navigator.language : "en";
			const text = strings(language);

			function LocalPrice(props) {
				const entry = typeof props.sessionId === "string" ? useSummary(props.sessionId) : null;
				const [open, setOpen] = react.useState(false);
				const anchor = react.useRef(null);
				const panelEl = react.useRef(null);
				const close = () => {
					if (panelEl.current !== null) { panelEl.current.remove(); panelEl.current = null; }
					setOpen(false);
				};
				react.useEffect(() => {
					if (open === false) return undefined;
					const onOutside = (event) => {
						if (anchor.current !== null && anchor.current.contains(event.target)) return;
						if (panelEl.current !== null && panelEl.current.contains(event.target)) return;
						close();
					};
					const onKey = (event) => { if (event.key === "Escape") close(); };
					document.addEventListener("pointerdown", onOutside, true);
					document.addEventListener("keydown", onKey);
					return () => {
						document.removeEventListener("pointerdown", onOutside, true);
						document.removeEventListener("keydown", onKey);
					};
				}, [open]);
				// Hooks must run on every render, before any early return.
				const buildLines = (summary) => {
					const lines = [text.title];
					for (const session of summary.sessions) {
						const who = session.isLead ? text.lead : (session.title || session.model || session.sessionId.slice(0, 8));
						lines.push(who + ": " + text.line(formatUsd(session.usdByRate[summary.activeRate]), session.totalTokens));
					}
					lines.push("");
					for (const rateName of Object.keys(summary.rates)) {
						lines.push(text.rateLine(rateName + (rateName === summary.activeRate ? " \u2190" : ""), formatUsd(summary.totals.usdByRate[rateName])));
					}
					lines.push(text.total + ": $" + formatUsd(summary.totals.usdByRate[summary.activeRate]));
					if (typeof summary.pending === "number" && summary.pending > 0) lines.push("", text.pendingNote(summary.pending));
					return lines;
				};
				// an open panel follows the data: refreshes and pending notes appear live
				react.useEffect(() => {
					if (open === true && panelEl.current !== null && panelEl.current._pre !== undefined && entry !== null && entry.summary !== null) {
						panelEl.current._pre.textContent = buildLines(entry.summary).join("\n");
					}
				}, [entry === null ? null : entry.summary, open]);
				if (entry === null) return null;
				const summary = entry.summary;
				if (summary === null) {
					return react.createElement("span", {
						className: "dsh-local-price",
						style: { fontSize: "12px", opacity: 0.75, whiteSpace: "nowrap" },
						title: entry.loaded && entry.failed ? text.hostDownTip : text.title
					}, "\u2248 $ \u2026");
				}
				const rate = summary.activeRate;
				const busy = typeof summary.pending === "number" && summary.pending > 0;
				const total = formatUsd(summary.totals.usdByRate[rate]);
				const lines = buildLines(summary);
				const toggle = () => {
					if (open === true) { close(); return; }
					if (anchor.current === null) return;
					// The composer dock is CSS-transformed, so a React panel inside it
					// anchors fixed to the dock, not the viewport. Mount plain DOM on
					// document.body instead: there, viewport coordinates are exact.
					const rect = anchor.current.getBoundingClientRect();
					const el = document.createElement("div");
					el.className = "dsh-local-price-panel";
					const pre = document.createElement("div");
					pre.textContent = lines.join("\n");
					const btn = document.createElement("button");
					btn.type = "button";
					btn.textContent = "\u27f3";
					btn.title = text.refreshTip;
					btn.style.cssText = "position:absolute;top:6px;right:8px;background:transparent;border:none;color:#9aa4b0;font-size:15px;line-height:1;cursor:pointer;padding:2px 4px;";
					btn.onclick = () => {
						btn.disabled = true;
						btn.style.opacity = "0.35";
						loadSummary(entry, true).finally(() => { btn.disabled = false; btn.style.opacity = "1"; });
					};
					el.append(btn, pre);
					el._pre = pre;
					el.style.cssText = "position:fixed;z-index:2147483000;left:" + rect.left + "px;bottom:" + (window.innerHeight - rect.top + 6) + "px;" +
						"background:rgba(24, 26, 31, 0.97);color:#e6e6e6;border:1px solid rgba(255, 255, 255, 0.18);border-radius:8px;" +
						"padding:6px 26px 6px 10px;font-size:11px;line-height:1.5;white-space:pre;user-select:text;" +
						"font-family:ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;box-shadow:0 6px 24px rgba(0, 0, 0, 0.45);";
					document.body.appendChild(el);
					const width = el.getBoundingClientRect().width;
					if (rect.left + width > window.innerWidth - 8) el.style.left = Math.max(8, window.innerWidth - width - 8) + "px";
					panelEl.current = el;
					setOpen(true);
				};
				return react.createElement("span", {
					ref: anchor,
					className: "dsh-local-price",
					style: { fontSize: "12px", opacity: 0.75, whiteSpace: "nowrap", cursor: "pointer" },
					onClick: toggle
				}, busy === true ? "\u2248 $ \u2026" : "\u2248 $" + total + " @" + rate);
			}

			slots.inject("conversation.composer.dock", () => slots.register(
				{ name: "conversation.composer.dock", id: "dsh-local-price", order: 110, label: "Local price" },
				(props) => react.createElement(LocalPrice, props)
			));
		};

		exports.name = name;
		exports.inject = inject;
		exports.apply = apply;
		return module.exports;
	}
});
