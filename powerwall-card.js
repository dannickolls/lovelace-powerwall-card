/*
 * Powerwall Card — a Lovelace card for a Tesla Powerwall.
 *
 * Shows battery level, charging / discharging state and rate, and today's
 * energy in and out of the battery with what it cost / saved. Cost is worked
 * out in the browser from Home Assistant's 5-minute statistics: each 5-minute
 * slice of energy is priced at the tariff rate in force during that slice,
 * so it handles time-of-use tariffs (e.g. Octopus Intelligent Go) correctly
 * and needs no extra helpers or YAML sensors.
 */

const DEFAULTS = {
  name: "Powerwall",
  soc_entity: "sensor.my_home_percentage_charged",
  power_entity: "sensor.my_home_battery_power",
  charged_entity: "sensor.my_home_battery_charged",
  discharged_entity: "sensor.my_home_battery_discharged",
  // Import tariff rate in <currency>/kWh. Left empty, the card uses the first
  // Octopus Energy import "current rate" sensor it finds.
  rate_entity: null,
  reserve_entity: "number.my_home_backup_reserve",
  grid_status_entity: "sensor.my_home_grid_status",
  capacity: 13.5, // kWh usable
  currency: "GBP",
  // Tesla reports negative battery power while charging. Set true if yours is
  // the other way round.
  invert_power: false,
  // Below this many watts the battery is shown as idle.
  idle_threshold: 50,
  // How often to refresh the cost figures from statistics (seconds).
  stats_refresh: 300,

  // Layout and size
  layout: "horizontal", // or "vertical"
  battery_size: 96, // px
  text_size: 100, // %
  transparent: false,

  // Show / hide
  show_name: true,
  show_status_detail: true,
  show_rate: true,
  show_today: true,
  show_net: true,
  show_reserve_line: true,
  show_grid_badge: true,
  animate: true,

  // Colours: [r, g, b] or any CSS colour. Blank = theme colour.
  color_high: null,
  color_mid: null,
  color_low: null,
  low_threshold: 20, // % below which color_low is used
  mid_threshold: 50, // % below which color_mid is used

  // Tap parts of the card to open their history.
  tap_more_info: true,
};

const toCss = (v) =>
  Array.isArray(v) && v.length === 3 ? `rgb(${v.join(",")})` : typeof v === "string" && v ? v : null;

const STAT_TTL_FALLBACK = 300;

class PowerwallCard extends HTMLElement {
  static getStubConfig() {
    return {};
  }

  static getConfigElement() {
    return document.createElement("powerwall-card-editor");
  }

  setConfig(config) {
    // Blank values from the visual editor fall back to the defaults.
    const set = Object.fromEntries(
      Object.entries(config || {}).filter(([, v]) => v !== null && v !== undefined && v !== "")
    );
    this._config = { ...DEFAULTS, ...set };
    this._stats = null;
    this._statsFetchedAt = 0;
    this._statsDay = null;
    if (!this.shadowRoot) this.attachShadow({ mode: "open" });
    this._renderSkeleton();
  }

  getCardSize() {
    return 4;
  }

  getGridOptions() {
    return { columns: 12, min_columns: 6, rows: 4 };
  }

  set hass(hass) {
    this._hass = hass;
    if (!this._config.rate_entity) {
      const auto = Object.keys(hass.states).find((id) =>
        /^sensor\.octopus_energy_electricity_(?!.*_export_).+_current_rate$/.test(id)
      );
      if (auto) this._config = { ...this._config, rate_entity: auto };
    }
    this._maybeFetchStats();
    this._update();
  }

  connectedCallback() {
    this._timer = setInterval(() => {
      this._maybeFetchStats();
      this._update();
    }, 30000);
  }

  disconnectedCallback() {
    clearInterval(this._timer);
  }

  // ---------- helpers ----------

