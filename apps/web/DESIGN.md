# EPScheduler Web Console Design Baseline

English | [简体中文](DESIGN.zh-CN.md)

> Applies to: `apps/web` (React 19 + Vite 7 + TypeScript strict + Ant Design 6 + @xyflow/react 12 + react-router-dom 7 + dayjs).
> This document is the single design source of truth for the implementation: colors, typography, spacing, radii, shadows, status colors, information architecture and page layouts all follow it.
> Style keywords: **Chinese-language, warm-paper editorial, ink-black primary actions, restrained operations console**. Do not clone legacy pages; do not use corporate logos, business terms, external fonts, external images or anonymous analytics.

## 1. Design Direction

> **Scope (mandatory)**: This warm-paper editorial system is the single visual baseline for every EPScheduler Web page — existing and future, built-in routes and plugin-owned iframe pages. New pages must reuse the tokens and component patterns in this document; do not introduce a second theme, external fonts, or a different button/card/focus language. When an existing page is changed, bring it into this baseline in the same change. The acceptance checks (axe with zero serious/critical violations, readable contrast, no horizontal overflow at 1440/1024/819, visible focus, unchanged test IDs and copy) apply equally to new pages.

1. **Status first**: When operators open a page, they should immediately see "what is running, what failed, what has not been published." Color only carries semantics: status colors are used only for badges, canvas nodes and alert bars; no decorative gradients or large color blocks.
2. **Warm paper + ink black**: A warm paper canvas `#FCFAF8`, white content cards on warm hairlines `#F0EBE5`, an ink text ladder, and a primary accent of ink black `#111111` for primary pill actions. Orange `#FB8147` is reserved for focus rings and tiny accent punctuation — never a CTA fill. Semantic colors use a soft tint + accessible dark text + hairline in the same hue; destructive actions keep a separate danger red. This adapts the warm-paper editorial reference to a dense operations console: no marketing hero, video, custom cursor, scroll-reveal or typewriter effects.
3. **Information density with editorial calm**: Body 14px, captions 12px, page titles 30px/400 and card titles 18px/700; cards use 20–24px padding and 24px radius; one ink-black pill primary button per screen, secondary actions are 1px ink outlines.
4. **One editing spine**: The job editor uses three regions — "node catalog → canvas → inspector". Save, validate, test run, real run, publish, enable/disable and revision history are all reachable from the same page header. On wide screens (≥1360px) the three columns sit side by side; at <1360px (including 1280) the left and right regions move into drawers so the canvas is not squeezed.
5. **Trustworthy and recoverable**: Destructive actions (deleting jobs/users, stopping runs, real-mode runs, disabling/uninstalling/rolling back plugins) always require a second confirmation. The confirmation title and body name the target and state the consequences; the confirm button uses the danger color and an action verb; initial focus lands on Cancel. Every failure preserves the cause, can be retried, and never swallows errors.
6. **Honest data sources**: By default the console connects directly to the real `/api`. Local demo data is enabled only when `VITE_USE_MOCK=true` is explicitly set, and a persistent "Demo data" badge is shown in the top bar; endpoints not yet implemented by the real backend show explicit error/unavailable states rather than being disguised with fake data.
7. **Flat by default, warm by detail**: White cards have no resting drop shadows (only a warm hairline); elevation appears on hover for interactive cards/nodes and on floating layers. Warm surfaces (`#FCFAF8` / `#F7F3EF` / `#F0EBE5` / `#E8E2DA`) replace cool gray-blue; system PingFang SC / Noto Sans SC and a Geist Mono fallback stack are used — no external fonts, images, corporate logos or analytics.

## 2. Design Tokens

All tokens are defined as CSS custom properties in `src/styles/tokens.css`, and mapped to Ant Design `ConfigProvider` `theme.token` and `@xyflow/react` variables; component styles never hard-code raw colors.

### 2.1 Colors

| Token | Value | Purpose |
|---|---|---|
| `--color-bg` | `#FCFAF8` | Warm paper page canvas |
| `--color-bg-subtle` | `#F7F3EF` | Secondary warm surface, table header, read-only areas |
| `--color-surface` | `#FFFFFF` | Cards, panels, popovers |
| `--color-surface-hover` | `#F7F3EF` | Row/item hover |
| `--color-surface-active` | `#F0EBE5` | Selected item / active warm fill |
| `--color-border` | `#F0EBE5` | Warm hairline dividers and card edges |
| `--color-border-strong` | `#E8E2DA` | Group boundaries, strong warm borders |
| `--color-control-border` | `#8F877F` | Input/control borders (warm neutral, ≥3:1 on white) |
| `--color-text` | `#1A1A1A` | Primary ink text |
| `--color-text-secondary` | `#4A4A4A` | Secondary text |
| `--color-text-tertiary` | `#666666` | Helper text, placeholders (≥4.5:1) |
| `--color-text-disabled` | `#6B6B6B` | Disabled text (kept readable, never low-opacity body copy) |
| `--color-primary` | `#111111` | Primary ink-black accent (white-text contrast >16:1) |
| `--color-primary-hover` | `#2B2B2B` | Primary hover |
| `--color-primary-active` | `#000000` | Primary pressed |
| `--color-primary-soft` | `#F0EBE5` | Warm selected/primary tint |
| `--color-primary-border` | `#D8D1C8` | Warm tint border |
| `--color-focus` | `#FB8147` | Orange focus ring (2px solid + 2px offset); never used as a CTA fill |
| `--color-danger` | `#C0362C` | Destructive action/failure text |
| `--color-danger-hover` / `--color-danger-active` | `#A62D25` / `#8F241E` | Danger hover/pressed |
| `--color-danger-soft` / `--color-danger-border` | `#FCEDEA` / `#F1BDB6` | Failure tint / border |
| `--color-warning` | `#8A5300` | Warning text (≈5.5:1 on `#FFF4E2`) |
| `--color-warning-soft` / `--color-warning-border` | `#FFF4E2` / `#F0D39A` | Warning tint / border |
| `--color-success` | `#1F6F2E` | Success text (≥5.9:1 on white) |
| `--color-success-soft` / `--color-success-border` | `#EDF6EA` / `#CFE8C8` | Success tint / border |
| `--color-info` | `#1D4ED8` | Information/running text |
| `--color-info-soft` / `--color-info-border` | `#EEF4FF` / `#C7D8FB` | Information tint / border |
| `--color-neutral` | `#4A4A4A` | Neutral status text |
| `--color-neutral-soft` / `--color-neutral-border` | `#F0EDE8` / `#DDD6CC` | Neutral status tint / border |
| `--color-overlay` / `--color-mask` | `rgba(20, 16, 12, 0.42)` | Warm modal mask |
| `--color-disabled-bg` / `--color-disabled-text` / `--color-disabled-border` | `#F2EEE9` / `#6B6B6B` / `#E8E2DA` | Disabled controls |
| `--color-topbar` | `rgba(252, 250, 248, 0.92)` | Sticky top bar warm paper (with blur) |
| `--color-hover-wash` | `rgba(20, 16, 12, 0.04)` | Outline-button hover wash |
| `--color-code-inline-bg` / `--color-code-inline-text` | `#ECEEEF` / `#3F4046` | Inline code chips |
| `--color-code-text` | `#383A42` | Light code/log text |

### 2.2 Status Color Mapping (text + icon + color together, never color alone)

| Semantics | Run status RunStatus | Node status NodeStatus | Badge color |
|---|---|---|---|
| Waiting | `pending` | `pending` | Neutral warm `neutral` |
| Running | `running` | `running` | Info blue `info` + spinning/pulsing icon |
| Success | `success` | `success` | Success green `success` |
| Failed | `failed` | `failed` | Danger red `danger` |
| Cancelled | `cancelled` | `cancelled` | Neutral warm `neutral` |
| Interrupted | `interrupted` | — | Warning amber `warning` |
| Skipped | — | `skipped` | Neutral warm `neutral` (dashed border) |

Plugin status: `active` success green (enabled), `disabled` neutral warm (disabled), `failed` danger red (error).
Revision status: `revisionDirty=true` warning amber "Unpublished changes"; `revisionDirty=false` and `revisionNo!=null` success green "Published rN"; `revisionNo=null` neutral "Unpublished".
Status badges use soft semantic backgrounds with matching dark text and hairline border; color is always paired with text/icon.

### 2.3 Typography

| Token | Value |
|---|---|
| `--font-sans` | `"PingFang SC", -apple-system, BlinkMacSystemFont, "MiSans", "Noto Sans SC", "Microsoft YaHei", "Hiragino Sans GB", "Segoe UI", sans-serif` |
| `--font-mono` | `"Geist Mono", ui-monospace, "SFMono-Regular", "SF Mono", "Cascadia Mono", Consolas, "Liberation Mono", Menlo, monospace` |

| Token | Size / line height / weight | Purpose |
|---|---|---|
| `--text-page-title` | 30px / 1.25 / 400 (letter-spacing -0.01em) | Page h1 — calm editorial hierarchy by scale and space |
| `--text-section` | 18px / 24px / 700 (tracking -0.18px) | Card/section titles |
| `--text-subsection` | 14px / 22px / 600 | Form group titles, panel titles |
| `--text-body` | 14px / 22px / 400 | Body text, forms, primary table information |
| `--text-small` | 13px / 20px / 400 | Secondary table content, descriptions |
| `--text-caption` | 12px / 18px / 400 | Table headers, badges, helper text (minimum readable size, never below 12px) |
| `--text-code` | 12px / 22px / 400 | Logs, JSON, YAML, identifiers (monospace) |

