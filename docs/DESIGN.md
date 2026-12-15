# Navidog Design System

Navidog pairs Navicat's proven database workbench mental model (navigation tree, multi-tab workspace, data grid, query console, inspector) with an authentic macOS-native visual language calibrated against Apple HIG and macOS 26 Tahoe Liquid Glass. Numeric tokens converge on the open [Liquid Glass Design Spec](https://github.com/Duoasa/Liquid-Glass-Design-Spec) (`tokens.json` is the source of truth for radii, control heights, spacing, glass tints, and motion); where Navidog deliberately deviates, the deviation is recorded below.

## Principles

1. **True macOS Material & Vibrancy (Never Paint Over `NSVisualEffectView`).**
   - Setting `backdrop="sidebar"` on `<Window>` has zero visible effect if child roots paint opaque `bg-background` or `bg-sidebar`.
   - Window roots, sidebars, inspectors, settings navigation rails, and popovers use `bg-transparent` combined with native AppKit `macos={{ backdrop: { material, blending, state } }}` (`material: "sidebar"` with `blending: "behindWindow"` for sidebars/inspectors; `material: "titlebar"` with `blending: "withinWindow"` for unified toolbars; `material: "popover"` for command palettes and dialogs).
   - Opaque `bg-background` belongs strictly on the center document canvas (data grids, SQL editors, object tables) so foreground data retains crisp contrast while surrounding chrome inherits desktop tinting.
   - Controls drawn on vibrancy (`Button`, `IconButton`, `TextInput`, `SearchInput`, `Select`, `Tabs`) take `glass` and use the spec glass tints (`glass-tint` rest / `glass-tint-hover` / `glass-tint-active`; white-based on dark shells, black-based on light) instead of opaque `bg-card` / `bg-background`. A selected control on that wash uses `glass-tint-active`, not the accent.
   - A capsule and the controls inside it share one corner center: inner radius = outer radius − inset, with the same inset on both axes (`innerRadius()` in [src/theme/glass.ts](src/theme/glass.ts)).
2. **macOS 26 Tahoe Liquid Glass Toolbar Clusters.**
   - Use a unified `48px` `<WindowTitleBar>` (`controlsOffset: { x: 16, y: 17 }`, which automatically reserves the traffic-light inset—never add manual duplicate left spacers).
   - Group related toolbar actions into continuous-squircle pill capsules (`borderRadius: 16`, `borderCurve: "continuous"`, `glassEffect: "regular"` on macOS, graceful translucent fallback elsewhere). Adjacent glass controls sit in one container with `10pt` group spacing (NSH has no `GlassEffectContainer`; the container view plus gap is the equivalent).
3. **Zero Redundant Single-Panel Chrome.**
   - Never wrap single-panel sidebars (left Connections navigator, right Inspector) in a `DockArea` dock that forces a redundant single-tab header ("连接" / "信息"). Use a native `<ResizablePanelGroup axis="horizontal">` for the 3-pane split and reserve `DockWorkspace` strictly for the multi-tab/drag-split center document area.
4. **Snug Document Tabs & Continuous Geometry.**
   - Never reserve oversized fixed truncation widths (`max-w-44`) on document tabs that leave awkward empty gaps before the close icon; truncate text cleanly (`formatTabLabel`) with a compact `size-4` close button tucked directly beside the label inside a `34px` tab bar (`26px` tab pill).
   - Use `borderCurve: "continuous"` on cards, pills, dialogs, and toolbar clusters. All radii come from the spec scale (`xs 8 / sm 10 / md 12 / lg 14 / xl 16 / 2xl 22 / 3xl 24 / 4xl 26 / full`); nested corners are concentric (`R_inner = max(0, R_outer − inset)`).