  _num(entityId) {
    const st = entityId && this._hass && this._hass.states[entityId];
    if (!st) return null;
    const v = parseFloat(st.state);
    return Number.isFinite(v) ? v : null;
  }

  _powerKw() {
    const st = this._hass.states[this._config.power_entity];
    if (!st) return null;
    let v = parseFloat(st.state);
    if (!Number.isFinite(v)) return null;
    const unit = (st.attributes.unit_of_measurement || "kW").toLowerCase();
    if (unit === "w") v /= 1000;
    else if (unit === "mw") v *= 1000;
    // Normalise to: positive = charging.
    return this._config.invert_power ? v : -v;
  }

  _money(v) {
    if (v == null || !Number.isFinite(v)) return "—";
    try {
      return new Intl.NumberFormat(this._hass?.locale?.language || undefined, {
        style: "currency",
        currency: this._config.currency,
      }).format(v);
    } catch (e) {
      return v.toFixed(2);
    }
  }

  _kwh(v) {
    return v == null ? "—" : `${v.toFixed(2)} kWh`;
  }

  _duration(hours) {
    if (!Number.isFinite(hours) || hours <= 0 || hours > 99) return null;
    const h = Math.floor(hours);
    const m = Math.round((hours - h) * 60);
    if (h === 0) return `${m}m`;
    return `${h}h ${String(m).padStart(2, "0")}m`;
  }

  // ---------- statistics / cost ----------

  _maybeFetchStats() {
    if (!this._hass || this._fetching) return;
    const now = Date.now();
    const today = new Date().toDateString();
    const ttl = (this._config.stats_refresh || STAT_TTL_FALLBACK) * 1000;
    if (this._statsDay === today && now - this._statsFetchedAt < ttl) return;
    this._fetchStats(today);
  }

  async _fetchStats(today) {
    const c = this._config;
    this._fetching = true;
    try {
      const start = new Date();
      start.setHours(0, 0, 0, 0);
      const ids = [c.charged_entity, c.discharged_entity, c.rate_entity].filter(Boolean);
      const res = await this._hass.callWS({
        type: "recorder/statistics_during_period",
        start_time: start.toISOString(),
        end_time: new Date().toISOString(),
        statistic_ids: ids,
        period: "5minute",
        types: ["change", "mean"],
        units: { energy: "kWh" },
      });

      const toMs = (t) => (typeof t === "number" ? t : Date.parse(t));
      const rateRows = (res[c.rate_entity] || [])
        .filter((r) => r.mean != null)
        .map((r) => [toMs(r.start), r.mean]);
      const rateMap = new Map(rateRows);

      const price = (rows) => {
        let kwh = 0;
        let cost = 0;
        let lastRate = rateRows.length ? rateRows[0][1] : this._num(c.rate_entity);
        for (const r of rows || []) {
          const t = toMs(r.start);
          if (rateMap.has(t)) lastRate = rateMap.get(t);
          const ch = r.change || 0;
          if (ch <= 0) continue;
          kwh += ch;
          if (lastRate != null) cost += ch * lastRate;
        }
        return { kwh, cost };
      };

      this._stats = {
        charged: price(res[c.charged_entity]),
        discharged: price(res[c.discharged_entity]),
      };
      this._statsDay = today;
      this._statsFetchedAt = Date.now();
      this._statsError = null;
    } catch (e) {
      this._statsError = e && e.message ? e.message : String(e);
      this._statsFetchedAt = Date.now(); // back off, don't hammer
      // eslint-disable-next-line no-console
      console.warn("powerwall-card: statistics fetch failed", e);
    } finally {
      this._fetching = false;
      this._update();
    }
  }

  // Statistics lag the live sensor by up to ~10 minutes. Price the gap
  // between the live daily total and the statistics total at the current rate.
  _today(kind) {
    const c = this._config;
    const live = this._num(kind === "charged" ? c.charged_entity : c.discharged_entity);
    const s = this._stats && this._stats[kind];
    const rate = this._num(c.rate_entity);
    if (!s) return { kwh: live, cost: null };
    let { kwh, cost } = s;
    if (live != null && live > kwh && rate != null) {
      cost += (live - kwh) * rate;
      kwh = live;
    }
    return { kwh: live != null ? live : kwh, cost };
  }