Numbers (times, durations, counts, version numbers, run sequence numbers) uniformly use `font-variant-numeric: tabular-nums`; codes, SHA-256 hashes, version numbers and key stats use the mono stack (Geist Mono when available, ui-monospace fallback). Durations use one format: below 1s show `350ms`, otherwise `1.2s`, `2m 05s`, `1h 03m`; unfinished shows `—`. No external fonts are loaded; the system stack is used on every platform.

### 2.4 Spacing

4px base: `--space-1: 4px`, `--space-2: 8px`, `--space-3: 12px`, `--space-4: 16px`, `--space-5: 20px`, `--space-6: 24px`, `--space-8: 32px`, `--space-10: 40px`.

Conventions: 20px between page header and content (16px gap in the page flex column plus card padding); cards pad 20–24px (compact cards 14px); form group spacing 18–20px; filter spacing 12px; button group spacing 8px; content area pads 28px top / 24px sides / 40px bottom (16px sides under 1200px; 20/16/32 mobile).

### 2.5 Radii

`--radius-xs: 4px` (badges, tags, inline code), `--radius-sm: 8px` (small controls, menu options, inline blocks), `--radius-md: 12px` (inputs/selects use 10px, code blocks, table containers, stat cells are 16px), `--radius-lg: 16px` (interactive cards, canvas nodes, dropdowns/popovers, login demo block), `--radius-xl: 24px` (main cards and modals; mobile cards 18px), `--radius-pill: 999px` (primary/secondary/action buttons, login submit, user-menu trigger). Inputs, pickers and selects use 10px; login card 28px; icon-only buttons are circular.

### 2.6 Shadows

`--shadow-xs: 0 1px 2px rgba(26, 22, 18, 0.03)`; `--shadow-sm: 0 8px 28px rgba(26, 22, 18, 0.08)`; `--shadow-md: 0 4px 24px rgba(20, 16, 12, 0.08), 0 1px 4px rgba(20, 16, 12, 0.04)`; `--shadow-focus: 0 0 0 3px rgba(251, 129, 71, 0.28)`. White cards are flat at rest (1px warm hairline, no resting shadow); interactive cards/nodes lift with `translateY(-1px)` + soft `--shadow-sm` on hover; dropdowns, popovers, messages and modals use `--shadow-md`.

### 2.7 Layout Tokens

`--layout-sidebar: 216px`; `--layout-sidebar-collapsed: 60px`; `--layout-topbar: 56px`; `--layout-page-pad: 24px` (16px at <1200px); `--layout-editor-palette: 220px`; `--layout-editor-inspector: 330px`; `--layout-content-max: 1600px`; `--z-header: 20`.

### 2.8 Motion

Used only for state feedback and hover lift: `--motion-fast: 140ms ease`, `--motion-base: 220ms cubic-bezier(0.23, 1, 0.32, 1)`. Hover lifts/micro-shadows use the base curve; color/opacity transitions use the fast curve. When `prefers-reduced-motion: reduce` is supported, turn off transitions and spin animations (the running indicator becomes a static dot). No custom cursor, typing/reveal animation or announcement marquee is used in the console.

### 2.9 Component Styling (Implementation Contract)

- **Shell**: warm paper app background; cream sidebar `#FCFAF8` with a `#F0EBE5` hairline right border; black brand mark (32px, 10px radius) with 16px/600 wordmark + 11px secondary subtitle; nav items 40px tall, 10px radius, warm `#F0EBE5` hover, active item is a solid ink-black pill with white text/icon (no left indicator bar); top bar is translucent warm paper (`--color-topbar` + 10px blur) with a hairline bottom; crumb is 13px warm secondary text with ink current page; user menu trigger is a pill with warm hover and black circular avatar; content area pads 28px/24px/40px.
- **Login `/login`**: warm paper canvas with a subtle warm radial wash; centered brand block with a 48px black rounded-14 mark, 34px/500 wordmark and 13px tagline; white card with 1px warm hairline, 28px radius, 34px padding and soft `--shadow-md`; title 28px/500; full-width 46px ink-black pill submit; warm `#F7F3EF` demo panel (16px radius, no dashed amber); secondary copy `#666`.
- **Page header & cards**: page title 30px/400 with 14px secondary description; cards white, 1px warm hairline, 24px radius, 20–22px padding, no resting shadow; card title 18px/700 tracking -0.18px; mobile cards 18px radius/16px padding and page title 26px.
- **Buttons**: primary is an ink-black pill (`999px`) with white text, hover `#2B2B2B` + `translateY(-1px)` + soft dark shadow; secondary is transparent/white with a 1px ink outline pill, hover `rgba(20,16,12,.04)` wash + `translateY(-1px)`; danger primary uses the danger red pill; danger outline is red text/border; icon-only buttons are circular; link/text buttons stay text (ink) with underline on link hover.
- **Forms & tables**: inputs/selects/pickers 10px radius, warm strong border `#8F877F`, white fill, hover ink border; focus uses the orange `controlOutline`/outline ring; labels 13px/500 ink; validation errors danger red; table container 14px radius, header `#FAF7F3` with 12px secondary text, rows separated by warm hairline, row hover `#F7F3EF`, action column fixed right; pagination items 8px radius.
- **Modals & drawers**: modal content 24px radius, 24px/26px padding, 20px title, soft `--shadow-md`; confirm title 18px/600; drawer header/body/footer warm padding and hairline separation; dropdown/select panels 16px radius with soft shadow, menu items 10px radius; popover 16px radius; tooltip 12px radius dark ink `#1A1A1A`; messages 14px radius.
- **Alerts, tags, code & logs**: alerts 12px radius with semantic soft tint/dark text/hairline; tags 4px radius; code blocks and log viewers are light — white/near-white surface, 12px radius, 12px mono / 22px line-height, text `#383A42`, inline code chips `#ECEEEF` on `#3F4046`; log line hover warm `#F7F3EF`.
- **Editor & canvas**: React Flow canvas background `#FAF7F3`; node cards white, 16px radius, warm `#E8E2DA` hairline, no resting shadow, hover lift + border `#8F877F`; selected node has an ink border plus orange focus ring (`0 0 0 2px white, 0 0 0 4px #FB8147`); edges `#C9C0B5` (selected `#1A1A1A`, connection line `#FB8147`), edge labels `#4A4A4A` on `#FAF7F3`; minimap/controls white with 12px radius; run nodes use 16px radius, white at rest, soft info/danger semantic tint only for running/failed states; node list items 12px radius.
- **Settings & plugin views**: settings nav is a white 20px-radius panel with warm active rows (`#F7F3EF`) and ink text; stat cells are warm `#FAF7F3` 16px-radius blocks with mono numerals; catalog cards are 18px radius with no resting shadow and warm hover lift; built-in/third-party plugin rows follow the same white-card/hairline language.
- **Plugin-owned Web pages**: pages served from a plugin's `web/` directory load in same-origin iframes and do not inherit console CSS. They must bundle self-contained assets that match the warm-paper language: `#FCFAF8` canvas, white 24px-radius cards with `#F0EBE5` hairline and no resting shadow, `#FAF7F3` table headers with warm row hover, ink-black pill primary buttons (`#111111`/white; hover `#2B2B2B`), 1px ink outline secondary pills, red pill danger (`#C0362C`), orange `#FB8147` focus rings only, 4px semantic soft badges with accessible dark text, 10px inputs with `#8F877F` border, 24px modals with fixed header/footer and internal scrolling, the system PingFang SC + Geist Mono fallback stack, and no external fonts/images/network requests. Plugin pages must keep their existing test IDs, API routes, copy, keyboard focus and Escape behavior.
- **Accessibility**: orange is never the only semantic cue; all text/semantic pairs above are chosen for contrast (≥4.5:1 for essential text on their surfaces), focus rings remain visible on every interactive control, status is always text + icon + color, and motion is disabled under reduced-motion.

## 3. Information Architecture and Routes

Global shell: fixed left navigation (216px; collapses to a 60px icon rail at <1200px, keeping tooltips and `aria-label`), a 56px top bar on the right (breadcrumb/current page, Demo data badge, user menu: display name + role, 修改密码, Sign out).

| Route | Page | Navigation | Access role |
|---|---|---|---|
| `/login` | Login | Standalone layout | Signed out |
| `/jobs` | Jobs list | Jobs | All roles |
| `/jobs/:code` | Job editor | Jobs (highlighted) | Readable by all; edit/run/publish gated by role |
| `/runs` | Run history (filterable via `?jobCode=` (legacy read alias `?job_code=`), `?status=`, `?triggerType=` or legacy `?trigger_type=`) | Run history | All roles |
| `/runs/:jobCode/:runSeq` | Run details | Run history (highlighted) | All roles |
| `/batch-runs` | Batch runs (owned by `backfill` plugin page `batch-runs` / `web:batch-runs`; requires `api:backfill`) | Batch runs | All authenticated roles; page hidden/unavailable when the backfill plugin, `web:batch-runs` or `api:backfill` is disabled; legacy `/backfill` redirects here |
| `/alerts` | Alert center (owned by `alerts` plugin page `alerts` / `web:alerts`; requires `api:alerts`) | Alerts | All authenticated roles; page hidden/unavailable when the alerts plugin, `web:alerts` or `api:alerts` is disabled |
| `/catalog` | Node catalog | Node catalog | All roles |
| `/files` | File manager (own files; requires assets plugin `web:files` + `api:assets`) | File manager | All authenticated roles; viewer/operator can manage their own files but cannot edit jobs |
| `/plugins` | Plugin management (install wizard; single built-in group collapsed by default) | Plugins (admin only) | Admin only (lifecycle/management APIs require admin; `GET /api/plugins` is readable by all roles); direct access by non-admins shows a no-permission page |
| `/settings` | Settings (`?tab=info|users|audit` for eligible admins plus plugin settings tabs for all roles) | Settings (all authenticated roles) | All authenticated roles; page owned by the `settings` plugin (page id `settings`, component `web:settings`, `canDisable:false`) and independent of `admin`; admins with the admin plugin active see system sections (users/audit additionally require `api:users`/`api:audits`), other roles and admin-disabled states show plugin settings only |
| `/system` | Legacy redirect to `/settings` (query string and hash preserved) | — | Same access rules as the target page |
| `*` | 404 | — | Provides a link back to the jobs list |

