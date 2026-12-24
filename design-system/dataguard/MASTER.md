# DataGuard — Design System Master Specification

> **Single Source of Truth:** Generated using **UI UX Pro Max v2.15.0** (`search.py --design-system --variance 3 --motion 2 --density 7` + targeted domain queries for `style: minimalism-and-swiss-style`, `style: glassmorphism`, `typography: Minimal Swiss (Inter)`, `chart: comparison/bar`, and `ux: WCAG 2.2 focus-not-obscured & accessible validation`) and tailored for DataGuard's Apple macOS HIG-inspired desktop data-management aesthetic.
>
> Companion files:
> - CSS Tokens: `design-system/dataguard/tokens.css` (imported directly by `public/styles.css`)
> - Interactive Specimen: `design-system/dataguard/preview.html`

**Project:** DataGuard — Public Data Pipeline Change Detection  
**Domain:** Data management, data quality, clothing product catalogue ingestion & pipeline monitoring  
**Dials:** Variance `3/10` (Minimal & Structured) | Motion `2/10` (Subtle `140–220ms`) | Density `7/10` (Practical Analytical Density)

---

## 1. Colour Palette (Semantic Tokens)

All colors are defined in `tokens.css` and referenced exclusively via semantic CSS custom properties.

| Semantic Token | Value | Role / Usage | Contrast vs Surface |
|----------------|-------|--------------|---------------------|
| `--bg-canvas` | `#F5F5F7` | Warm light-grey application background | — |
| `--bg-surface` | `#FFFFFF` | Solid, opaque primary data surfaces (cards, tables, charts, modals) | — |
| `--bg-subtle` | `#F8F9FA` | Secondary inset regions, table headers, filter bars | — |
| `--bg-hover` | `#F2F4F6` | Row and subtle interactive surface hover state | — |
| `--bg-glass-sidebar` | `rgba(248, 248, 250, 0.78)` | Translucent light sidebar with `blur(18px) saturate(160%)` | — |
| `--bg-glass-toolbar` | `rgba(255, 255, 255, 0.80)` | Translucent sticky top toolbar with `blur(16px) saturate(160%)` | — |
| `--text-primary` | `#1D1D1F` | Deep charcoal primary text & headings | `16.4:1` on `#FFFFFF` |
| `--text-secondary` | `#4B5563` | Supporting body text & table metadata | `7.5:1` on `#FFFFFF` |
| `--text-muted` | `#6E6E73` | Captions, axis labels, subtle hints | `5.0:1` on `#FFFFFF` |
| `--accent-primary` | `#0F766E` | Muted emerald/teal primary actions & active indicators | `5.4:1` white text |
| `--accent-hover` | `#115E59` | Hover/pressed state for primary teal controls | `7.3:1` white text |
| `--accent-soft` | `rgba(15, 118, 110, 0.09)` | Subtle teal highlight for active sidebar item & focus halo | — |
| `--status-success` | `#15803D` / `#ECFDF5` | Verified / Compatible / Combined status | `5.1:1` |
| `--status-warning` | `#B45309` / `#FFFBEB` | Drift Warning / Quarantine / Volume Shift | `5.0:1` |
| `--status-critical` | `#B91C1C` / `#FEF2F2` | Incompatible Schema Drift / Breaking Removal / Destructive | `6.4:1` |
| `--status-info` | `#0369A1` / `#F0F9FF` | Synthetic Data tags / Categorical badges / Neutral notices | `5.9:1` |
| `--border-hairline` | `rgba(15, 23, 42, 0.08)` | Subtle hairline dividers and card borders | — |
| `--border-strong` | `rgba(15, 23, 42, 0.16)` | Interactive control outlines (inputs, buttons) | — |

## 2. Typography