  // ---------- rendering ----------

  _renderSkeleton() {
    this.shadowRoot.innerHTML = `
      <style>${STYLE}</style>
      <ha-card>
        <div class="wrap">
          <div class="battery">
            <svg viewBox="0 0 100 180" aria-hidden="true">
              <defs>
                <clipPath id="inner"><rect x="12" y="17" width="76" height="151" rx="8"/></clipPath>
                <clipPath id="level"><rect class="level" x="12" y="168" width="76" height="0"/></clipPath>
              </defs>
              <rect class="term" x="35" y="1" width="30" height="10" rx="3"/>
              <rect class="body" x="5" y="10" width="90" height="165" rx="14"/>
              <g clip-path="url(#inner)">
                <rect class="fill" x="12" y="168" width="76" height="0"/>
                <g clip-path="url(#level)">
                  <g class="flow">
                    ${[0, 1, 2, 3, 4, 5, 6, 7, 8]
                      .map((i) => `<path d="M30 ${i * 40 - 160} l20 -14 l20 14" />`)
                      .join("")}
                  </g>
                </g>
              </g>
              <line class="reserve" x1="12" x2="88" y1="0" y2="0"/>
            </svg>
            <div class="soc"><span class="soc-val">—</span><span class="pct">%</span></div>
          </div>
          <div class="info">
            <div class="header">
              <div class="name"></div>
              <div class="grid-chip"></div>
            </div>
            <div class="status">
              <ha-icon class="status-icon" icon="mdi:battery"></ha-icon>
              <div>
                <div class="status-text">—</div>
                <div class="status-sub"></div>
              </div>
            </div>
            <div class="today">
              <div class="row c">
                <ha-icon icon="mdi:battery-arrow-up"></ha-icon>
                <span class="label">Charged today</span>
                <span class="kwh c-kwh">—</span>
                <span class="money c-cost">—</span>
              </div>
              <div class="row d">
                <ha-icon icon="mdi:battery-arrow-down"></ha-icon>
                <span class="label">Discharged today</span>
                <span class="kwh d-kwh">—</span>
                <span class="money d-cost">—</span>
              </div>
              <div class="row net">
                <ha-icon icon="mdi:piggy-bank-outline"></ha-icon>
                <span class="label">Net saving</span>
                <span class="kwh"></span>
                <span class="money n-cost">—</span>
              </div>
            </div>
            <div class="foot"></div>
          </div>
        </div>
      </ha-card>`;
    const $ = (s) => this.shadowRoot.querySelector(s);
    this._el = {
      card: $("ha-card"),
      fill: $(".fill"),
      level: $(".level"),
      flow: $(".flow"),
      reserve: $(".reserve"),
      soc: $(".soc-val"),
      name: $(".name"),
      chip: $(".grid-chip"),
      icon: $(".status-icon"),
      statusText: $(".status-text"),
      statusSub: $(".status-sub"),
      cKwh: $(".c-kwh"),
      cCost: $(".c-cost"),
      dKwh: $(".d-kwh"),
      dCost: $(".d-cost"),
      nCost: $(".n-cost"),
      foot: $(".foot"),
    };
    this._applyConfig();
  }

