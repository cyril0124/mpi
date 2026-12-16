# Windowed Transcript

[中文文档](windowed-transcript.zh.md)

By default the fullscreen layout renders every message component on every frame and clips the
result to the viewport, so frame cost grows with the whole conversation. This fork gives the
fullscreen scroll view a *windowed* transcript child instead: it reports a virtual row count and
renders only the rows near the viewport. Long conversations scroll at a bounded per-frame cost.

## How it works

1. The transcript viewport is `VStack[ScrollView(transcript), dock]`, mounted under the tab bar; its
   scroll child is a `WindowedTranscript`
   (`packages/coding-agent/src/modes/interactive/components/mixcode/windowed-chat/`), and the open
   widget panel splits those rows in an `HStack`. The layout measures no intrinsic height for a
   stretched `HStack` child, so the panel column cannot render the transcript whole either.
2. The layout engine asks it for a line count and for the rows of the current viewport
   (`packages/tui/src/mixcode/windowed-node.ts`, `WindowedLayoutState`).
3. Blocks the user has already scrolled past keep their last measured height; blocks that were
   never rendered contribute an estimate (4 rows). The sum is the scroll range, so the scrollbar
   and vim mode's `G` / `End` still reach the newest output. When a fullscreen conversation has
   more than 200 session entries, `DeferredTranscriptHistory` materializes only the newest 200
   entries first behind an `↑ N earlier entries (scroll up to load)` indicator and prepends
   earlier 200-entry batches on demand as the viewport approaches the indicator, keeping the
   current anchor stable.
4. The window is rendered with 20 rows of overscan above and below (`WINDOW_OVERSCAN_LINES`), so a
   one-row scroll does not re-render the neighbouring block.
5. Rows are counted from the top and only blocks inside the window are measured, so appending output
   leaves the rows above it where they are. A jump renders the offset it was given.
6. The windowed child also reports the row offset and the total its own measurements settled on, and the
   layout paints and scrolls against those. A frame that measured part of the content therefore leaves the
   scroll range and the visible rows consistent with each other, instead of painting an offset the estimates
   produced.
7. A relative scroll (`ScrollView.scrollBy`: the wheel, the viewport's page keys, vim mode's
   `j`/`k` and `ctrl+u` / `ctrl+d`) carries its row delta into the child, which resolves it against
   the remembered anchor block after measuring the rows the move covers on both sides of the anchor
   (upward move + top overscan, downward move + viewport + bottom overscan). Measuring an estimated
   block renumbers every row below it, so resolving the delta against the row number would shift the
   rows under the reader after the height table resets; against the anchor the move is exactly the
   requested rows, including when batched repeats cross an estimated bound before the next frame.
   Absolute jumps (`scrollTo`) keep rendering the offset they were given.
8. A frame that is not a scroll keeps the rows under the reader. The window covers 20 overscan rows
   above the viewport, so measuring an estimated block up there renumbers every row below it; the frame
   therefore re-resolves its placement against the remembered anchor after its own measurements, and
   collects again until the settled row holds still. A repaint or a viewport-height change then leaves
   the view where it is, instead of sliding it by the height a measured block gained. A caller that asks
   for another offset (search, a prompt jump, vim's message jumps) keeps the offset it asked for.
9. Clipboard selection reads the selected rows. Search and prompt jumps (`ctrl+shift+up/down`) read
   the whole transcript on demand. An open search refreshes its snapshot on a content redraw,
   including edits that preserve the line count. Both `materialize` (search, prompt jumps, full
   render) and `matchingBlocks` (vim user-message jumps) materialize any remaining deferred entries
   first, and switching to regular mode does the same. Scrolling, dragging a selection and moving
   the search cursor reuse the snapshot. Vim's user-message jumps
   read the matched blocks and their exact rows through `matchingBlocks`, since the preview panel
   lists every match; one jump measures the whole document once, and both prompt jumps and vim's
   user-message jumps sync the measured height onto the scroll view before calling `scrollTo` so
   targets past the old estimate are not clamped.
10. A surface swap keeps the row the reader was on. Each tab remembers the block at its viewport top,
   and the incoming tab resolves its own anchor on the next frame instead of reusing the outgoing
   offset; a tab that was at its newest output, or whose transcript was rebuilt while parked, opens
   at the end. See [Agent Tabs](tabs.md).

## What stays the same

- Regular mode is untouched: `documentContainer` is mounted directly and renders the whole
  document.
- The final document printed when leaving fullscreen is the whole transcript followed by the dock.
- Message components keep their own caches (Markdown, Text, Box). The container adds no
  cross-frame line cache: it re-renders the window each pass, with a short-lived per-pass cache so
  one pass does not render a block twice.
- Mouse events still reach the block under the pointer: rows are in content coordinates, and the
  container maps them back to a block before dispatching. The same mapping is readable without
  dispatching (`componentPathAtRow`), so a host can ask what a content row is made of and where in each
  component it sits; the mouse selection uses it to tell a row inside a pointer-cued card from a plain
  one.
- A conversation that fits the viewport window is measured in full, so a short conversation reports
  exact heights.

## Limits

- Estimated rows are only replaced by real measurements once a block enters the window, so the total
  height of a long conversation converges as it is scrolled through. Rows are counted from the top
  and the window is assembled from the nearest end, so following the end paints the newest rows on
  the first frame, whatever the estimate says about the blocks above.
- A frame mid-history costs the window plus the distance to the nearest end of the conversation, the
  same shape as the walk the original renderer uses; frames at the end and at the top are flat in the
  conversation's length.
- A windowed transcript is not the same object as the mounted `documentContainer`; code that adds
  or removes messages keeps using `chatContainer`, which both trees read.
