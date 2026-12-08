# Linkshelf style guide

Linkshelf should look calm and modern: plain system fonts, lots of white space, one accent colour. All CSS lives in `static/style.css`; no external fonts, frameworks or images.

## Base
- Font: `system-ui, -apple-system, "Segoe UI", sans-serif`, 16px, line height 1.5.
- Layout: one centred column, `max-width: 720px`, 48px padding at the top, 16px at the sides.
- Colours as CSS variables on `:root`:
  - light: `--bg #f7f7f8`, `--surface #ffffff`, `--text #1d1d1f`, `--muted #6b6f76`, `--border #e4e5e8`, `--accent #2563eb`, `--accent-soft #e8efff`, `--danger #d93025`
  - dark (P9): `--bg #121316`, `--surface #1b1d21`, `--text #ececef`, `--muted #9a9ea6`, `--border #2a2d33`, `--accent #6b9bff`, `--accent-soft #1f2a44`, `--danger #ff6b5f`

## Header
- Title "Linkshelf" 28px, weight 700; the subtitle under it in `--muted`, 15px.
- The theme button sits at the right of the header as a small ghost button.

## Controls
- Inputs and buttons: 38px tall, 8px radius, 1px `--border`, 12px horizontal padding, `--surface` background. Focus: a 2px `--accent-soft` ring, no default outline.
- Primary button (Add): `--accent` background, white text, no border. Other buttons and the Export link: ghost style (transparent, `--border`, `--text`).
- The add form is one row: the URL input takes the remaining width, the tags input about 200px, then Add. The form error shows under it in `--danger`, 13px.
- Under the form, one toolbar row: the search input takes the remaining width; Export sits at the right.

## Tag chips
- Pills (`border-radius: 999px`), 13px, 4px 10px padding, `--surface` with `--border`; the count in `--muted`.
- The active chip: `--accent-soft` background, `--accent` text and border.

## The list
- Each bookmark is a card: `--surface`, 1px `--border`, 10px radius, 14px 16px padding, 10px between cards. No list bullets.
- First line: the title as a link, 16px, weight 600, `--text`, no underline (`--accent` on hover).
- Second line: host · ago, in `--muted`, 13px.
- Tags: small pills, `--accent-soft` background, `--accent` text, 12px.
- Edit (✎) and delete (✕): small ghost icon buttons at the right of the card, faint until the card is hovered.
- Empty state: `--muted` text, centred, in a box with a 1px dashed `--border` and 10px radius.