  _applyConfig() {
    const c = this._config;
    const card = this._el.card;
    const st = card.style;
    st.setProperty("--pw-size", `${Math.max(32, Number(c.battery_size) || 96)}px`);
    st.setProperty("--pw-scale", String((Number(c.text_size) || 100) / 100));
    for (const k of ["high", "mid", "low"]) {
      const col = toCss(c[`color_${k}`]);
      if (col) st.setProperty(`--pw-${k}`, col);
      else st.removeProperty(`--pw-${k}`);
    }
    card.classList.toggle("vertical", c.layout === "vertical");
    card.classList.toggle("transparent", !!c.transparent);
    card.classList.toggle("no-anim", !c.animate);
    card.classList.toggle("clickable", !!c.tap_more_info);
    const $ = (sel) => this.shadowRoot.querySelector(sel);
    $(".header").hidden = !c.show_name && !c.show_grid_badge;
    this._el.name.hidden = !c.show_name;
    $(".today").hidden = !c.show_today;
    $(".row.net").hidden = !c.show_net;

    const open = (entity) => () => {
      if (!c.tap_more_info || !entity) return;
      this.dispatchEvent(
        new CustomEvent("hass-more-info", { detail: { entityId: entity }, bubbles: true, composed: true })
      );
    };
    $(".battery").onclick = open(c.soc_entity);
    $(".status").onclick = open(c.power_entity);
    $(".row.c").onclick = open(c.charged_entity);
    $(".row.d").onclick = open(c.discharged_entity);
  }

  _update() {
    if (!this._hass || !this._el) return;
    const c = this._config;
    const e = this._el;

    const soc = this._num(c.soc_entity);
    const reserve = this._num(c.reserve_entity);
    const kw = this._powerKw();
    const rate = this._num(c.rate_entity);
    const idleKw = (c.idle_threshold || 0) / 1000;

    let mode = "idle";
    if (kw != null && kw > idleKw) mode = "charging";
    else if (kw != null && kw < -idleKw) mode = "discharging";

    // Battery graphic
    const pct = soc == null ? 0 : Math.max(0, Math.min(100, soc));
    const h = (151 * pct) / 100;
    e.fill.setAttribute("y", String(168 - h));
    e.fill.setAttribute("height", String(h));
    e.level.setAttribute("y", String(168 - h));
    e.level.setAttribute("height", String(h));
    let level = "high";
    if (pct < (Number(c.low_threshold) || 0)) level = "low";
    else if (pct < (Number(c.mid_threshold) || 0)) level = "mid";
    e.card.dataset.level = level;
    e.card.dataset.mode = mode;
    e.soc.textContent = soc == null ? "—" : Math.round(soc);

    if (c.show_reserve_line && reserve != null && reserve > 0 && reserve < 100) {
      const y = 168 - (151 * reserve) / 100;
      e.reserve.setAttribute("y1", y);
      e.reserve.setAttribute("y2", y);
      e.reserve.style.display = "";
    } else {
      e.reserve.style.display = "none";
    }

    // Animation speed scales with power (faster = more kW).
    const speed = kw == null ? 0 : Math.abs(kw);
    const dur = speed > 0 ? Math.max(0.6, 3.2 - speed * 0.5) : 0;
    e.flow.style.animationDuration = `${dur}s`;

    // Header
    e.name.textContent = c.name;
    const grid = c.grid_status_entity && this._hass.states[c.grid_status_entity];
    if (c.show_grid_badge && grid && grid.state && grid.state !== "on_grid") {
      e.chip.textContent = grid.state === "off_grid" || grid.state === "islanded" ? "Off grid" : grid.state.replace(/_/g, " ");
      e.chip.style.display = "";
    } else {
      e.chip.style.display = "none";
    }

    // Status
    const absKw = kw == null ? null : Math.abs(kw);
    const kwTxt = absKw == null ? "" : absKw < 1 ? `${Math.round(absKw * 1000)} W` : `${absKw.toFixed(2)} kW`;
    let sub = "";
    if (mode === "charging") {
      e.icon.setAttribute("icon", "mdi:battery-charging");
      e.statusText.innerHTML = `Charging <b>${kwTxt}</b>`;
      if (soc != null && c.capacity) {
        const t = this._duration((c.capacity * (100 - soc)) / 100 / absKw);
        if (t) sub = `Full in ${t}`;
      }
    } else if (mode === "discharging") {
      e.icon.setAttribute("icon", "mdi:battery-arrow-down");
      e.statusText.innerHTML = `Discharging <b>${kwTxt}</b>`;
      if (soc != null && c.capacity) {
        const floor = reserve != null ? reserve : 0;
        const t = this._duration((c.capacity * (soc - floor)) / 100 / absKw);
        if (t) sub = `${floor > 0 ? `Reaches ${Math.round(floor)}% reserve` : "Empty"} in ${t}`;
      }
    } else {
      e.icon.setAttribute("icon", "mdi:battery");
      e.statusText.textContent = kw == null ? "Unavailable" : "Idle";
      if (soc != null && c.capacity) sub = `${((c.capacity * soc) / 100).toFixed(1)} of ${c.capacity} kWh stored`;
    }
    if (!c.show_status_detail) sub = "";
    if (c.show_rate && rate != null) {
      let r;
      if (c.currency === "GBP") {
        const p = rate * 100;
        r = `${p.toFixed(p < 10 ? 1 : 0)}p/kWh`;
      } else {
        r = `${this._money(rate)}/kWh`;
      }
      sub += `${sub ? " · " : ""}Rate ${r}`;
    }
    e.statusSub.textContent = sub;
    e.statusSub.hidden = !sub;

    // Today
    const ch = this._today("charged");
    const dis = this._today("discharged");
    e.cKwh.textContent = this._kwh(ch.kwh);
    e.dKwh.textContent = this._kwh(dis.kwh);
    e.cCost.textContent = this._money(ch.cost);
    e.dCost.textContent = this._money(dis.cost);
    e.cCost.title = "What the energy put into the battery cost, priced at the rate in force at the time";
    e.dCost.title = "What the energy taken from the battery would have cost from the grid at the time";
    const net = ch.cost != null && dis.cost != null ? dis.cost - ch.cost : null;
    e.nCost.textContent = this._money(net);
    e.nCost.classList.toggle("neg", net != null && net < 0);

    e.foot.textContent = this._statsError ? `Cost unavailable: ${this._statsError}` : "";
  }
}

