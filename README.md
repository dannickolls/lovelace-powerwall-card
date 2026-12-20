# Powerwall Card

A Home Assistant Lovelace card for a Tesla Powerwall.

![preview](preview.png)

- Battery level: animated battery, coloured by level, dashed line at the backup reserve
- Charging / discharging / idle, the rate in W/kW, and time to full or to reserve
- Energy charged and discharged today
- What today's charging cost, what the discharged energy would have cost from the
  grid, and the net saving

Costs are priced per 5-minute slot at the tariff rate in force at the time, using
Home Assistant's own 5-minute statistics, so time-of-use tariffs (e.g. Octopus
Intelligent Go) come out right and no extra sensors or helpers are needed.

## Requirements

- The [Tesla Fleet](https://www.home-assistant.io/integrations/tesla_fleet/) (or
  Teslemetry) integration, which provides the `sensor.my_home_*` Powerwall sensors
- A sensor with your import rate per kWh. With the
  [Octopus Energy](https://github.com/BottlecapDave/HomeAssistant-OctopusEnergy)
  integration it is found automatically.

## Install

### HACS

1. HACS → ⋮ → Custom repositories → add this repo's URL, type **Dashboard**.
2. Find **Powerwall Card** in HACS, install, then reload the browser.

### Manual

1. Copy `powerwall-card.js` to `/config/www/`.
2. Settings → Dashboards → ⋮ → Resources → add `/local/powerwall-card.js`
   as a **JavaScript module**.

## Configuration

Add the card from the dashboard editor (search for **Powerwall**). Every setting
can be changed in the card's visual editor, or in YAML:

```yaml
type: custom:powerwall-card
```

Every option is optional:

| Option | Default | |
|---|---|---|
| `name` | `Powerwall` | Card title |
| `soc_entity` | `sensor.my_home_percentage_charged` | Battery level % |
| `power_entity` | `sensor.my_home_battery_power` | Battery power (Tesla: negative while charging) |
| `charged_entity` | `sensor.my_home_battery_charged` | Energy charged, resetting daily |
| `discharged_entity` | `sensor.my_home_battery_discharged` | Energy discharged, resetting daily |
| `rate_entity` | first Octopus import `…_current_rate` sensor | Import price per kWh |
| `reserve_entity` | `number.my_home_backup_reserve` | Backup reserve % |
| `grid_status_entity` | `sensor.my_home_grid_status` | Shows an "Off grid" badge |
| `capacity` | `13.5` | Usable kWh, for time estimates |
| `currency` | `GBP` | Currency of the rate sensor |
| `invert_power` | `false` | Set `true` if your power sensor is positive while charging |
| `idle_threshold` | `50` | Watts below which the battery shows as idle |
| `stats_refresh` | `300` | Seconds between cost recalculations |
| **Layout and size** | | |
| `layout` | `horizontal` | `horizontal` (battery beside details) or `vertical` (battery above) |
| `battery_size` | `96` | Battery graphic width in px; the % text scales with it |
| `text_size` | `100` | Text size in % |
| `transparent` | `false` | Remove the card background and border |
| **Show and hide** | | |
| `show_name` | `true` | Title |
| `show_grid_badge` | `true` | "Off grid" badge during a power cut |
| `show_status_detail` | `true` | Time to full / to reserve, or kWh stored |
| `show_rate` | `true` | Current import rate |
| `show_today` | `true` | Today's energy and cost section |
| `show_net` | `true` | Net saving row |
| `show_reserve_line` | `true` | Dashed reserve line on the battery |
| `animate` | `true` | Charge/discharge animation |
| **Colours** | | |
| `color_high` / `color_mid` / `color_low` | theme | `[r, g, b]` or any CSS colour |
| `mid_threshold` | `50` | Level % below which `color_mid` is used |
| `low_threshold` | `20` | Level % below which `color_low` is used |
| **Behaviour** | | |
| `tap_more_info` | `true` | Tap the battery, status or today's rows to open that sensor's history |

If your Tesla site isn't named "My Home", your entity IDs will differ: set the
entity options to match.