Role capabilities (the frontend gates by hierarchy `admin > editor > operator > viewer`; the backend remains the final arbiter): view everything; `operator+` can run/stop/retry; `editor+` can create/edit/save/validate/publish/roll back revisions/enable-disable jobs/delete jobs; `admin` can manage plugins, users and audit. File management is separate: every authenticated role may manage its own personal files on `/files` without gaining job-edit rights. Unauthorized actions are not rendered or are disabled with a reason (tooltip/note).

## 4. Global Component Specifications

- **Page header PageHeader**: Left: h1 (30px/400, -0.01em) + a one-line description (14px secondary text); right: primary and secondary actions (pill buttons, 8px gap). Content begins 20px below the page header.
- **Card**: white background, `1px solid var(--color-border)` warm hairline, radius 24 (18 on mobile), padding 20–22px (16px mobile), no resting shadow; title 18px/700 (tracking -0.18px); filters and actions may sit on the right.
- **Status badge StatusTag**: `icon + Chinese label`, radius 4, semantic soft background + accessible dark text + lighter border in the same hue; height 22px; do not use antd's default multicolor tag palette.
- **Button hierarchy**: one primary button per screen, rendered as an ink-black pill (solid `#111111` with white text); secondary actions are pill buttons with 1px ink outlines on transparent/white fill; danger outline uses red text/border and solid danger appears only inside the confirmation modal; link/text buttons stay text (ink, underline on hover). The editor toolbar decides its single primary button by state: when there are unsaved changes "Save" is primary; when clean and publishable "Publish" is primary; "Real run" uses a danger outline and is solid danger only inside the confirmation modal. Confirm buttons use action verbs (e.g. "Delete job", "Stop run", "Confirm install"), never "OK".
- **Confirmation dialogs**: title = action + target; body = consequences + whether recoverable; `okButtonProps.danger: true`; every destructive confirmation (including destructive steps in custom Modals) explicitly puts initial focus on Cancel/Back (`Modal.confirm` uses `autoFocusButton: 'cancel'`, custom Modals use `autoFocus` or focus after opening), so pressing Enter immediately after opening never triggers the destructive action; Esc cancels; focus returns to the trigger after closing.
- **Empty / error / loading states**: the three must be visually distinguishable. Loading uses skeletons or a labeled loading indicator; empty states offer a next action (create / clear filters / go install plugins); error states show the cause (`error.message`) + a "Retry" button; disabled controls state the reason.
- **Focus**: global `:focus-visible { outline: 2px solid var(--color-focus); outline-offset: 2px; }` with orange `#FB8147`; antd controls sync `controlOutline` to the same orange; never hide any focus ring. Canvas nodes have `tabIndex=0`, Enter/Space selects; the canvas provides a "node list" keyboard alternative path and an "Add edge" form (from/to selects).
- **Code/log/JSON areas**: light surfaces (white code blocks/log viewers, 12px radius, 12px mono / 22px line height, **text `#383A42`), inline code chips `#ECEEEF` background with `#3F4046` text; internal `overflow:auto`, `white-space: pre-wrap; overflow-wrap:anywhere` (JSON/YAML); logs in `pre` preserve whitespace and may scroll horizontally inside their own container without breaking the page; long identifiers wrap.
- **Tables**: default `size="middle"`, headers 12px secondary text on warm `#FAF7F3`, 14px cells in white rows separated by warm `#F0EBE5` hairlines, row hover `#F7F3EF`, row height ~44px; container radius 14px; long text uses `ellipsis` + `title`/details; numbers and times are tabular mono; action column fixed on the right (`fixed="right"`), the table itself scrolls via `scroll.x`, and the page never scrolls horizontally.
- **Icons**: use `@ant-design/icons` consistently; icon-only buttons must have `aria-label` and `title`.

## 5. Key Page Wireframes

### 5.1 Login `/login`

```
+------------------------------- neutral light gray bg -------------------------------+
|                          [EPS]  EPScheduler                                          |
|                   Visual DAG job scheduling · pluggable nodes                        |
|                     +----------------------------------+                             |
|                     | Sign in                          |                             |
|                     | Username [______________________] |                             |
|                     | Password [_________________ Show] |                             |
|                     | [ Signing in… / Sign in ]         |                             |
|                     | Error bar (credentials / network) |                             |
|                     +----------------------------------+                             |
|                 (demo mode only) demo accounts: admin / editor / …                   |
+--------------------------------------------------------------------------------------+
```

Centered single card 400px (narrow screens `min(400px, 100% - 32px)`); initial focus on username; Enter submits; empty fields are validated inline; while submitting the button is disabled and shows "Signing in…"; on success redirect to `location.state.from`; on failure keep the username and clear the password; never echo the password.
- Self password change: available to every authenticated role from the user menu (修改密码, testid `user-menu-change-password`). The 修改密码 modal (`change-password-form`) contains 原密码 (`change-password-current`), 新密码 (`change-password-new`; at least 6 characters, no other composition/max-length restrictions), 确认新密码 (`change-password-confirm`), an info alert titled "修改后当前登录保持有效，其他设备上的登录会失效。" with description "新密码至少 6 位，不限制字符组成。", and footer buttons 取消 / 确认修改 (`change-password-submit`). A wrong current password shows the inline error "原密码不正确，请重新输入"; success shows the toast "密码已修改", closes the modal, and keeps the current session valid.

### 5.2 Jobs list `/jobs`

```
Jobs                                         [Refresh] [New job]
Manage scheduled job drafts, published versions and run status
+ Card -------------------------------------------------------------------------+
| [Search name/code/owner] [Group v] [Enabled v] [Clear filters]     N total     |
| +------------+------+--------------+---------+---------------+-------+--------+ |
| | Job        |Group | Schedule     | Status  | Last run      | Next  |Actions | |  <- scrolls inside table container; first and action columns fixed
| +------------+------+--------------+---------+---------------+-------+--------+ |
|                                                         [< 1 2 3 >]             |
+--------------------------------------------------------------------------------+
```

- Columns: Job (name 14px bold + monospace code + truncated description), Group, Schedule summary, Status (enabled/disabled + revision `rN` / "Unpublished changes"), Last run (status badge + relative time/duration), Next run, Actions (Edit; Run = test run/real run; More = enable/disable, delete). The search box is debounced 300ms; filters and pagination are written to the URL query so they survive back navigation.
- New job modal: code (`[a-z0-9][a-z0-9._-]*`, immutable after creation), name, description, group; on successful creation, navigate to the editor.
- States: initial skeleton; error card with cause + retry; empty list guides to create a job; no filter results offer "Clear filters"; row actions are disabled by role with a Tooltip explaining why; enable/disable confirmation explains "only switches scheduled triggering; does not change revisions or drafts; disabled jobs can still be run manually/via Webhook"; real runs first show run parameters and a confirmation; delete is available only after disabling, and its confirmation states it is irreversible.

### 5.3 Job editor `/jobs/:code`

```
<- Jobs / <Job name>  [Enabled] [r3 · Unpublished changes]
+ Toolbar (wraps) -----------------------------------------------------------------+
| [Node catalog] [Save] [Validate] [Revision history] [3 issues]  … [Test run] [Real run] [Publish] [Enable/Disable] [More v] |
+-----------------------------------------------------------------------------------+
+ Node palette 236 + + Canvas (React Flow) -------------------+ + Inspector 344 ------+
| [Search nodes…]   | | Toolbar: Fit view / zoom / connection hint | | [Node config][Job settings][3 issues] |
| v General         | |   +---------+      +---------+         | | Node title / type / side effects      |
|   . No-op         | |   | Node A  |----->| Node B  |         | | Schema form (JSON Schema)             |
|   . Condition     | |   +---------+      +---------+         | | Retry override / Timeout override / Resource |
| v Data            | |        Controls / MiniMap               | | [Delete node]                         |
| … (by category)   | |  Empty hint: drag a node from the left or click Add | | [Save] (save draft)             |
+-------------------+ +----------------------------------------+ +---------------------------+
```