const STYLE = `
  :host { display: block; }
  ha-card { padding: 16px; --pw-high: var(--success-color, #43a047); --pw-mid: var(--warning-color, #ffa000); --pw-low: var(--error-color, #e53935); }
  ha-card[data-level="high"] { --pw-fill: var(--pw-high); }
  ha-card[data-level="mid"]  { --pw-fill: var(--pw-mid); }
  ha-card[data-level="low"]  { --pw-fill: var(--pw-low); }
  ha-card.transparent { background: none; box-shadow: none; border: none; }
  .wrap { display: flex; gap: 20px; align-items: center; }
  ha-card.vertical .wrap { flex-direction: column; align-items: stretch; }
  ha-card.vertical .battery { align-self: center; }
  .battery { position: relative; flex: 0 0 var(--pw-size, 96px); }
  .battery svg { width: var(--pw-size, 96px); height: auto; display: block; overflow: visible; }
  ha-card.clickable .battery, ha-card.clickable .status, ha-card.clickable .row.c, ha-card.clickable .row.d { cursor: pointer; }
  ha-card.no-anim .flow { display: none !important; }
  [hidden] { display: none !important; }
  .term { fill: var(--secondary-text-color, #727272); opacity: .6; }
  .body { fill: none; stroke: var(--secondary-text-color, #727272); stroke-width: 4; opacity: .6; }
  .fill { fill: var(--pw-fill); transition: y .8s ease, height .8s ease, fill .4s; opacity: .9; }
  .reserve { stroke: var(--primary-text-color, #212121); stroke-width: 1.5; stroke-dasharray: 4 3; opacity: .55; }
  .flow { display: none; }
  .flow path { fill: none; stroke: rgba(255,255,255,.55); stroke-width: 6; stroke-linecap: round; stroke-linejoin: round; }
  ha-card[data-mode="charging"] .flow { display: inline; animation: pw-up linear infinite; }
  ha-card[data-mode="discharging"] .flow { display: inline; animation: pw-down linear infinite; }
  ha-card[data-mode="discharging"] .flow path { transform: scaleY(-1); transform-box: fill-box; transform-origin: center; }
  @keyframes pw-up   { from { transform: translateY(200px); } to { transform: translateY(160px); } }
  @keyframes pw-down { from { transform: translateY(160px); } to { transform: translateY(200px); } }
  .soc { position: absolute; inset: 10px 0 0 0; display: flex; align-items: center; justify-content: center;
         font-size: calc(var(--pw-size, 96px) * 0.27); font-weight: 600; color: var(--primary-text-color, #212121); text-shadow: 0 0 6px var(--card-background-color, #fff); pointer-events: none; }
  .soc .pct { font-size: .55em; margin-left: 1px; opacity: .8; }
  .info { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 12px; }
  .header { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
  .name { font-size: calc(18px * var(--pw-scale, 1)); font-weight: 500; color: var(--primary-text-color, #212121); }
  .grid-chip { font-size: calc(12px * var(--pw-scale, 1)); padding: 2px 8px; border-radius: 10px; background: var(--pw-low); color: #fff; text-transform: capitalize; }
  .status { display: flex; align-items: center; gap: 10px; }
  .status-icon { --mdc-icon-size: calc(30px * var(--pw-scale, 1)); color: var(--secondary-text-color, #727272); }
  ha-card[data-mode="charging"] .status-icon { color: var(--pw-high); }
  ha-card[data-mode="discharging"] .status-icon { color: var(--pw-mid); }
  .status-text { font-size: calc(16px * var(--pw-scale, 1)); color: var(--primary-text-color, #212121); }
  .status-sub { font-size: calc(12px * var(--pw-scale, 1)); color: var(--secondary-text-color, #727272); margin-top: 2px; }
  .today { display: flex; flex-direction: column; gap: 6px; border-top: 1px solid var(--divider-color, rgba(0,0,0,.12)); padding-top: 10px; }
  .row { display: grid; grid-template-columns: 22px 1fr auto calc(64px * var(--pw-scale, 1)); align-items: center; gap: 8px; font-size: calc(14px * var(--pw-scale, 1)); color: var(--primary-text-color, #212121); }
  .row ha-icon { --mdc-icon-size: 18px; color: var(--secondary-text-color, #727272); }
  .row .kwh { color: var(--secondary-text-color, #727272); font-variant-numeric: tabular-nums; }
  .row .money { text-align: right; font-weight: 500; font-variant-numeric: tabular-nums; }
  .row.net { border-top: 1px dashed var(--divider-color, rgba(0,0,0,.12)); padding-top: 6px; }
  .row.net .money { color: var(--success-color, #43a047); }
  .row.net .money.neg { color: var(--error-color, #e53935); }
  .foot { font-size: calc(11px * var(--pw-scale, 1)); color: var(--error-color); }
  .foot:empty { display: none; }
  `;

