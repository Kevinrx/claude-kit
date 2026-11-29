---
name: design
description: Design process for new UI, a new page or a redesign, for both app screens and landing pages. Gets a brief (look, references, intent, always/never rules), builds 3–5 directions side by side, narrows to one, tunes it with a temporary tweaks panel, then checks it at three widths. Hands craft rules to Impeccable when it's installed. Not for bug fixes, small tweaks or copy changes; those follow the stack skill.
argument-hint: "[what to build or redesign]"
---

# Design

A model left alone produces the average of what it has seen: Inter, purple gradients, a centered hero, a grid of identical cards. Better taste comes from the person's references and from seeing several options at once. Re-prompting "make it more premium" one variant at a time doesn't get there.

## Discover

- Existing design context: `DESIGN.md` and `PRODUCT.md` at the root (Impeccable writes and reads these), theme or token files, Tailwind config, CSS variables.
- What the UI is built with: framework, component library (shadcn, Base UI, Radix, MUI…), icon set, fonts already loaded.
- Refinement or redesign? A refinement keeps the current identity, copy and behavior and changes only what was asked. A redesign keeps content and function but treats the old look as something to move away from.
- Surface type, which sets the ambition:
  - **App screen** (dashboard, form, settings, CRUD): restraint, density, familiar patterns, fast to scan. Personality comes from type, color and spacing, not effects.
  - **Marketing page** (landing, launch, pricing): one bold idea, imagery, motion with a purpose.

## Brief

Collect four things. Ask with `AskUserQuestion` only for what the request and the repo don't already answer.

1. **Look**: the aesthetic family in a few words ("editorial serif, warm paper", "dense mono terminal", "quiet cinematic").
2. **References**: screenshots or URLs the person likes. Match the feel (spacing, type scale, rhythm, color temperature), never the content or the brand. No references → offer 3 aesthetic families to choose from instead.
3. **Intent**: who it's for and the one action the page exists for (book a demo, finish the form, find the row).
4. **Guardrails**: always / never lists. Defaults for *never*, unless the brief asks for them: Inter or system font as the only face, purple-blue gradients, glassmorphism, glowing borders, a bento grid of identical cards, emoji as icons, default shadcn radius and gray.

Write the brief in 6–10 lines and show it before building.

## Wide net

- Build **3–5 distinct directions** for the main screen, each as its own route, file or Storybook story, so they can be opened side by side (for a single HTML file, one file per direction). Directions differ in layout, type and color, not only in accent color.
- Give each a short name and a one-line rationale, then ask which to keep. Don't pick for the person.
- Then **2–3 variations of the pick** along the axis they name (body layout, hero composition, density). Again side by side.
- Throwaway directions go away once one is chosen. Delete them; don't keep them as dead routes.

## Tweak

- For the chosen direction, add a **dev-only tweaks panel**: heading and body font (a short list of Google Fonts that fit the brief), type scale, accent color, radius, spacing density and motion on/off. Wire it to CSS variables so changes are live.
- Gate it behind dev mode (`import.meta.env.DEV`, `Rails.env.development?`, a `?tweaks` flag that only ships in dev). It never reaches production.
- Once the person settles, write the final values into the real theme and record them in `DESIGN.md` (fonts, palette, radius, spacing, motion rules), then remove the panel.

## Craft

- With Impeccable installed (`/impeccable`), use its commands for the craft passes instead of restating its rules: `critique` and `audit` to find problems, `typeset`, `layout`, `colorize`, `quieter` or `bolder` to fix them, `polish` before handing over, `adapt` for responsive work. Its anti-pattern detector is the slop checklist.
- Type: pick faces on purpose from Google Fonts (or the brand's licensed fonts). A display face plus a readable text face is usually enough.
- Components: foundations (shadcn, Base UI, Radix) get the product's own radius, colors and type; default shadcn is an AI look of its own. Before hand-building a toast, drawer, command menu, OTP input, animated number or long list, check `package.json`, then `kit:pick-ui-library`. Native platform features (`<dialog>`, `popover`) come before a library, and a new dependency is proposed, never added silently.
- One standout moment per page: one animated hero or one interactive background. Ten effects on one page is the next AI look.
- Images: real photos or product UI beat abstract blobs. Ask for assets the person must supply; don't invent fake logos or testimonials.
- Web platform features (dialogs, popovers, view transitions, scroll-driven animation, container queries): with the `modern-web-guidance` skill available, search and retrieve its guide first, then adapt the native pattern.

## Verify

- Look at the rendered page yourself at about **400 px, 768 px and 1280 px** wide (browser tools, screenshots). Check text overflow, contrast, focus states, spacing rhythm and the guardrails from the brief.
- Run `/impeccable audit` if installed and fix what it reports, or say why a finding stays.
- For flows with several states (forms, modals, empty and error states), spawn `kit:ui-checker` with the URL, the steps and what correct looks like; its design pass reports the same AI-default tells.
- The repo's real checks still apply (tests, lint, build). Done means they pass and you have looked at the result, not only that it compiles.