- **Primary UI Font Stack:** `'Inter', -apple-system, BlinkMacSystemFont, 'SF Pro Text', 'Segoe UI', Roboto, sans-serif`
- **Monospace Font Stack:** `'JetBrains Mono', ui-monospace, 'SF Mono', 'Cascadia Code', Consolas, monospace`
- **Usage Rules:**
  - Monospace ONLY for: `product_id`, schema column names, technical data types (`string`, `number`, `date`), source filenames (`clothing_baseline.csv`), and run identifiers (`#14`).
  - Tabular numerals (`font-variant-numeric: tabular-nums`) on ALL prices, counts, percentages, dates, and chart numbers so vertical columns align cleanly.
- **Type Scale:**
  - Page Title: `18px` / `600` / `-0.02em` tracking / `1.3` line-height
  - Section / Panel Heading: `14.5px` / `600` / `-0.01em` tracking
  - KPI Metric Value: `24px` / `600` / `-0.025em` tracking (`tabular-nums`)
  - Body / Table Cell: `13.5px` / `400` / `1.45` line-height
  - Table Header / Group Label: `11px` / `600` / `+0.05em` uppercase
  - Micro / Caption / Badge: `11.5px` / `500`

## 3. Spacing Scale (4px / 8px Rhythm)

- `--space-1: 4px`, `--space-2: 8px`, `--space-3: 12px`, `--space-4: 16px`, `--space-5: 20px`, `--space-6: 24px`, `--space-8: 32px`
- Page padding: `24px 28px 40px` desktop, `16px` mobile.
- Grid gaps: `16px` between cards/panels, `12px` between compact controls.

## 4. Layout & 5. Grid

- **Shell:** CSS Grid `244px 1fr` on desktop (`>= 1024px`), collapsible off-canvas drawer below `1024px` with translucent scrim.
- **Content Max-Width:** `1320px` centered/aligned inside main scroll container with `min-width: 0` enforced on every grid child to guarantee zero clipping.
- **KPI Grid:** `repeat(4, minmax(0, 1fr))` desktop → `repeat(2, minmax(0, 1fr))` tablet → `1fr` small mobile.
- **Two-Column Panels:** `repeat(2, minmax(0, 1fr))` desktop → `1fr` below `1080px`.

## 6. Borders & 7. Radii

- Hairline `1px solid var(--border-hairline)` on surfaces; `1px solid var(--border-strong)` on inputs and secondary buttons.
- Restrained Apple-like radii:
  - `--radius-xs: 5px` (badges, small pills)
  - `--radius-sm: 7px` (buttons, inputs, nav items)
  - `--radius-md: 10px` (metric cards, panels, source cards)
  - `--radius-lg: 14px` (modal dialogs)

## 8. Shadows & Elevation

- `--shadow-xs`: `0 1px 2px rgba(15, 23, 42, 0.04)` (solid cards & controls)
- `--shadow-sm`: `0 2px 8px rgba(15, 23, 42, 0.05), 0 1px 2px rgba(15, 23, 42, 0.03)` (elevated panels / floating toolbar)
- `--shadow-modal`: `0 20px 44px rgba(15, 23, 42, 0.16), 0 2px 8px rgba(15, 23, 42, 0.06)` (modal dialogs)

## 9. Glass Surfaces (Restrained Use Only)

Applied strictly to chrome & overlays — NEVER to main tables, data panels, or chart backgrounds:
- **Sidebar:** `background: var(--bg-glass-sidebar); backdrop-filter: blur(18px) saturate(160%); border-right: 1px solid var(--border-hairline);`
- **Top Toolbar:** `background: var(--bg-glass-toolbar); backdrop-filter: blur(16px) saturate(160%); border-bottom: 1px solid var(--border-hairline);`
- **Modal Backdrop:** `background: rgba(15, 23, 42, 0.34); backdrop-filter: blur(6px);`

## 10. Navigation

- Light translucent sidebar (`244px` width) with compact DataGuard mark and 4 clear sections:
  - **WORKSPACE:** Overview, Data Sources, Pipeline Runs
  - **DATA QUALITY:** Schema Changes, Data Quality, Quarantine
  - **DATA MANAGEMENT:** Curated Catalogue
  - **REPORTING:** Reports