// ---------- visual editor ----------

const EDITOR_SCHEMA = [
  { name: "name", selector: { text: {} } },
  {
    type: "expandable",
    title: "Battery entities",
    flatten: true,
    schema: [
      { name: "soc_entity", selector: { entity: { domain: "sensor", device_class: "battery" } } },
      { name: "power_entity", selector: { entity: { domain: "sensor", device_class: "power" } } },
      { name: "charged_entity", selector: { entity: { domain: "sensor", device_class: "energy" } } },
      { name: "discharged_entity", selector: { entity: { domain: "sensor", device_class: "energy" } } },
      { name: "reserve_entity", selector: { entity: { domain: ["number", "sensor"] } } },
      { name: "grid_status_entity", selector: { entity: { domain: "sensor" } } },
    ],
  },
  {
    type: "expandable",
    title: "Tariff",
    flatten: true,
    schema: [
      { name: "rate_entity", selector: { entity: { domain: "sensor" } } },
      {
        name: "currency",
        selector: {
          select: {
            mode: "dropdown",
            custom_value: true,
            options: ["GBP", "EUR", "USD", "AUD", "NZD", "CAD"],
          },
        },
      },
    ],
  },
  {
    type: "expandable",
    title: "Layout and size",
    flatten: true,
    schema: [
      {
        name: "layout",
        selector: {
          select: {
            mode: "box",
            options: [
              { value: "horizontal", label: "Battery beside details" },
              { value: "vertical", label: "Battery above details" },
            ],
          },
        },
      },
      { name: "battery_size", selector: { number: { min: 40, max: 240, step: 4, mode: "slider", unit_of_measurement: "px" } } },
      { name: "text_size", selector: { number: { min: 70, max: 160, step: 5, mode: "slider", unit_of_measurement: "%" } } },
      { name: "transparent", selector: { boolean: {} } },
    ],
  },
  {
    type: "expandable",
    title: "Show and hide",
    flatten: true,
    schema: [
      {
        type: "grid",
        name: "",
        schema: [
          { name: "show_name", selector: { boolean: {} } },
          { name: "show_grid_badge", selector: { boolean: {} } },
          { name: "show_status_detail", selector: { boolean: {} } },
          { name: "show_rate", selector: { boolean: {} } },
          { name: "show_today", selector: { boolean: {} } },
          { name: "show_net", selector: { boolean: {} } },
          { name: "show_reserve_line", selector: { boolean: {} } },
          { name: "animate", selector: { boolean: {} } },
        ],
      },
    ],
  },
  {
    type: "expandable",
    title: "Colours",
    flatten: true,
    schema: [
      {
        type: "grid",
        name: "",
        schema: [
          { name: "color_high", selector: { color_rgb: {} } },
          { name: "color_mid", selector: { color_rgb: {} } },
          { name: "color_low", selector: { color_rgb: {} } },
        ],
      },
      {
        type: "grid",
        name: "",
        schema: [
          { name: "mid_threshold", selector: { number: { min: 0, max: 100, step: 1, mode: "box", unit_of_measurement: "%" } } },
          { name: "low_threshold", selector: { number: { min: 0, max: 100, step: 1, mode: "box", unit_of_measurement: "%" } } },
        ],
      },
    ],
  },
  {
    type: "expandable",
    title: "Advanced",
    flatten: true,
    schema: [
      {
        type: "grid",
        name: "",
        schema: [
          { name: "capacity", selector: { number: { min: 1, max: 200, step: 0.1, mode: "box", unit_of_measurement: "kWh" } } },
          { name: "idle_threshold", selector: { number: { min: 0, max: 2000, step: 10, mode: "box", unit_of_measurement: "W" } } },
          { name: "stats_refresh", selector: { number: { min: 60, max: 3600, step: 30, mode: "box", unit_of_measurement: "s" } } },
        ],
      },
      { name: "tap_more_info", selector: { boolean: {} } },
      { name: "invert_power", selector: { boolean: {} } },
    ],
  },
];