- **Wide screens (≥1360px)**: three columns side by side; the canvas takes the remaining width; panels scroll vertically internally with a fixed action bar at the bottom.
- **<1360px (including 1280)**: the node palette moves into a left Drawer and the inspector into a right Drawer (auto-opened when selecting a node or clicking "Properties"); the page header toolbar keeps "Node catalog" and "Properties" entries; the canvas fills the main area and still supports dragging/zooming/connecting. No page-level horizontal scrolling at 1024 and 819 equivalent widths.
- **Node palette**: grouped by `category` (collapsible); each item shows displayName + monospace code + a small side-effect badge; unavailable nodes (`available=false`) are grayed out with their reason shown and cannot be dragged; supports dragging onto the canvas or clicking "Add" to place at the viewport center; if catalog loading fails, the panel shows an error + retry without affecting the already-loaded canvas.
- **Canvas**: custom node cards show the title (`title || displayName || typeCode`), type code and validation issue badges (error red / warning amber); the selected state uses a 2px primary-color border + outer glow + top-left check mark; nodes are keyboard-focusable and Enter selects; bottom-right Controls (zoom in/out, fit view); edges carry arrows; selecting an edge lets you edit its `condition` or delete it in the inspector; self-loops and duplicate edges are rejected with a message; deleting a node requires confirmation (stating that its connected edges will also be deleted); node positions `pos` inside the canvas are written back to the draft and mark it dirty; with ≥10 nodes the view can zoom to fit all. An empty canvas shows the hint "Drag a node from the node catalog on the left or click Add to add the first node". Keyboard alternative: the node palette/inspector top provides an "Add edge" form (from/to selects + condition) so edges can be created without drag and drop.
- **Inspector tabs**:
  - "Node config": when nothing is selected, shows the canvas overview and hints (or a shortcut to "Job settings"); when a node is selected, shows: node key (editable, must be unique), title, type (read-only + source plugin), side-effect note, dynamic form rendered from `configSchema` (supports `string` / `number` / `integer` / `boolean` / `enum` / `array` / `object`, multiline `textarea`; rendered from `title`, `enum`, `required` with long text wrapping, `retryOverride` / `retryIntervalSeconds` / `timeoutOverride`, `resource` (generic key-value list with free-form keys and values, add/remove; semantics defined by the plugin), delete node. `description` is detailed API/agent documentation and is never rendered in the Web form or tooltips; optional `x-help` (actionable, concise tooltip guidance: format, example, default or consequence; single line, typically ≤60 chars, not a paragraph) renders an info icon next to the label with a hover/focus Tooltip; optional short input placeholders give inline examples. Required markers, validation errors and loading stay inline; field-level validation errors keep the entered value and point to the field. Plugins without `x-help` show no Web hint (no fallback to `description`).
  - "Job settings": basic info (name, description, group, tags, owner); schedule (manual / **Cron 定时** / interval / date linkage; selecting Cron always shows the Cron expression input with quick-fill presets, an info icon, client validation, and a preview of the next three runs in the selected timezone; interval in seconds; date picker; timezone with validity error; misfireGraceSeconds; coalesce shown only for cron/interval; switching type keeps each type's configuration in the draft without losing unrelated fields). Invalid cron expressions or timezones block save, validate, publish and run and show an inline error. Concurrency (policy allow/skip/queue, queueLimit enabled only for queue, maxParallelNodes); retries and timeouts (retryNum, nodeTimeoutSeconds, runTimeoutSeconds); default parameters (monospace JSON editor, invalid JSON reports inline and keeps the text); hooks (on_success / on_failure lists, typeCode + JSON config + title, add/remove).
  - "Validate": issue list (error red / warning amber + scope/node/field + message); clicking locates and selects the corresponding node and switches to "Node config"; no issues shows a success state; validating shows loading; validation failure (API error) keeps the issue list and displays the error. Canvas node badges match the issue counts.
- **Save**: PUT the draft; on success update the baseline and clear dirty; on failure keep the draft and show a message without losing user input. Leaving with unsaved changes (route change/refresh) triggers a confirmation; `beforeunload` is listened to. Save/validate/publish/run buttons are disabled while submitting and show in-progress copy.
- **Test run / Real run**: the dialog shows current parameters (`defaultParams` pre-filled, editable JSON, supports `params` override), explains test mode (side-effecting nodes preview only, not executed) and real mode (really produces external side effects); the current draft is auto-saved before running with a note; real runs add a second confirmation (confirm button "确认真实运行" + danger color); submitting `POST /api/jobs/:code/runs {mode, params}` navigates to the run details on success.
- **Publish**: first calls validation; if there are errors, shows the issue list and blocks publishing (without closing the context); after passing, a modal asks for a revision message (optional) → `POST publish` → on success notifies the new version number and clears dirty.
- **Revision history**: the right Drawer lists `revisions` (revNo, message, createdAt, createdBy, pluginPins summary); view the revision (read-only definition JSON summary); "恢复为草稿" requires a second confirmation stating that it will overwrite the current draft and must be re-published to take effect; with unsaved changes, first prompt to save/discard. The bottom has a "发布当前草稿" entry.
- **Enable/disable**: the Enable/Disable button toggles by state; confirmation copy matches the list (only switches scheduled triggering; manual/Webhook runs are unaffected); disabled jobs can still run. Real run and publish buttons remain available; enabling/disabling does not clear dirty.
- **More**: delete job (available only after disabling; disabled while enabled with the note "请先停用作业"); export YAML (shows copyable text; errors shown); Webhook token view/rotate (admin/editor, second confirmation for rotation, shows the new token with a "shown only once" note, copyable).
- **Read-only roles**: viewer does not render write buttons such as save/validate/publish/run; operator does not render editing write actions; on server 403 show the error message.
- **Field help and info tips**: `x-help` and InfoTips give short, actionable guidance (format, example, default or consequence), single line and typically ≤60 characters, never paragraphs; optional short placeholders provide inline examples. Schema `description` is agent/API documentation and is never rendered in Web forms or tooltips. Current examples: Cron help explains the 5-field format (or 6 fields with seconds), example `0 8 * * *`, and the selected timezone; node-key help says edges reference the unique English code (for example `fetch_data`), it usually stays unchanged, and renaming updates related edges automatically; edge condition gives `data.result == true` and says empty means always run; resource occupancy explains nodes with the same resource name queue (for example a shared account uses `olap`) and blank rows are ignored; side-effect help says real runs modify external data or call external systems while test runs only preview; add-edge help says choosing start and end adds an edge when dragging is inconvenient; asset-editor filename help says the file is saved on the server and read automatically at run time, listing supported extensions and that saving affects later runs including published jobs; run-parameter help says a JSON object whose defaults come from job settings can be overridden temporarily in the run dialog, `{}` adds nothing, with a short example placeholder.
- **Code/script file section (`general.code`, `general.script`)**: the Inspector hides the raw `module_path`/`path` schema input and shows a 代码文件 / 脚本文件 section (InfoTip: files are saved in your personal file area, only you can see/use them, test runs use your files, and real runs including scheduled/external triggers use the job publisher's files). It shows the current filename and logical path, or an empty state; the hidden path remains in the node config and its validation errors are shown here. Users who can edit the job see **上传文件**, **选择已有文件**, **在线编辑** and a **管理我的文件** link to `/files`; read-only job roles see only the current file/empty state with no buttons or raw path. `general.code` states that an entry function is required; `general.script` has no function name. Files are per-user (scope on the server, logical paths never include `users/<id>`).
- **Node upload**: the file input accepts only extensions matching the node language (Python `.py`; JavaScript `.js/.mjs/.cjs`; TypeScript `.ts/.mts/.cts`), never converts language; files must be ≤512 KiB, valid UTF-8 without NUL, with a safe basename; target is `jobs/<basename>` for code or `scripts/<basename>` for script inside the user's personal scope. Invalid files show a human-readable error without a PUT. Existing target: a destructive confirmation explains overwriting affects the user's other jobs using the file and is irreversible, default focus is Cancel, Esc/Cancel makes no change, and the danger confirm button overwrites with the existing SHA-256; otherwise upload creates with `expectedSha256: null`. Success writes the path to config, marks the draft dirty only when it changed, and shows the new filename/path. Failures show an actionable error.
- **Existing-file picker**: calls `GET /api/assets/code/files` (read capability, own files only); modal has search filename, loading, error with retry, empty states (no files / no language-compatible files / no search results) and a **管理我的文件** link to `/files`; it filters to extensions compatible with the node language and lists filename, size, modified time and full path as secondary text with the current file marked. Selecting writes the path and closes. Server limits (max 2000 files, depth 12, metadata only, no content/sha) are documented in `docs/api-contract.md`.
- **Node online editor**: `asset-editor` modal takes a filename only (auto-resolved under `jobs/` or `scripts/`, with suggested name and short example placeholder); filename and language validation gate create/open, changing the filename requires reopening/creating (never overwrites the old file), a dirty close/Esc asks before discarding, and saves use optimistic SHA-256 conflict protection (conflict requires re-reading). The banner says saved files take effect immediately, including for published jobs on later runs; a short path reference and current-file status remain visible.

### 5.4 Run history `/runs`

```
Run history
Execution records for all jobs; running jobs refresh automatically
+ Card --------------------------------------------------------------------+
| [Job filter v] [Status v] [Trigger v]  N total   Auto-refresh: On [switch] |
| Job | Run | Status | Mode/Trigger | Revision | Started | Duration | Actions |
| Pagination                                                                 |
+----------------------------------------------------------------------------+
```

- Columns: Job (name + code), Run (`#seq` monospace), status badge, Mode (test/real) + trigger (manual test/manual real/cron/Webhook/retry/rerun/backfill/plugin「插件触发」), revision, start time, duration, Actions (View). Clicking the row or "View" opens the details. While any run is `pending/running`, silently poll every 3 seconds (no skeleton flash, no filter reset).
- Filters: status select (`runs-status-filter`, options from `RUN_STATUS_VALUES`/`RUN_STATUS_LABEL`) and trigger select (`runs-trigger-filter`, all `TRIGGER_TYPE_VALUES` including `plugin` labelled 插件触发) call `GET /api/runs?status=<single>&triggerType=<single>` together with existing jobCode/rootOnly/page/size (AND); invalid URL values are ignored, clear-filters button `runs-clear-filters`. Backend accepts single values only (comma/repeated/unknown → 400) and `triggerType` wins over `trigger_type`; mock matches.
- Empty state (distinguishing "No runs yet" from no filter results), errors are retryable.

### 5.5 Run details `/runs/:jobCode/:runSeq`

```
<- Run history / <Job name> #12   [Failed] [Real] [Manual real] [r3]
Error summary bar (on failure, expandable full text)   [Stop run] [Retry failed nodes] [Run again v]
+ Run overview bar ----------------------------------------------------------+
| Created / Started / Finished / Duration / Revision / Params (JSON collapsible) / Live connection status |
+-----------------------------------------------------------------------------+
+ DAG canvas (read-only, nodes colored by status) -------+ + Node details / logs panel -----------+
|  [Node A success]-->[Node B running]-->[Node C failed] | | Selected node title + status + attempts |
|  Nodes clickable / keyboard-selectable                 | | [Overview] [Logs] [Output] tabs         |
|                                                        | | Logs: monospace, follow toggle, error highlight |
|                                                        | | Output: formatted JSON (empty shows "No output") |
+--------------------------------------------------------+ +----------------------------------------+
```

- Wide screens use two columns (canvas flex + 380px right panel); at ≤1100px they stack vertically or switch panels, never squeezing two columns down to 300px each.
- Node graph: fetch `graph.nodes/edges` from `GET /api/jobs/:code` for positions and edges (read-only) and merge with `RunDetail.nodes` by `nodeKey`; if loading the job definition fails, fall back to a node list/timeline (without blocking logs or actions). When there are no node run records, show the note "No node run records yet (waiting for scheduling)".
- Real-time: `useEventStream` subscribes to `run.updated` / `node.updated` / `log` on `/api/events`; on matching events refresh `RunDetail` or append logs incrementally; when SSE disconnects it reconnects automatically and shows the notice "Real-time connection lost; downgraded to polling", polling every 3 seconds (polling stops in terminal states). Never show fake progress.
- Logs: for the selected node, `GET .../log` fetches the historical log text; SSE `log` lines are appended; auto-scroll follows only when the user is at the bottom; a "Follow latest" toggle is provided; empty logs show "This node has not produced logs yet".
- Actions: Stop run is visible only for `pending/running` (confirmation: "Stop run #12"; explains that completed node results are kept and the running node will be cancelled); Retry failed nodes is visible only when `failed` nodes exist (confirm or note that a new run will be created and this run is kept); terminal states do not show Stop; with no failed nodes, retry is absent (or disabled + reason). While submitting, the action is disabled with in-progress copy.
- Once the run reaches a terminal status, stop polling and SSE refreshes; Run again (test/real) can start a new run of the current job.
- Slot host protocol: `src/registry/slots.tsx` is the built-in slot registry for the three slot kinds `run.detail.actions`, `run.artifact.renderer`, `job.settings.sections`. Built-in contributions are registered through the same registry: `ArtifactCardSlot` (registry id `artifact-card`; artifact card/open/rerun action, `formatArtifactRerunParams` + `artifact.rerun`) renders `run.artifact.renderer`, and `NodeRerunActionsSlot` (registry id `node-rerun-actions`) renders `run.detail.actions` (testids `run-artifact-*`, `run-node-actions`, `run-rerun-*` preserved). Currently `RunDetailPage` mounts `run.detail.actions` and `run.artifact.renderer`; `job.settings.sections` is defined/validated/role-gated/listed and covered by the protocol helpers, but the host has no mount point for it yet. External slots from `GET /api/ext/slots` are normalized/sorted/filtered by slot kind + current role + referenced page roles (strict whitelist, empty roles = all authenticated roles) and rendered below the run workspace (`run-ext-slots-actions`) and inside the artifacts section (`run-ext-slots-artifacts`) via `ExtensionSlotFrame`: same-origin iframe at `<pagePath>?slot=<kind>&jobCode=<jobCode>&runSeq=<runSeq>`, sandbox `allow-scripts allow-same-origin allow-forms allow-popups allow-downloads`, `referrerPolicy="no-referrer"`, visible title/description/plugin name (testids `ext-slot-{slot}-{pluginId}-{id}`, `ext-slot-iframe-{pluginId}-{id}`). On load the host posts `{type:'eps:slot:context', slot, pluginId, jobCode, runSeq, context?}` to the iframe origin. The host listens for `{type:'eps:slot:action', action, payload}` only from the same origin and the current slot iframe, rejects mismatched slot/plugin/page and unknown actions, and handles: `rerun-node` (payload `{nodeKey, params?}` → validates permission and opens the same rerun confirmation modal prefilled from params, with `rerun-slot-hint`; API call still goes through the existing `/rerun` flow), `open-url` (http/https only → `window.open(..., '_blank', 'noopener,noreferrer')`), `navigate` (internal `/...` path only → router navigate). External pages from `/api/ext/ui` & `/api/ext/pages` have `roles: Role[]` ([] = all authenticated roles; strict whitelist, admin does not bypass): AppShell hides unauthorized external navigation, landing fallback filters by role, and direct `/ext/...` access for an unauthorized role renders `ext-page-forbidden` without an iframe.

### 5.6 Node catalog `/catalog`

```
Node catalog
Node types provided by the platform and installed plugins
+ Toolbar: [Search name/code/description] [Category v] [Available only switch]    N total +
| +--------------+ +--------------+ +--------------+                                      |
| | Display name [Has side effects] | | …            | | …            |                  |
| | code (monospace) | |              | |              |                                  |
| | Description (2-line ellipsis) | |              | |              |                     |
| | Category · v1.0 · Source plugin |              |              |                      |
| +--------------+ +--------------+ +--------------+                                      |
| Pagination or grouping                                                                   |
+------------------------------------------------------------------------------------------+
```

- The card grid is adaptive (≥1280 three columns, 1024 two columns, 819 one column); unavailable nodes (`available=false`) are marked with a warning bar "Unavailable" + the full reason, the card is grayed out but still opens details; `sideEffects=true` uniformly uses an amber-bordered label "Has side effects" + icon; the source plugin shows `plugin.name@version`, and nodes without a plugin show "Built-in".
- Clicking the card or "View details" opens the right Drawer (width `min(640px, 100vw)`): description, availability and errors, category/version/source, side-effect explanation, output keys, config Schema (formatted JSON, collapsible), docs (safe Markdown rendering: headings, paragraphs, lists, inline code, code blocks, bold; HTML is not executed).
- Empty states: no nodes → "No available nodes; go to plugin management to install node plugins"; no filter results → clear filters; load failure → cause + retry.

### 5.7 Plugin management `/plugins` and install wizard

```
Plugins                                        [Refresh] [Install plugin]
Manage installation, enable/disable, rollback and removal of node plugin packages
+ [▸] 内置插件  12 个  <- one collapsible group, collapsed by default         |
| (expanded) 12 built-in rows, flat, sorted by package name                   |
|                                                                             |
| Other plugins (flat, always visible; no heading/group)                      |
| +-------------------------------------------------------------------------+ |
| | @acme/eps-plugin-warehouse  v1.2.0  [Enabled]  [Disable] [Rollback v] [Uninstall] | |
| | Display name · Description                                            | |
| | Source git URL · ref · short commit hash · install time               | |
| | Permissions: network, secrets:warehouse   Nodes: 2 (expandable)       | |
| | On failure: red error bar + cause + recovery path (rollback/disable/retry) | |
| +-------------------------------------------------------------------------+ |
| Subtle note when none: 还没有安装其他插件（安装后会显示在这里。）             |
+-----------------------------------------------------------------------------+
```

- The page is admin-only: the route is role-guarded, and non-admin direct access renders the "无权限访问插件管理" no-permission view (while `GET /api/plugins` is readable by every signed-in role). Empty state with no plugins: "No plugins installed yet" + "Install plugin" button; load errors are retryable. Enable/disable/rollback/uninstall buttons are gated by role.
- List structure: the summary reads "共 N 个插件（内置 M 个）" and appends "，有插件暂不可用" when any plugin failed. A single collapsible **内置插件** group holds all twelve built-in plugins as a flat list sorted by package name; it is collapsed by default on every page load (expansion state is local and not persisted), with an `aria-expanded`/`aria-controls` toggle and keyboard support. Other plugins render directly as a flat, always-visible list sorted by package name, with no separate heading or group; when none are installed, show the subtle note "还没有安装其他插件" ("安装后会显示在这里。"), not a grouped empty state. Selecting **Details** opens the drawer with metadata, permissions, dependencies and components (including `requires` labels and enable/disable switches).
- Actions: enable/disable (the disable confirmation explains that validation/runs of jobs depending on this plugin's nodes may be blocked), rollback (modal selects a target version from `installedVersions`, shows current → target, explains that the active version will change and affected jobs need to be re-published), uninstall (danger confirmation naming the plugin and version, explaining impact and irreversibility; requires ticking "I understand uninstalling requires reinstalling to recover", not pre-ticked); every action gives result feedback (success message / failure keeps the error reason).
- **Install wizard** (Modal width `min(760px, calc(100vw - 32px))`; 4-step stepper: Source → Select package → Confirm install → Result; can go back one step; closing has no side effects; closing with input requires confirmation):
  1. **Source**: GitHub URL (required, example `https://github.com/owner/repo`; inline validation for https and github.com host) + ref (optional tag/branch/commit); the "Resolve repository" button is disabled while loading; errors are shown as categorized Chinese messages (unsupported URL / unreachable or private repository / no release found / invalid release index / digest mismatch / incompatible with current engine / invalid plugin package / activation failed) and display the server message; resolution failures stay on this step.
  2. **Select package**: show the release version, commit and all packages in the repository's release index; **single selection, nothing selected by default** (with multiple or a single package, the user must click to select explicitly). Each item shows: displayName, package name, exact version, description, `engines.epscheduler` compatibility range, `apiVersion`, permission list, node list (code + displayName), tarball, SHA-256 (monospace, truncated/expandable). The bottom "Next: Confirm install" is disabled until a package is selected; the radio selection can be changed.
  3. **Confirm install (trust confirmation)**: on one screen show: source URL, ref, commit (full/expandable); package name + exact version; `engines.epscheduler` + `apiVersion` + compatibility conclusion ("Compatible with the current engine version" / incompatible blocks installation); full SHA-256 (monospace, expandable); permission list + fixed note "Permissions are disclosed only: the plugin runs with server process privileges and is not sandboxed"; nodes to be registered (code + display name); trusted-source reminder "Only install plugins from trusted sources". No pre-ticked checkboxes. Footer buttons: "Back" and the emphasized button "Confirm install `<package name>@<version>`". Only clicking it calls `POST /api/plugins/install {url, ref, package, confirm: true}`; disabled while submitting.
  4. **Result**: success: shows the installed version, enable status and registered nodes, with "View plugin list" or "Done"; failure: keeps the selected package and source info, shows the failed stage (resolve/download/verify/compatibility/activate) and a Chinese reason + retry/back.

### 5.8 Settings `/settings`

```
Settings                                             [Refresh]
Role-aware settings: admin system sections + plugin sections; non-admin plugin sections only
+ Left sections -------------------+ + Content --------------------------------+
| Admin system sections             | | Admin default: 系统概览 (info)          |
|  系统概览 (info)                  | | Built-in: overview / users / audit     |
|  用户管理 (users)                 | | Non-admin: first plugin section (or    |
|  操作记录 (audit)                 | | settings-empty when none)              |
| Plugin settings (all roles)       | | Plugin: title, description, plugin     |
|  <sections from /api/ext/settings>| | name/version/package + embedded iframe |
+-----------------------------------+ +----------------------------------------+
```

- The Settings page is available to every authenticated role and is owned by the independent `settings` built-in plugin (pluginId `settings`, page id `settings`, component `web:settings`, `canDisable:false`), navigation label 设置, route `/settings`. Legacy `/system` links redirect to `/settings` preserving `?tab=` and hash. The page is independent of `admin`: disabling the admin plugin (`web:system` no longer exists) does not hide `/settings` or plugin settings sections; `nav-settings` only disappears if the non-disableable `web:settings` component is unavailable.
- System sections are derived from `GET /api/plugins` and role: only `admin` users when the `admin` plugin is active. 系统概览 (`info`) requires the admin plugin active (its data comes from kernel routes `/api/health`, `/api/system/info`, `/api/system/stats`); 用户管理 (`users`) additionally requires the admin plugin's `api:users` component enabled; 操作记录 (`audit`) additionally requires `api:audits` enabled. Disabled admin/components hide their tabs and never mount the corresponding tab component or request its APIs. While an admin's plugin catalog is first loading, show `settings-admin-loading`; if no system sections are available the page falls back to plugin settings / `settings-empty` and makes no admin API calls.
- Admin view with system sections: header description "管理用户、查看操作记录，并配置插件。" when both users and audit are available, "查看系统状态与可用设置，并配置插件。" for a partial system view; system tabs appear only for the available subset in fixed order 系统概览 (`info`), 用户管理 (`users`), 操作记录 (`audit`), plus the 插件设置 group. The active tab resolves to the first available system section, otherwise the first plugin section, otherwise `null` (empty state). Unknown or unavailable tab keys fall back accordingly. If the plugin settings list fails, show "插件设置加载失败，内置设置仍可用。" / "内置设置仍可正常使用。" with retry only when system sections are actually available; otherwise show the plugin-settings-only error.
- Non-admin view (and admin view when admin is disabled or no system sections are available): header description "管理个人设置与插件提供的设置。"; only the 插件设置 group is shown, defaulting to the first plugin section; `?tab=info|users|audit` or any unknown/hidden tab falls back to the first plugin section. With no plugin sections, show `settings-empty` ("暂无可配置的设置" / "目前没有可配置的插件设置。") with no system tabs and no admin API calls (`/api/users`, audits; overview routes are not requested either). Plugin settings load failure uses "插件设置加载失败" / "暂时无法加载插件提供的设置，请稍后重试。" with retry.
- Plugin settings sections come from `GET /api/ext/settings` and appear under the 插件设置 group; a section is shown only when its parent plugin is active, its referenced Web page is registered by the same plugin and that page's Web component is enabled. The tab key in the URL is `plugin:<pluginId>:<id>`. The selected panel shows title/description, plugin display name, version and package, and iframe-embeds the referenced page URL with sandbox `allow-scripts allow-same-origin allow-forms allow-popups allow-downloads` and no referrer; the host only lists sections and embeds the page, while settings UI and persistence belong to the plugin.
- Main sidebar integration: external plugin pages referenced by active settings sections (matching `pluginId` + `pageId`) are hidden from the sidebar only while the Settings page is available and settings loaded successfully; during the initial settings request external entries wait for the result. If settings loading fails or the settings page (`settings` plugin / `web:settings`) is unavailable, external navigation fails open (entries remain visible). Direct `/ext/<pluginId>/<pageId>` routes and iframe pages remain available, unreferenced external pages still appear in navigation, and settings/extension-page caches refresh after plugin lifecycle/component actions and user switches. Plugin-provided account settings (for example 账号设置) are reached via 设置 → 账号设置; no main-nav account entry exists, and this adds no DB, key or account migration. Plugin pages can deep-link a section with `/settings?tab=plugin:<pluginId>:<id>` (for example an `accounts` section); account-settings plugins point their help text to 设置 → 账号设置 and use this deep-link form in empty states.
- Overview (admin with admin plugin active): parallel requests to `/api/health`, `/api/system/info`, `/api/system/stats`, each showing errors independently (if some endpoints are not implemented, that card shows an explicit error cause + retry without blocking other information); `stats` values are shown in tabular numeric style and field names follow the contract (render all count key-value pairs returned by the backend with Chinese label mapping + unknown keys kept as-is).
- Users (admin with `api:users` component enabled): table (username, display name, role, enabled status, actions: edit/reset password/delete); "New user" modal: username, display name, password, role (with role description); create/edit validation (create/reset password only requires at least 6 characters, with no other composition or maximum-length restrictions); delete and password reset require second confirmation naming the user; the currently signed-in user cannot be deleted/disabled (button disabled + reason); the last administrator is protected by the backend, and the frontend shows the server reason on 409.
- Audit log (admin with `api:audits` component enabled): paginated table (time, actor, action, target, result/summary) with expandable details (JSON collapsible, monospace); empty states, error retry; pagination is preserved.
- If overview fields are not provided by the backend (e.g. `/api/system/info` 404), show "Interface unavailable" with the cause; the rest remains usable.

### 5.9 File manager `/files`

```
File manager                                       [Refresh] [Upload file]
Manage your own code and script files; only you can see and use them. (i)
[Search current directory]        Current directory: X folders, Y files · only visible to you
Uploaded files are saved in files/.
Root directory / jobs / sub/             (breadcrumb; current segment aria-current=page)
+ Filename / path | Language | Size | Modified time | Actions ----------------+
| [folder] sub      文件夹  2 个文件  2026-01-02 03:04  [Enter]                |
| jobs/a.py         Python  2.1 KB   2026-01-02 03:04  [Edit] [Delete]         |
+-----------------------------------------------------------------------------+
```

- Route and ownership: `/files`, navigation label 文件管理, order 35, all authenticated roles; owned by the built-in `assets` plugin through component `web:files` (requires `api:assets`). Disabling the assets plugin, `web:files` or `api:assets` hides `nav-files` and makes `/files` fall back like other built-in pages. The page lists only the current user's personal files; ownership isolation applies to APIs and runtime, not as a sandbox against trusted plugin/server code. File management grants no job-editing rights, but viewer/operator can manage their own files here.
- Directory tree and navigation: the tree is derived from the current user's full logical file paths (for example `jobs/a.py`, `jobs/sub/b.js`, `scripts/c.ts`, `files/x.py`); arbitrary depth up to 12 path segments is supported. The root shows only top-level directories plus any root-level files without `/`, never files inside subdirectories; entering a directory shows only that directory's direct subdirectories and direct files, never recursively flattened files. Directories come before files; directories are sorted by name ascending and files by file name ascending. Each directory row shows a folder icon, a name button, the full directory path with trailing `/` (for example `jobs/sub/`), type 文件夹, recursive file count `N 个文件`, and the subtree's latest modified time; enter by clicking the folder name button or the 进入 action.
- Breadcrumb: `<nav data-testid="files-breadcrumb" aria-label="文件目录">` shows 根目录 (`files-breadcrumb-root`) and each cumulative path segment (`files-breadcrumb-${codeAssetSlug(segPath)}`); the current segment carries `aria-current="page"`, while root and ancestors stay clickable to return. It remains visible in an empty directory and can return to root (root-only display is also acceptable at root).
- Toolbar, search and summary: search placeholder is "搜索当前目录"; it filters only the current directory's direct subdirectories (name/path contains query) and direct files (file name/path contains query), case-insensitively; searching at root never reveals deep files, and switching directories clears the query. Summary `files-summary` reads `当前目录：X 个文件夹，Y 个文件 · 仅你自己可见` (counts of direct subdirectories/direct files; 0 when none). `files-upload-hint` visibly states "上传的文件保存在 files/ 目录。"; the PageHeader description stays "管理你自己的代码和脚本文件；这些文件只有你能看到和使用。".
- States: loading ("正在加载文件…"); error "加载文件失败" + retry; empty root "还没有文件" / "上传代码或脚本文件；这些文件只有你能看到和使用。" with `files-empty` / `files-empty-upload`; empty non-root directory `files-dir-empty` with title "这个目录还是空的" and `files-dir-empty-upload` (breadcrumb remains visible); search no results `files-no-results` with "没有找到匹配的文件或目录" / "换个关键词试试。".
- Table columns and file rows: `files-table` contains directory rows before file rows; file rows keep `files-row-${slug}`, `data-path`, 文件名 / 路径 (file name primary, full logical path secondary), 语言 (inferred from extension: Python, JavaScript, TypeScript, or 未知类型), 大小, 修改时间, 操作 (**在线编辑**, **删除** with `files-edit-*` / `files-delete-*`). All roles including viewer/operator see both actions for their own files. Directory rows use `files-folder-row-${codeAssetSlug(dirPath)}` + `data-dir={dirPath}`, main button `files-folder-${codeAssetSlug(dirPath)}` with `aria-label="进入目录 ${dirPath}"`, and action `files-open-${codeAssetSlug(dirPath)}`.
- Upload: accepts all supported code extensions (`.py`, `.js`, `.mjs`, `.cjs`, `.ts`, `.mts`, `.cts`; not restricted to a node language), valid UTF-8 without NUL, ≤512 KiB, valid basename, saved to `files/<basename>` in own scope. Same-name existing file: destructive confirmation "覆盖已有文件「…」？" explaining the user's other jobs using the file will read the new content and overwrite is irreversible; default focus is Cancel, Esc/Cancel makes no change, confirm calls PUT with the existing SHA-256. Successful upload or overwrite enters the `files` directory and clears the search query (upload from any directory still saves under `files/` and jumps to `files`); upload errors or overwrite cancel keep the current directory. Refresh keeps the current directory; a full page reload resets to root (state is local, not URL-synchronized). No separate upload endpoint; errors are human-readable.
- Online edit: opens `asset-editor` in fixed-path mode — full path is read-only (no filename/path input, no create/open action), language inferred from extension, banner "保存后立即生效 / 已发布的作业和之后的运行都会使用新文件。"; keeps SHA-256 conflict protection, conflict/re-read guidance, unsaved-close/Esc confirmation and save reload; saving keeps the current directory.
- Delete: destructive confirmation "删除文件「…」？" explains deletion is irreversible, jobs using the file (including published ones) may fail on their next run, and historical runs are unaffected; default focus is Cancel, Esc/Cancel makes no change, danger button "删除文件" calls `DELETE /api/assets/code?path=<path>` then refreshes the list; delete keeps the current directory. Deleting the last item in a directory leaves the current directory empty with `files-dir-empty` and the breadcrumb still visible for returning to root. Failures show "无法删除文件" with error details and a retry action.
- Node inspector integration: picker lists only the user's own files with personal copy and a 「管理我的文件」link (both in the actions area and picker); node uploads remain `jobs/<basename>` (code) or `scripts/<basename>` (script). Following 「管理我的文件」 to `/files` lands on root, so enter the `files` directory before checking the same-path row. Test runs use the operator's files; real runs (including scheduled/webhook) use the job publisher's files.

### 5.10 Alerts `/alerts` and batch runs `/batch-runs`

- `/alerts` and `/batch-runs` are independent built-in plugin pages (see 5.8 and section 8 for catalog gating). Disabling `backfill` hides only `/batch-runs` (runs/alerts/settings remain); disabling `alerts` hides only `/alerts`; `settings` is non-disableable. Disabling `runs` is blocked while plugins requiring it (e.g. `backfill`) are active; disabling `api:alerts`/`api:backfill` (after dependent Web components) makes the corresponding page unavailable.
- Alerts adapts the new response fields `lastTickAt`, `stale`, `source`, `sources` (all optional for older responses): when `stale=true`, show warning Alert `alerts-stale` titled 「监控数据可能已过期/失联」 and include the last tick time when `lastTickAt` exists; when a source is present show `alerts-source` with the source label (prefer `sources[].label`). Kind labels/tones cover watchdog kinds `slot` (档位告警, warning), `drift` (配置漂移, warning), `api` (接口/监控异常, danger) while keeping `missed_schedule` (漏跑), `run_failed` (运行失败), `run_interrupted` (运行中断), `node_failed` (节点失败) and `watchdog` (监控异常); unknown kinds render their raw string.
- Alert center auto-refresh: while mounted, `startVisibilityPolling` reloads `GET /api/alerts` every 15 seconds (`ALERTS_POLL_INTERVAL_MS=15000`) only while the page is visible; when `document.visibilityState === 'hidden'` the timer is cleared/paused and resumes visible; cleanup on unmount removes the interval and listener. Manual refresh (`alerts-refresh`) remains; auto-refresh ticks while an ack is in flight are skipped so ack is not interrupted. `alerts-refresh-meta` states "每 15 秒自动刷新（页面隐藏时暂停）" and `alerts-last-refreshed` shows "最后刷新：<time>" (or 尚未完成 before first response), updated after each successful fetch/reload.
- Mock `/api/plugins` includes the 12 built-ins in backend order (general/nodes/assets/jobs/runs/backfill/alerts/scheduler/catalog/plugins/settings/admin) with matching names, descriptions, `requires`, `canDisable` and components; mock alerts return `lastTickAt`/`stale`/`source`/`sources` and expose test helpers for stale/availability states.

## 6. Responsive and Overflow

| Breakpoint | Shell | Key adaptations |
|---|---|---|
| ≥1360px | Sidebar 216px; content padding 24px | Editor three columns (canvas about 600px at 1440); node catalog 3 columns; run details two columns side by side; tables show full columns |
| 1200–1359px (including 1280) | Sidebar 216px; padding 24px | Editor uses left/right drawers, canvas fills the main area (measured about 1170px); node catalog 2–3 columns; run details two columns side by side (canvas flex + 384px right panel); full table columns fit |
| 1024–1199px (including 1024×768 / 1024×640) | Sidebar 60px icon rail (collapsed at ≤1319px); padding 16px | Editor uses left/right drawers, canvas measured about 930px wide and ≥356px tall; node catalog 2 columns; run details stack vertically; jobs list folds secondary columns (Group, Next run) at <1200px, with Job/Schedule/Status/Last run/Actions fully visible without horizontal scrolling; run history/users/audit tables scroll inside their containers with the action column fixed |
| 820–1023px (including 819 equivalent viewport) | Sidebar 60px icon rail; padding 16px | Editor canvas about 725×330px (height ≥300px); page header button group wraps; tables scroll inside their containers; node catalog 2 columns; modals 16px from the top with fixed header/footer and internally scrolling content; no page-level horizontal scrolling |
| <820px | Sidebar 60px icon rail | Only guarantee primary entries remain reachable and content does not break; modals scroll internally |

Principle: do not rely on `overflow-x: hidden/clip` to hide overflow; the root solution is container `min-width: 0`, long text `overflow-wrap:anywhere`, and tables/code/logs/canvas each scrolling within their own container. At every breakpoint verify `document.documentElement.scrollWidth <= clientWidth + 1` and that no element has `rect.right > viewport`.

## 7. States, Errors and Copy Guidelines

- Web copy targets human operators and is concise Simplified Chinese; one concept, one word: 作业 (job), 草稿 (draft), 修订 (revision), 发布 (publish), 运行 (run), 测试运行 (test run), 真实运行 (real run), 启用 (enable), 停用 (disable), 插件 (plugin), 节点 (node), 连线 (edge), 设置 (settings), 卸载 (uninstall), 回滚 (rollback), 审计日志 (audit log). Graph nodes are 节点, never 步骤. Buttons use short action verbs; technical identifiers (code, typeCode, JSON fields, SHA-256, URL) stay in their original form. Errors state what happened and the next step; secondary details live in tooltips or advanced sections; safety confirmations keep consequences and recoverability. (The CLI is agent-facing and documented in `docs/architecture.md`: English imperative help, deterministic JSON for structured results (`eps ext` prints plain strings raw unless `--json`), and errors with status/code/hint.)
- HTTP errors are uniformly converted to `ApiError {status, code, message, details}`: prefer the server's `error.message`; network failure shows "Cannot connect to the server; check that the service is running"; 401 clears the session and redirects to login (with the original address); 403 shows "No permission to perform this action"; 404 shows that the resource does not exist; 409/422 show the server reason; when 404/501 indicates an unimplemented endpoint, the page shows an explicit "Interface temporarily unavailable" notice.
- Submitting: button `loading` + disabled + in-progress copy; repeated clicks must not produce duplicate requests.
- Result feedback: `App.useApp().message` success toast lasts 3 seconds; error toasts keep the cause and are closable; severe errors are shown in an in-page error bar.
- State changes (run status, save result) are announced via an `aria-live="polite"` region.
- Disabled buttons carry a Tooltip or adjacent note explaining why; unavailable nodes show the reason directly on the card.

## 8. Data and API Conventions

- Core DTOs in `src/api/types.ts` are type-only re-exports/aliases of the SDK (`packages/sdk/src/contract.ts` for Role/Job*/Run*/NodeArtifact/RerunOf/NodeRun/Alert*/Plugin*/Issue etc., `packages/sdk/src/extensions.ts` for PluginSlotInfo/PluginWebPageInfo, `packages/sdk/src/services.ts` for Backfill* only), with zero runtime imports of SDK sources. `RunListQuery` is not imported from SDK `services.ts`: the Web one is defined locally in `src/api/client.ts` to match the Web single-value `status`/`triggerType` HTTP constraints (the SDK service-side `RunListQuery` may accept a `status` array). Web-only or wider compatibility aliases remain explicitly documented: `User.id` allows mock string ids, `ApiErrorBody.error.details` optional, `PluginComponentInfo.canDisable` normalized to required boolean, `AlertEntry` legacy fields optional/nullable, `AlertsResponse` legacy freshness fields optional before normalization, `Backfill*` legacy optional fields, and Web view types (`LoginResponse`, `RerunRequest`, runtime/code-asset/remote-options/ext-settings). `TriggerType` comes from SDK `RunTriggerType` and includes `'plugin'` → label 插件触发. `src/api/client.ts` is the single request entry (`listRuns` supports `status`/`triggerType`; `listUiExtensionSlots` calls `/api/ext/slots`), `credentials: 'include'`, write requests automatically carry `x-csrf-token`; error structures are parsed uniformly.
- Mock reuse: `apps/web/src/api/mock.ts` imports pure helpers from `utils/jobVariables` (`normalizeJobVariableDefs`, `isJobVariableType`, `secretRefVariableEntries`, `secretRefFormatError`, key/type/mask helpers) and `utils/batchRuns` (`todayInTimezone`, date/slot validators, max constants, `buildBackfillRunParams`) instead of local duplicate implementations; mock `/api/ext/ui` + `/api/ext/pages` and `/api/ext/slots` filter by current user role (slots also require existing referenced page and page roles), and mock `/api/runs` supports single-value status/triggerType parsing/filtering with invalid values rejected.
- Development: `vite.config.ts` proxies `/api` and `/webhook` to `http://127.0.0.1:9434`; default port is `5173`.
- Routes and legacy redirects: second-wave plugin pages are independent built-in groups: `backfill` owns page `batch-runs` at `/batch-runs` (navigation `nav-backfill`, component `web:batch-runs`), `alerts` owns page `alerts` at `/alerts` (navigation `nav-alerts`, component `web:alerts`), and `settings` owns page `settings` at `/settings` (navigation `nav-settings`, component `web:settings`, `canDisable:false`); `runs` keeps only `runs` and `run-detail`, and `admin` has no Web page/`web:system` (only `api:users`/`api:audits`). Legacy `/backfill` redirects to `/batch-runs` and legacy `/system` redirects to `/settings`, preserving query and hash. API paths (`/api/backfills*`), `Backfill*` types and `backfill-*` testids remain unchanged; mock built-in plugin metadata/components match the real backend 12-plugin contract.
- Local demo: `VITE_USE_MOCK=true pnpm --filter @epscheduler/web dev` enables the in-memory mock (routes unchanged, top bar shows "Demo data"; the flag is a compile-time constant, so real production builds do not include mock code or demo passwords, and the dynamically imported mock is loaded only when enabled); demo accounts `admin` / `editor` / `operator` / `viewer`, password `eps-demo-2026` (shown on the login page only in mock mode). The mock covers login, job draft/validation/publish/revisions/enable-disable/delete, runs (advancing nodes and logs over time, stop, retry failed), node catalog, plugin resolve/install/enable-disable/rollback/uninstall and failure states, plugin grouping and settings sections (default empty), personal file manager, system info/users/audit, and SSE event simulation, for visual and interaction review; once the real backend is ready, integrate against real mode.
- Starting for visual review: mock mode `VITE_USE_MOCK=true pnpm --filter @epscheduler/web dev --host 127.0.0.1 --port 5173`; real mode `pnpm --filter @epscheduler/web dev` (requires the backend running on 9434). You can also run `pnpm --filter @epscheduler/web build && pnpm --filter @epscheduler/web preview` (4173, also proxying /api).

## 9. Accessibility and Acceptance Checklist

- Focus: global `:focus-visible` 2px primary-color outline + 2px offset; antd components keep default focus management; confirmation dialogs focus Cancel by default; focus returns to the trigger element after closing.
- Keyboard: Enter submits login; canvas nodes `tabIndex=0` + Enter/Space selects; node palette items are buttons, Tab + Enter adds; the inspector provides an "Add edge" form (from/to/condition + add button) as a drag-free alternative for connecting edges; forms have a complete Tab order.
- Semantics: one `h1` per page; form labels are associated; icon buttons have `aria-label`; validation errors are announced via `aria-live`/notes; status badges' `aria-label` includes their text.
- Contrast: body/helper text ≥4.5:1; control borders ≥3:1; focus ring ≥3:1 (see the token table).
- Acceptance: `pnpm --filter @epscheduler/web typecheck`, `pnpm --filter @epscheduler/web build`, `pnpm --filter @epscheduler/web test` pass (24 test files / 242 cases); main pages have no page-level horizontal overflow at 1440/1280/1024/819 and at 1152×720, 1024×640; real-backend integration passes; independent E2E `EPS_E2E_SKIP_BUILD=1 node tests/e2e/run-e2e.mjs` has 36 public tests (all passing; generic private migration rehearsal remains opt-in via external fixtures); visual review blocking items are reduced to zero. The new Web capabilities (Runs status/trigger-type filters, alert auto-refresh, external slots/postMessage, extension page roles) are currently covered only by Web unit tests/source assertions and have not been added to browser E2E (E2E remains 36).
- Stable test selector conventions: key page/dialog controls carry `data-testid` (login `login-*`; lists `jobs-table`, `runs-table`, `users-table`, `audits-table`, `job-row-{code}`; create/publish/user dialogs `job-create-submit`, `publish-submit`, `user-submit`; plugins `plugin-card-{safeId}`, `plugin-detail-{safeId}`, `plugin-enable/disable/rollback/remove-{safeId}`, `plugin-builtin-toggle`/`plugin-builtin-content`, `plugin-group-builtin`, `plugin-third-party-empty` (the third-party list uses class `.plugin-third-party-list`), `plugin-components`, `plugin-component-{componentId}`, `plugin-component-requires-{componentId}`, `plugin-builtin-notice-{id}`, `plugin-component-toggle-{safeId(pluginName)}-{safeId(componentId)}`, `wizard-package-input-{safeId}`, `wizard-finish`, `plugin-uninstall-ack/confirm`; editor `palette-item-{typeCode}`, `flow-node-{nodeKey}`, `editor-*`, `inspector-*`, `node-config-*`, `settings-variables-section`, `settings-add-variable`, `settings-variable-row-{index}`, `settings-variable-key-{index}`, `settings-variable-key-error-{index}`, `settings-variable-type-{index}`, `settings-variable-default-{index}`, `settings-variable-no-default-{index}`, `settings-variable-required-{index}`, `settings-variable-secret-ref-{index}`, `settings-variable-secret-ref-error-{index}`, `settings-variable-secret-hint-{index}`, `settings-variable-clear-secret-{index}`, `settings-variable-clear-secret-default-{index}`, `settings-variable-description-{index}`, `settings-variable-remove-{index}`, `settings-variables-empty`; node file section `node-asset-*`, `code-asset-picker-*`, `asset-editor-*`; files `files-page`, `files-upload-hint`, `files-breadcrumb`, `files-breadcrumb-root`, `files-breadcrumb-{codeAssetSlug(segPath)}`, `files-table`, `files-folder-row-{slug}` (with `data-dir`), `files-folder-{slug}`, `files-open-{slug}`, `files-row-{slug}` (with `data-path`), `files-edit-*`, `files-delete-*`, `files-dir-empty`, `files-dir-empty-upload`, `files-upload-input`, `files-search`, `files-overwrite-*`; runs `runs-job-filter`, `runs-status-filter`, `runs-trigger-filter`, `runs-clear-filters`, `runs-auto-refresh`, `runs-root-only`, `run-node-{nodeKey}`, `run-stop` (kept disabled in terminal states), `run-retry`, `run-log`, `run-relations`, `run-parent-link`, `run-parent-node`, `run-children`, `run-child-{jobCode}-{runSeq}`, `run-node-actions`, `run-rerun-downstream`, `run-rerun-node`, `rerun-dialog`, `rerun-params-input`, `rerun-submit`, `rerun-error`, `rerun-slot-hint`, `run-artifacts`, `run-ext-slots-actions`, `run-ext-slots-artifacts`, `ext-slot-{slot}-{pluginId}-{id}`, `ext-slot-loading-{pluginId}-{id}`, `ext-slot-iframe-{pluginId}-{id}`, `ext-page-forbidden`, `ext-page-host`, `ext-page-iframe-loading`, `ext-page-iframe`, `run-artifact-{index}`, `run-artifact-open-{index}`, `run-artifact-rerun-{index}`, `run-secret-ref-hint`, `run-secret-ref-error`, `run-secret-mask-hint`, `run-reused-notice`, `run-node-reused-{nodeKey}`, `run-node-list-reused-{nodeKey}`, `run-rerun-of-link`, `run-rerun-of-node`; batch runs (`/batch-runs`; legacy `/backfill` redirects) `nav-backfill`, `backfill-form`, `backfill-job-select`, `backfill-date-mode`, `backfill-date-start`, `backfill-date-end`, `backfill-date-list`, `backfill-slots`, `backfill-params`, `backfill-skip-existing`, `backfill-plan-submit`, `backfill-plan`, `backfill-start-submit`, `backfill-start-confirm`, `backfill-progress`, `backfill-cancel`, `backfill-recent`, `backfill-recent-view-{id}`; alerts `nav-alerts`, `alerts-refresh`, `alerts-unavailable`, `alerts-active`, `alerts-history`, `alert-item-{safeKey}`, `alert-ack-{safeKey}`, `alert-acked-{safeKey}`, `alert-run-link-{safeKey}`, `alerts-stale`, `alerts-source`, `alerts-refresh-meta`, `alerts-last-refreshed`; settings `settings-admin-loading`, `settings-empty`, `settings-plugin-loading`, `settings-plugin-error`). Two-character Chinese buttons have antd's automatic space insertion disabled; modals uniformly use `top:16px` with fixed header/footer and an internally scrolling body.
