---
name: ui-ux-pro-max
description: "UI/UX design intelligence for web, mobile, and desktop. This skill should be used when designing, building, reviewing, or fixing interfaces, including pages, components, design systems, accessibility, interaction, responsive layout, typography, color, charts, and stack-specific UI implementation."
---

# UI/UX Pro Max - Design Intelligence

Use this skill when the task involves UI structure, visual design decisions, interaction patterns, or user experience quality control. Skip for pure backend logic or non-visual scripts.

## Rule Categories by Priority

| Priority | Category | Impact | Key Checks (Must Have) | Anti-Patterns (Avoid) |
|---|---|---|---|---|
| 1 | Accessibility | CRITICAL | Contrast 4.5:1, Alt text, Keyboard nav, `aria-label` on icon buttons | Removing focus rings, Icon-only buttons without labels |
| 2 | Touch & Interaction | CRITICAL | Min target 44x44px (or clear hit area), 8px+ spacing, Loading feedback | Hover-only critical actions, Instant state changes without feedback |
| 3 | Performance | HIGH | Reserve space (`CLS < 0.1`), Batch DOM writes, Avoid layout thrashing | Unbounded DOM observers, Forced synchronous layout in loops |
| 4 | Style Selection | HIGH | Match product type, Consistent tokens, Crisp SVG icons | Mixing flat & skeuomorphic randomly, Emoji as primary UI chrome |
| 5 | Layout & Responsive | HIGH | Fluid breakpoints, No horizontal overflow, Respect viewport bounds | Fixed px widths overflowing small screens, Overlapping floating bars |
| 6 | Typography & Color | MEDIUM | Readable base size (13-16px), Line-height 1.4-1.5, Semantic color tokens | Text < 11px body, Low-contrast gray-on-gray, Raw hex everywhere |
| 7 | Animation | MEDIUM | Context-aware timing (150-250ms), `prefers-reduced-motion` | Animating `width`/`height` instead of `transform`/`opacity` |
| 8 | Forms & Feedback | MEDIUM | Visible labels, Inline validation near field, Progressive disclosure | Placeholder-only labels, Overwhelming forms upfront |
| 9 | Navigation Patterns | HIGH | Predictable back/close (`Escape`, backdrop click), Compact controls | Overloaded toolbars, Unclear active tab/profile state |
| 10 | Data & Badges | LOW | Clear hierarchy, Concise labels, Tooltips with `pointer-events: none` | Relying on color alone without text/icon, Overlapping card badges |

## Core UX & Dark Mode Guidelines

- **Dark Mode Surfaces:** Prevent white flash on load (apply theme attribute synchronously before first paint). Handle semi-transparent overlays and light linear-gradient fades without leaving bright halos.
- **No Overlapping Chrome:** When placing action buttons, badges, or tooltips on cards, ensure hover/focus states cleanly reveal controls without colliding with status badges or native site icons.
- **Plain User Copy:** Use clear, human language in all labels, buttons, empty states, and error messages — never expose internal technical jargon.
- **Pre-Delivery Check:** Verify contrast in both light and dark themes, keyboard accessibility (`Tab`, `Escape`), responsive wrapping at narrow widths (360-520px popups/panels), and zero layout shifts.