const EDITOR_LABELS = {
  name: "Title",
  soc_entity: "Battery level",
  power_entity: "Battery power",
  charged_entity: "Energy charged today",
  discharged_entity: "Energy discharged today",
  reserve_entity: "Backup reserve",
  grid_status_entity: "Grid status",
  rate_entity: "Electricity import rate",
  currency: "Currency",
  capacity: "Usable capacity",
  idle_threshold: "Idle below",
  stats_refresh: "Cost refresh interval",
  invert_power: "Power sensor is positive while charging",
  layout: "Layout",
  battery_size: "Battery size",
  text_size: "Text size",
  transparent: "Transparent background",
  show_name: "Title",
  show_grid_badge: "Off-grid badge",
  show_status_detail: "Time to full / reserve",
  show_rate: "Current rate",
  show_today: "Today's energy and cost",
  show_net: "Net saving",
  show_reserve_line: "Reserve line on battery",
  animate: "Charge/discharge animation",
  color_high: "High level",
  color_mid: "Medium level",
  color_low: "Low level",
  mid_threshold: "Medium below",
  low_threshold: "Low below",
  tap_more_info: "Tap to open history",
};

const EDITOR_HELPERS = {
  power_entity: "Tesla reports negative while charging. If the card shows charging and discharging the wrong way round, turn on the last switch under Advanced.",
  charged_entity: "A sensor that resets to zero every day.",
  discharged_entity: "A sensor that resets to zero every day.",
  reserve_entity: "Optional. Shows a dashed line and the time left until the reserve is reached.",
  grid_status_entity: "Optional. Shows an 'Off grid' badge during a power cut.",
  rate_entity: "Price per kWh in the currency below. Leave blank to use your Octopus Energy rate sensor automatically.",
  capacity: "Used for the 'full in' and 'reaches reserve in' times. Powerwall 2 and 3 are 13.5 kWh each.",
  transparent: "Removes the card background and border, for layering on other cards.",
  color_low: "Leave a colour blank to use your theme's colour.",
  tap_more_info: "Tap the battery, status or today's figures to open that sensor's history.",
};