5. **Translucent Hairlines & Calibrated Neutrals.**
   - Prefer low-opacity RGBA hairlines (`hairline`: `rgba(0,0,0,0.07)` light / `rgba(255,255,255,0.07)` dark) and translucency-aware washes (`secondary`, `muted`, `accent`, `sidebar-accent`) over heavy opaque hex borders.
   - Spend the primary accent intentionally: active focus rings, primary actions, active tab indicators, source-list selection pills, and active cell rings. Support four macOS accent presets (`Blue`, `Indigo`, `Graphite`, `Emerald`) in light and dark mode; dark-mode values use the spec luminous accents (`#5C94FA` blue, `#AD8FFF` violet, `#4CDB90` emerald).
   - **Recorded deviation**: spec primary buttons are white-tinted glass with dark ink. Navidog keeps solid accent primary buttons (brand recognition in a dense workbench) and adopts the spec geometry, heights, and motion for them.
6. **Calm, Non-Disruptive Loading States (GPUI-Aligned).**
   - Never render horizontal `<Progress>` bars next to inline text labels, and never blank out populated data tables with a centered loading curtain during refresh or pagination.
   - Use `<Spinner />` (12–14px linear rotating `loader-circle` glyph) for inline/toolbar/tree loading states.
   - Every refresh trigger uses `<RefreshButton />`, which spins the `refresh` glyph smoothly for **at least half a revolution (`400ms` at `800ms/turn`)** even on sub-5ms local queries—and never applies `disabled` opacity fade while spinning (guarding re-clicks instead) so the rotation remains crisp and legible.
   - Data tables (`TableViewer`) keep existing rows visible while locking edits (`editable={canEdit && !loading}`) and spinning the bottom-bar `<RefreshButton />`.
7. **Floating Overlay Layer for Virtualized Grid Editors.**
   - In `navidog-data-table`, body cells sit beneath a viewport `hit_layer`. Active inline cell editors MUST render in the `cell_editor_overlay` above `hit_layer` (clipped to the body viewport and positioned at exact cell coordinates) so single-clicking inside an active cell editor repositions the text caret instead of firing `onBlur`.
8. **High-Density Desktop Ergonomics & Local Components.**
   - Default UI text is `12.5–13pt` (`font.body` 13 medium), labels/metadata `11–12pt` (`font.caption` 11, `font.bodySm` 12), SQL/grid cells monospace `12pt` with `tabular-nums`. Control heights use only the spec four (`20 / 28 / 36 / 44pt`); the workbench default stays `28pt` to maximize visible rows.
   - Wrap `nsh/base` controls once under `src/components/`. Feature files stay modular and cohesive (avoid >450-line monoliths).
   - Keyboard-first flows (`Cmd/Ctrl+K` command palette, `Cmd/Ctrl+P` quick switcher, `Cmd/Ctrl+S` save query/changes) and quiet brand identity (`NavidogMark` only in welcome, empty states, About, and app icon).

## Semantic Tokens (`src/theme/theme.json`)

- **Surfaces**: `background`, `card`, `popover`, `sidebar`, `surface-subtle`, `surface-elevated`, `muted`
- **Text**: `foreground`, `muted-foreground`, `card-foreground`, `popover-foreground`, `sidebar-foreground`, `null-text`
- **Interactive**: `primary`, `primary-foreground`, `secondary`, `secondary-foreground`, `accent`, `accent-foreground`, `ring`, `input`
- **Borders**: `border`, `sidebar-border`, `hairline`, `high-contrast-stroke`
- **Status & Database semantics**: `destructive`, `success`, `warning`, `info`, `dirty`, `inserted`, `deleted`, `pk-badge`, `fk-badge`, `selection`, `selection-border`
- **SQL syntax**: `syntax-keyword`, `syntax-string`, `syntax-number`, `syntax-comment`, `syntax-function`, `syntax-ident`
- **Liquid Glass spec tokens**: luminous accents (`accent-blue`, `accent-emerald`, `accent-emerald-glass`, `accent-amber`, `accent-violet`, `accent-cyan`, `accent-coral`); glass tints (`glass-tint`, `glass-tint-hover`, `glass-tint-active`, `glass-tint-disabled`, `glass-focus-ring`); dark surfaces (`inset-card`, `inset-card-solid`, `status-pill`, `segment-track`, `input-field`, `scrim-top`, `scrim-bottom`). Aurora gradient presets live in `src/theme/glass.ts`.
- **Radius**: `--radius: 10px` (`sm`, compact controls), `--radius-card: 14px` (`lg`, cards), `--radius-control: 10px`. Spec scale: `xs 8 / sm 10 / md 12 / lg 14 / xl 16 / 2xl 22 / 3xl 24 / 4xl 26 / full`; dialogs use `2xl (22)` shells with `lg (14)` inner cards, toolbar clusters use `xl (16)`.
- **Control heights**: `xs 20` (micro badges), `sm 28` (default workbench controls, circular icon buttons), `md 36`, `lg 44` (dialog primary CTAs and standard text fields).
- **Spacing**: `4 / 8 / 10 / 12 / 16 / 20 / 24 / 32` (`space.*`); adjacent glass controls group at `10`.