- Consistent `16px` crisp inline SVG outline icons (`stroke-width: 1.75`, `aria-hidden="true"`).
- Active item uses subtle teal wash (`--accent-soft`), crisp teal text (`--accent-primary`), and a refined `3px` vertical left indicator bar.

## 11. Buttons

- **Primary (`.btn-primary`):** Solid muted teal `#0F766E`, white text, subtle border & shadow; hover `#115E59`.
- **Secondary (`.btn`):** Solid white `#FFFFFF`, hairline strong border, deep charcoal text; hover `#F4F5F7`.
- **Destructive (`.btn-danger`):** Soft white/tinted surface with muted crimson `#B91C1C` text & border; hover `#FEF2F2`. Always opens a confirmation dialog for irreversible deletions.
- **Tertiary / Ghost (`.btn-ghost`):** Transparent background for compact toolbar/table actions; hover `--bg-hover`.
- All buttons have `cursor: pointer`, `white-space: nowrap`, min height `32px` (standard) or `28px` (compact table action), and `160ms ease` transitions without layout-shifting transforms.

## 12. Forms

- Clean labeled inputs (`min-height: 36px`), explicit required markers (`*`), teal focus ring (`0 0 0 3px rgba(15, 118, 110, 0.16)`), inline validation messaging, and `role="alert"` error summaries.

## 13. Tables

- Opaque white surface (`#FFFFFF`), soft subtle header (`#F8F9FA`), `1px` hairline row separators, subtle hover tint (`#F6F8F9`), `white-space: nowrap` on IDs/prices/dates/actions, right-aligned numeric columns with `tabular-nums`, and clean horizontal scroll wrapper on smaller viewports without page-level overflow.

## 14. Charts

- Built in crisp responsive SVG from live SQLite API data, with direct labels, sensible axis padding (preventing any right-edge or top-label collision), restrained palette (teal `#0F766E`, soft amber `#D97706`, muted red `#DC2626`, slate `#64748B`), baseline reference markers, and interactive hover/focus floating tooltips.

## 15. Status Indicators & 16. Notifications

- Compact semantic pills with dot indicators (so color is never the sole indicator), paired with clear text (`Compatible`, `Drift Warning`, `Incompatible Drift`, `Quarantined`, `Promoted`, `Synthetic Data`).
- Dismissible inline status notifications with `role="status"` / `aria-live="polite"` (or `role="alert"` for errors).

## 17. Modals & Dialogs

- Clean white `14px`-radius card over translucent blurred scrim (`backdrop-filter: blur(6px)`), sticky header/footer for small viewports (`max-height: 90vh; overflow-y: auto`), close button, Escape key support, focus management, and dedicated Confirmation Dialog for destructive actions (`Delete`, `Reset Database`).

## 18. Interaction States & Motion

- Transitions restricted to `150–200ms cubic-bezier(0.2, 0, 0, 1)` on color, background, border, opacity, and box-shadow.
- `@media (prefers-reduced-motion: reduce)` disables all transitions and transforms cleanly.

## 19. Accessibility

- Contrast ratio `>= 4.5:1` for all body and label text.
- Visible `:focus-visible` ring (`2px solid var(--accent-primary)` with `2px` offset) and `scroll-padding-top: 76px` so sticky toolbar never obscures focused controls (WCAG 2.2 Focus Not Obscured).
- Decorative icons marked `aria-hidden="true"`; icon-only buttons carry explicit `aria-label`.

## 20. Responsive Breakpoints

- `1440px+` (Desktop wide): `244px` translucent sidebar + 4-col KPI grid + 2-col analytical panels.
- `1280px` (Laptop): Comfortable fluid workspace with zero clipped headers or buttons.
- `<= 1024px` (Tablet): Collapsible slide-over translucent sidebar with topbar menu button + 2-col KPI grid + single-column analytical panels.
- `<= 640px` / `390px` (Mobile): Compact header, single-column KPI/cards, horizontally scrollable tables inside card frames, full-width bottom-friendly modals, zero document-level horizontal overflow.