class PowerwallCardEditor extends HTMLElement {
  setConfig(config) {
    this._config = { ...config };
    this._render();
  }

  set hass(hass) {
    this._hass = hass;
    if (this._form) this._form.hass = hass;
  }

  async connectedCallback() {
    // ha-form is loaded lazily by Home Assistant; make sure it exists.
    if (!customElements.get("ha-form") && window.loadCardHelpers) {
      try {
        const helpers = await window.loadCardHelpers();
        const c = await helpers.createCardElement({ type: "entities", entities: [] });
        if (c && c.constructor.getConfigElement) await c.constructor.getConfigElement();
      } catch (e) {
        /* ignore: form will render once HA has loaded it */
      }
    }
    this._render();
  }

  _data() {
    // Show defaults in the form, except the rate (blank = auto-detect).
    const { type, ...rest } = this._config || {};
    return { ...DEFAULTS, rate_entity: undefined, ...rest };
  }

  _render() {
    if (!this._config || !customElements.get("ha-form")) return;
    if (!this._form) {
      this._form = document.createElement("ha-form");
      this._form.schema = EDITOR_SCHEMA;
      this._form.computeLabel = (s) => EDITOR_LABELS[s.name] || s.name;
      this._form.computeHelper = (s) => EDITOR_HELPERS[s.name];
      this._form.addEventListener("value-changed", (ev) => this._changed(ev));
      this.appendChild(this._form);
    }
    this._form.hass = this._hass;
    this._form.data = this._data();
  }

  _changed(ev) {
    ev.stopPropagation();
    const value = ev.detail.value || {};
    // Only store what differs from the defaults, so the YAML stays short.
    const config = { type: this._config.type || "custom:powerwall-card" };
    for (const [k, v] of Object.entries(value)) {
      if (v === undefined || v === null || v === "") continue;
      if (k in DEFAULTS && DEFAULTS[k] === v) continue;
      config[k] = v;
    }
    this._config = config;
    this.dispatchEvent(
      new CustomEvent("config-changed", { detail: { config }, bubbles: true, composed: true })
    );
  }
}

customElements.define("powerwall-card-editor", PowerwallCardEditor);

customElements.define("powerwall-card", PowerwallCard);

window.customCards = window.customCards || [];
window.customCards.push({
  type: "powerwall-card",
  name: "Powerwall Card",
  description: "Tesla Powerwall level, charge/discharge rate and today's cost.",
  preview: true,
});