## Motion Tokens

From the Liquid Glass spec (`src/theme/motion.ts`), all `easeOut` unless noted:

- **Button hover**: `140ms`, `scale 1.01`.
- **Button press**: `90ms`, `scale 0.985`.
- **Icon-button hover / press**: `120ms` / `1.04`, `80ms` / `0.96`.
- **Disclosure**: `240ms` on `cubic-bezier(0.22, 1, 0.36, 1)` — chevron rotation, sidebar/inspector collapse-expand, filter wizard disclosure via `LayoutAnimation` (`animatePanelLayout()`).
- **Stage transition**: `380ms` on the same curve — dialog/palette stage changes.
- **Linear spinner cycle**: `800ms` full turn (`400ms` minimum half-turn guarantee on `<RefreshButton />`).
- **Reduced motion**: When `reduceMotion()` is true, all transitions and spin loops collapse cleanly without losing functional state (hover/press scales lock to `1.0`).
- **Reduced transparency**: NSH exposes no reduce-transparency / increased-contrast accessor, so the solid fallback state is driven by the user setting (`settings.reduceTransparency`, applied in `buildThemeForAccent`): glass-tint and surface tokens become solid fills, the aurora backdrop is replaced by a solid surface, and native `glassEffect`/`backdropFilter` blurs are dropped. This is the known ceiling until NSH exposes the accessibility signal (the `high-contrast-stroke` token is reserved for that state).

## Motion Inventory

Every screen's state transitions are verified in both light and dark appearance:

- **AppShell & TitleBar**:
  - Liquid Glass pill cluster hover/active wash (`140ms`).
  - Sidebar (`Cmd+1`) & Inspector (`Cmd+2`) split-pane toggle (`240ms` disclosure).
  - Tab active highlight and snug close button hover (`140ms`).
- **Command Palette (`Cmd+K`) & Quick Switcher (`Cmd+P`)**:
  - Native `material: "popover"` backdrop + dialog fade/scale (`380ms` stage).
  - Active row highlight tracking arrow navigation (`120ms`).
- **Navigator Tree & Object List**:
  - Disclosure chevron rotation `0deg -> 90deg` on expand/collapse (`240ms`).
  - Inline `<Spinner />` on connecting/loading tree nodes; `<RefreshButton />` in footer & toolbar.
- **Connection Wizard & Settings**:
  - Two-step New Connection flow (Database Engine Picker → Engine Form) with Back/Next navigation.
  - Native translucent Settings sidebar (`material: "sidebar"`) + theme/accent swatch feedback (`140ms`).
- **Table Viewer (`DataGrid`) & Filter Bar**:
  - Rows remain visible during reload/pagination while bottom-bar `<RefreshButton />` spins ≥ half a turn.
  - Floating inline cell editor overlay above `hit_layer` preserves caret clicks without closing.
  - Filter Wizard drawer & Value Inspector side sheet (`240ms–380ms`).
- **SQL Query Workbench**:
  - Run / Cancel state toggle with `<Spinner />`, Save (`Cmd+S`) to local `.sql` profile files, and result tab badges (`140ms`).
- **Object Designers & Maintenance**:
  - Unsaved dirty dot in tab header (`140ms`), `<RefreshButton />` reload, live SQL diff preview, and maintenance output log.
