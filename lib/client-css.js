/**
 * dsh-simple-chat-edit — client stylesheet (injected <style>).
 *
 * Split out of lib/client.js (published per-file byte limit). STYLE_ID/CSS were
 * module-private in lib/client.js and stay private there (imported, not
 * re-exported); only the file they live in changed.
 */
// ---------------------------------------------------------------------------
// Styles (plain injected <style>; removed with the plugin)
// ---------------------------------------------------------------------------
export const STYLE_ID = 'dsh-simple-chat-edit-css'
export const CSS = `
.dsh-rt-strip{display:inline-flex;align-items:center;gap:2px}
.dsh-rt-icon{width:28px;height:28px;color:var(--dsw-alias-label-tertiary);cursor:pointer;background:transparent;border:none;border-radius:28px;display:inline-flex;justify-content:center;align-items:center;padding:0;font-size:14px;line-height:1}
.dsh-rt-icon:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary)}
.dsh-rt-icon:disabled{opacity:.4;cursor:default}
.dsh-rt-icon:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:2px}
.dsh-rt-user-row{display:flex;flex-direction:column;align-items:flex-end;width:100%;gap:4px;margin-top:2px}
/* User message action row — **visually merged** with the official action row (temporary alignment plan: upstream provides no
   user-message-side actions slot). This node is the flow node right after the user message node; the official action row sits inside
   the **previous** flow node (the message node's last child, 28px row height, right-aligned) ⇒ here we only touch this node:
   · Vertical alignment = at runtime zero out this row's placeholder (margin-top:-28px, its own height), then measure only the top
     difference between the official row and this row, written as translateY on the root node (no guessing of official row height/spacing);
   · Horizontal order = at runtime shift the official row right to make way (client.js writes margin-right on the [data-clock] row =
     this row's width + 8px) ⇒ visual [timestamp][copy][resend][delete], this row hugs the container's right edge;
   · If the official row can't be measured ⇒ degrade to natural document flow (one row right below the official row, right-aligned),
     no transform, no official style changes;
   · Root box pointer-events:none (after this row moves up it covers the message bottom-edge area; don't block the official buttons' hover/click),
     the action area itself restores pointer-events:auto.
   If upstream provides a user-message-side actions slot, switch to the official slot and delete this block. */
.dsh-rt-user-row-inline{position:relative;z-index:1;display:flex;width:max-content;margin-left:auto;height:28px;align-items:center;gap:8px;padding:0;pointer-events:none}
.dsh-rt-user-row-inline .dsh-rt-user-actions{display:inline-flex;align-items:center;gap:8px;pointer-events:auto}
.dsh-rt-user-actions{display:inline-flex;gap:6px}
.dsh-rt-chip{color:var(--dsw-alias-label-tertiary);cursor:pointer;background:var(--dsw-alias-interactive-bg-hover);border:none;border-radius:12px;padding:2px 10px;font-size:12px;line-height:20px}
.dsh-rt-chip:hover:not(:disabled){color:var(--dsw-alias-label-secondary);background:var(--dsw-alias-interactive-bg-hover-solid)}
.dsh-rt-chip:disabled{opacity:.5;cursor:default}
.dsh-rt-chip:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:2px}
/* User message action row buttons: align with the official native action buttons — inherit font/font-size; height/border-radius/hover
   use official tokens; transparent and minimal by default, background appears only on hover. Only overrides this row's buttons (doesn't affect other chip uses). */
/* ---- dsh-simple-chat-edit: pencil + version ring (message-edit-plugin style) ---- */
/* Pencil icon button: reuse the official icon-button look (.dsh-rt-icon); separate class for easy targeting. */
.dsh-rt-pencil{flex:none}
/* Version ring: ‹ i/m › — same structure as the reference plugin's .mtx-ring (tabular-nums, 22px arrow buttons). */
.dsh-rt-ring{flex:none;display:inline-flex;align-items:center;gap:2px}
.dsh-rt-ring-btn{width:22px;height:22px;color:var(--dsw-alias-label-tertiary);cursor:pointer;background:transparent;border:none;border-radius:22px;display:inline-flex;justify-content:center;align-items:center;padding:0;font-size:13px;line-height:1}
.dsh-rt-ring-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary)}
.dsh-rt-ring-btn:disabled{opacity:.35;cursor:default}
.dsh-rt-ring-btn:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:2px}
.dsh-rt-ring-count{color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:20px;font-variant-numeric:tabular-nums;min-width:34px;text-align:center;user-select:none}
/* Historical version read-only preview: when the ring switches to an old version, show that version's text below this row. */
/* Edit box: visually match the original bubble (data-message-bubble) — typography, padding, border, radius and background
   are measured once per real bubble via measureBubbleSurface() when the pencil is clicked, while width expands to the full
   available user-bubble column width and height wraps the auto-growing/resizable textarea plus the Cancel/Send row.
   Below is the static base (and fallback when the bubble can't be measured: width axis uses the same formula as .userStack;
   background mixes 12% body text color into the bubble color ⇒ the editing state is visibly distinct from a normal bubble). */
.dsh-rt-editor{display:flex;flex-direction:column;gap:10px;width:100%;min-width:208px;box-sizing:border-box;max-width:min(calc(var(--dsh-chat-content-width,748px)*.702),82%);border:none;border-radius:var(--dsw-radius-xl);background:color-mix(in srgb, var(--dsw-specific-bubble,#303034) 88%, var(--dsw-alias-label-primary,#e6e6e6));padding:10px 16px;font-size:var(--dsh-content-font-size,14px);line-height:calc(22px + var(--dsh-content-font-delta,0px));overflow-anchor:none}
.dsh-rt-textarea{resize:vertical;width:100%;min-width:0;min-height:calc(4 * (22px + var(--dsh-content-font-delta,0px)));box-sizing:border-box;color:var(--dsw-alias-label-primary);background:transparent;border:none;border-radius:0;outline:none;padding:0;font:inherit;overflow-y:auto;overflow-x:hidden}
.dsh-rt-textarea:focus{box-shadow:none}
.dsh-rt-editor-buttons{display:flex;justify-content:flex-end;align-items:center;gap:8px}
.dsh-rt-editor-send,.dsh-rt-editor-cancel{height:32px;box-sizing:border-box;cursor:pointer;border-radius:999px;padding:0 18px;font:inherit;font-size:13px;line-height:30px}
.dsh-rt-editor-send{color:#fff;background:var(--dsw-alias-button-info-fill);border:1px solid transparent}
.dsh-rt-editor-send:hover:not(:disabled){background:var(--dsw-alias-button-info-hover)}
.dsh-rt-editor-send:disabled{opacity:.4;cursor:default}
.dsh-rt-editor-cancel{color:var(--dsw-alias-label-secondary);background:transparent;border:1px solid var(--dsw-alias-border-l2)}
.dsh-rt-editor-cancel:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}
.dsh-rt-editor-cancel:disabled{opacity:.4;cursor:default}
.dsh-rt-editor-send:focus-visible,.dsh-rt-editor-cancel:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:2px}
.dsh-rt-error{display:flex;flex-direction:column;align-items:flex-end;gap:6px;color:var(--dsw-alias-state-error-primary);font-size:12px;line-height:18px;max-width:min(525px,82%)}
.dsh-rt-error-text{text-align:right}
/* Fallback action (text-only change / keep the follow-ups): only appears when reopening is rejected by the guard; **not side-by-side with the primary button**. */
.dsh-rt-error-fallback{display:flex;flex-direction:column;align-items:flex-end;gap:4px;padding:6px 10px;border:1px solid var(--dsw-alias-border-l2);border-radius:10px;background:var(--dsw-alias-bg-elevated)}
.dsh-rt-error-why{color:var(--dsw-alias-label-tertiary);text-align:right}
.dsh-rt-fallback-send{align-self:flex-end}
.dsh-rt-pause-note{color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:18px;max-width:min(525px,82%)}
/* Refill degradation hint (image/text couldn't be refilled): shown alongside the pause hint; neither covers the other. */
.dsh-rt-restore-tools{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:2px 0 6px}
.dsh-rt-search{flex:1 1 180px;min-width:140px;box-sizing:border-box;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-layer-2);border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-sm);font:inherit;padding:2px 8px}
/* Dropdown: --dsw-alias-bg-elevated is **not defined** in the host (the background computes to transparent),
   and the native option popup isn't controlled by the page palette — under the dark theme it becomes light text on light background. Here we use tokens
   that really exist in the host to explicitly give the control and options their foreground/background. */
.dsh-rt-filter{color:var(--dsw-alias-label-primary);background-color:var(--dsw-alias-bg-layer-2);border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-sm);font:inherit;font-size:12px;padding:2px 4px}
.dsh-rt-filter option{color:var(--dsw-alias-label-primary);background-color:var(--dsw-alias-bg-layer-2)}
/* Row-start checkbox: always visible (no longer hover-only), takes the spot of the old "width handle";
   the outer container fills the row height, centered horizontally/vertically. */
.dsh-rt-row-select{flex:none;display:flex;align-items:center;justify-content:center;width:18px;align-self:stretch}
.dsh-rt-select-box{width:16px;height:16px;margin:0;cursor:pointer;accent-color:var(--dsw-alias-state-business-primary)}
.dsh-rt-turn-group{position:absolute;left:0;right:0;height:28px;display:flex;align-items:center;gap:8px;padding:0 4px}
.dsh-rt-turn-head{cursor:pointer;color:var(--dsw-alias-label-secondary);background:transparent;border:none;font:inherit;font-size:12px;padding:2px 6px;border-radius:var(--dsw-radius-sm)}
.dsh-rt-turn-head:hover{background:var(--dsw-alias-interactive-bg-hover)}
.dsh-rt-branch-1{box-shadow:inset 2px 0 0 var(--dsw-alias-label-secondary)}
.dsh-rt-branch-2{box-shadow:inset 2px 0 0 var(--dsw-alias-state-warning-primary)}
.dsh-rt-options{display:flex;flex-direction:column;gap:8px;padding:2px 0}
.dsh-rt-options-title{color:var(--dsw-alias-label-secondary);font-size:13px;font-weight:600;line-height:20px}
.dsh-rt-option{display:flex;align-items:center;gap:8px;color:var(--dsw-alias-label-secondary);font-size:13px;line-height:20px;cursor:pointer}
.dsh-rt-option-text{display:flex;flex-direction:column;gap:1px;min-width:0}
.dsh-rt-option-label{color:var(--dsw-alias-label-primary);font-size:13px;line-height:20px}
.dsh-rt-option-desc{color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:17px}
.dsh-rt-option input{accent-color:var(--dsw-alias-state-business-primary)}
/* ---- P1 timeline (conversation view tab) ---- */

.dsh-rt-view{box-sizing:border-box;display:flex;flex-direction:column;gap:6px;flex:1 1 0%;min-height:0;overflow:hidden;padding:12px 16px 0}
.dsh-rt-timeline-head{display:flex;align-items:center;gap:8px;flex:none}
/* "Clean" block in the page-head tool area: button + in-place result/failure (long text truncated; hover for the full text). */
.dsh-rt-title-clean{display:inline-flex;align-items:center;gap:6px;min-width:0}
.dsh-rt-title-clean-result{font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:260px}
.dsh-rt-title-clean-error{display:block;font-size:11px;line-height:16px;max-width:260px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dsh-rt-timeline-title{color:var(--dsw-alias-label-primary);font-size:13px;font-weight:600;line-height:20px;flex:1}
.dsh-rt-view-intro{color:var(--dsw-alias-label-secondary);font-size:12px;line-height:18px;flex:none;padding:2px 0 4px}
/* Page head: what this is (with count) + order hint */
.dsh-rt-intro-order{color:var(--dsw-alias-label-tertiary);margin-left:6px}
/* Caliber prefix on the second row */
.dsh-rt-what-label{flex:none;color:var(--dsw-alias-label-caption);font-size:11px;line-height:16px}
/* Row-end "›": this tier can be opened */
/* Level-by-level guide lines: the text still carries "│ " (readable even when copied as plain text); on screen it's a thin
   color bar in that level's color — the indent doesn't rely on measuring pixels; the bar itself says "who is under whom". */
/* Collapse hint bar floating inside the expanded layer: sticky + height 0 ⇒ visually pinned to the top of the list viewport, but takes no content height
   (the virtualized prefix sums are decided solely by the row model; any in-flow element would misalign offsets from rendering). */
.dsh-rt-collapse-hint{position:sticky;top:6px;height:0;display:flex;justify-content:center;align-items:flex-start;z-index:3;pointer-events:none}
.dsh-rt-collapse-hint-btn{pointer-events:auto;box-shadow:0 2px 8px var(--dsw-alias-bg-mask,rgba(0,0,0,.18));background:var(--dsw-alias-bg-elevated,var(--dsw-alias-bg-base));border:1px solid var(--dsw-alias-border-l2)}
.dsh-rt-what-none{color:var(--dsw-alias-label-secondary);font-style:normal}
.dsh-rt-what-jump{background:none;border:0;padding:0;margin:0;font:inherit;color:var(--dsw-alias-state-info-primary);cursor:pointer;text-align:left;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:100%}
.dsh-rt-what-jump:hover{text-decoration:underline}
.dsh-rt-line-sep{flex:none;color:var(--dsw-alias-label-caption);font-size:11px;line-height:16px}
.dsh-rt-version-round{flex:none;color:var(--dsw-alias-label-secondary);font-size:11px;line-height:16px}
.dsh-rt-row-open{flex:none;background:transparent;border:none;padding:0 2px;margin-top:1px;cursor:pointer;color:var(--dsw-alias-label-tertiary);font-size:14px;line-height:16px}
.dsh-rt-row-open:hover{color:var(--dsw-alias-label-primary)}
/* Panel-level error boundary: what's broken is this block (not the whole page) */
.dsh-rt-view-error{gap:6px;padding:12px}
.dsh-rt-error-title{color:var(--dsw-alias-state-error-primary);font-size:13px;font-weight:600;line-height:20px}
.dsh-rt-error-detail{margin:0;color:var(--dsw-alias-label-tertiary);font-family:var(--dsw-font-mono);font-size:11px;line-height:16px;white-space:pre-wrap;word-break:break-all}
.dsh-rt-error-retry{align-self:flex-start}
/* Filtered host-side replacements: one muted line, never a timeline row. */
.dsh-rt-host-note{color:var(--dsw-alias-label-tertiary);font-size:11px;line-height:16px;flex:none;padding:2px 0}
.dsh-rt-timeline-git{display:flex;align-items:center;gap:6px;flex:none;border:1px dashed var(--dsw-alias-border-l2);border-radius:8px;padding:4px 8px}
.dsh-rt-doctor{border-color:var(--dsw-alias-state-warning-primary);background:var(--dsw-alias-state-warn-tertiary)}
.dsh-rt-doctor .dsh-rt-timeline-git-text{color:var(--dsw-alias-state-warning-primary)}
.dsh-rt-timeline-git-text{color:var(--dsw-alias-label-caption);font-size:11px;line-height:16px}
.dsh-rt-timeline-list{overflow-y:auto;flex:1;min-height:0;position:relative;--dsh-scrollbar-thumb:var(--dsw-alias-scrollbar-bg-l2)}
.dsh-rt-timeline-empty{color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:18px;padding:12px 4px;text-align:center}
.dsh-rt-version{position:absolute;left:0;right:0;height:60px;box-sizing:border-box;display:flex;align-items:flex-start;gap:8px;border:1px solid transparent;border-radius:10px;padding:6px 8px;overflow:hidden}
.dsh-rt-version:hover{background:var(--dsw-alias-interactive-bg-hover);border-color:var(--dsw-alias-border-l2)}
.dsh-rt-version-body{flex:1;min-width:0;display:flex;flex-direction:column;gap:2px}
.dsh-rt-version-line{display:flex;align-items:center;gap:8px;min-width:0;white-space:nowrap}
.dsh-rt-version-kind-label{color:var(--dsw-alias-label-primary);font-size:12px;font-weight:600;line-height:16px}
.dsh-rt-version-time,.dsh-rt-version-msgs{color:var(--dsw-alias-label-tertiary);font-size:11px;line-height:16px}
/* Compact row-start count (the impact line from the original body has been merged in here; the same info doesn't take two rows) */
.dsh-rt-version-count{flex:none;color:var(--dsw-alias-state-warning-primary);font-size:11px;line-height:16px}
.dsh-rt-version-files{color:var(--dsw-alias-label-caption);font-size:11px;line-height:16px;overflow:hidden;text-overflow:ellipsis}
/* ---- boundary digest (what): verbatim quotes vs optional AI summary ---- */
.dsh-rt-what-quote{display:flex;align-items:baseline;gap:6px;min-width:0;font-size:11px;line-height:16px;white-space:nowrap;overflow:hidden;overflow-wrap:anywhere}
/* Expanded state: the quote wraps as a whole paragraph (the collapsed nowrap + ellipsis would also cut lines within 120 characters,
   and character-level truncation is invisible — field feedback: "opened it and still can't see the omitted second half"). */
.dsh-rt-version-open .dsh-rt-what-quote{white-space:normal;overflow:visible;text-overflow:clip}
.dsh-rt-version-open .dsh-rt-what-text{white-space:normal;overflow:visible;text-overflow:clip}
.dsh-rt-what-role{flex:none;color:var(--dsw-alias-label-caption);font-size:11px}
.dsh-rt-what-text{min-width:0;overflow:hidden;text-overflow:ellipsis;font-family:var(--dsw-font-mono)}
.dsh-rt-what-more{flex:none;color:var(--dsw-alias-label-tertiary);font-size:11px;line-height:16px}
/* NEW path = emphasized accent (proposal green) */
.dsh-rt-what-new{border-left:2px solid var(--dsw-alias-state-success-primary);padding-left:6px;background:var(--dsw-alias-state-success-bg);border-radius:0 6px 6px 0;color:var(--dsw-alias-state-success-primary)}
.dsh-rt-what-new .dsh-rt-what-text{color:var(--dsw-alias-state-success-primary);text-decoration:none}
.dsh-rt-what-new-tag{flex:none;font-size:10px;line-height:16px;color:var(--dsw-alias-state-success-primary);font-weight:600}
/* OLD path = muted grey + explicitly void (struck-through quote) */
.dsh-rt-what-old{border-left:2px solid var(--dsw-alias-border-l2);padding-left:6px;color:var(--dsw-alias-label-tertiary);opacity:.72}
.dsh-rt-what-old .dsh-rt-what-text{color:var(--dsw-alias-label-tertiary);text-decoration:line-through}
/* ---- Expanded-state full text (boundaryFull): no more truncation; overflow scrolls inside the box ---- */
.dsh-rt-full-box{overflow-y:auto;border:1px solid var(--dsw-alias-border-l2);border-radius:6px;padding:4px 8px;margin-top:2px;min-width:0;font-size:11px;box-sizing:border-box;--dsh-scrollbar-thumb:var(--dsw-alias-scrollbar-bg-l2)}
.dsh-rt-full-label{color:var(--dsw-alias-label-caption);font-size:10px;line-height:16px}
.dsh-rt-full-entry{line-height:18px;color:var(--dsw-alias-label-secondary)}
.dsh-rt-full-role{opacity:.6;margin-right:6px;font-size:10px}
.dsh-rt-full-text{white-space:pre-wrap;word-break:break-word;font-family:var(--dsw-font-mono)}
.dsh-rt-full-loading{color:var(--dsw-alias-label-caption);font-size:11px;padding:4px 0;font-style:italic}
.dsh-rt-full-note{color:var(--dsw-alias-label-tertiary);font-size:10px;line-height:16px;margin-top:2px}
/* AI summary = its own element, italic + faint background, never mixed with a quote */
.dsh-rt-what-summary{display:flex;align-items:baseline;gap:6px;min-width:0;font-size:11px;line-height:16px;font-style:italic;color:var(--dsw-alias-label-secondary);background:var(--dsw-alias-fill-l2);border-radius:6px;padding:0 6px;white-space:nowrap;overflow:hidden}
.dsh-rt-what-summary-tag{flex:none;font-size:10px;line-height:16px;font-weight:600;font-style:normal;color:var(--dsw-alias-label-caption)}
.dsh-rt-what-summary-text{min-width:0;overflow:hidden;text-overflow:ellipsis}
/* ---- outline nesting: level colours (host alias tokens → both themes) ---- */
.dsh-rt-level-1{border-left:3px solid var(--dsw-alias-label-secondary)}
.dsh-rt-level-2{border-left:3px solid var(--dsw-alias-state-warning-primary)}
.dsh-rt-level-3{border-left:3px solid var(--dsw-alias-state-info-primary)}
.dsh-rt-current{border-left:3px solid var(--dsw-alias-state-success-primary)}
.dsh-rt-level-1 .dsh-rt-version-kind-label{color:var(--dsw-alias-label-secondary)}
.dsh-rt-level-2 .dsh-rt-version-kind-label{color:var(--dsw-alias-state-warning-primary)}
.dsh-rt-level-3 .dsh-rt-version-kind-label{color:var(--dsw-alias-state-info-primary)}
.dsh-rt-current .dsh-rt-version-kind-label{color:var(--dsw-alias-state-success-primary)}
.dsh-rt-tree-toggle{position:absolute;left:0;right:0;height:60px;box-sizing:border-box;display:flex;align-items:center;border:1px solid transparent;border-radius:10px;overflow:hidden}
.dsh-rt-tree-btn{color:var(--dsw-alias-label-tertiary);font-size:11px}
/* ---- plain-text row: a boundary with no digest content (quiet rows never
       land in the timeline, so no absolute-positioned quiet row exists) ---- */
.dsh-rt-fallback{position:absolute;left:0;right:0;height:60px;box-sizing:border-box;display:flex;align-items:center;gap:8px;border:1px solid transparent;border-radius:10px;padding:6px 8px;overflow:hidden}
.dsh-rt-plain-text{min-width:0;color:var(--dsw-alias-label-secondary);font-size:11px;line-height:16px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
/* ---- R20/R24: bottom COLLAPSED block of quiet/simple changes ---- */
.dsh-rt-quiet-block{display:flex;flex-direction:column;gap:2px;flex:none;border-top:1px solid var(--dsw-alias-border-l2);padding-top:6px;margin-top:6px;max-height:132px;overflow:hidden}
.dsh-rt-quiet-head{display:flex;align-items:center;background:transparent;border:none;padding:0;cursor:pointer;font:inherit;color:var(--dsw-alias-label-tertiary);font-size:11px;line-height:16px;text-align:left;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dsh-rt-quiet-head:hover{color:var(--dsw-alias-label-secondary)}
.dsh-rt-quiet-list{display:flex;flex-direction:column;gap:1px;overflow-y:auto;min-height:0}
.dsh-rt-quiet-row{display:flex;align-items:center;gap:6px;min-width:0}
.dsh-rt-quiet-row .dsh-rt-plain-text{color:var(--dsw-alias-label-tertiary)}
.dsh-rt-quiet-run{display:flex;flex-direction:column;gap:1px;min-width:0}
.dsh-rt-quiet-run-head{display:flex;align-items:center;gap:6px;min-width:0}
.dsh-rt-quiet-run-head .dsh-rt-plain-text{color:var(--dsw-alias-label-tertiary)}
.dsh-rt-quiet-run-list{display:flex;flex-direction:column;gap:1px;padding-left:14px;min-height:0}
.dsh-rt-quiet-btn{flex:none}
.dsh-rt-plain{overflow:hidden}
.dsh-rt-plain-note{color:var(--dsw-alias-label-tertiary);font-size:11px;line-height:16px;flex:none}
.dsh-rt-version-text{color:var(--dsw-alias-label-secondary);font-size:11px;line-height:15px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dsh-rt-version-actions{flex:none;display:inline-flex;gap:4px;opacity:0;transition:opacity .1s}
.dsh-rt-version:hover .dsh-rt-version-actions{opacity:1}
.dsh-rt-chip-danger{color:var(--dsw-alias-state-error-primary)}
.dsh-rt-chip-danger:hover{color:var(--dsw-alias-state-error-primary)}
.dsh-rt-modal-card{display:flex;flex-direction:column;gap:8px;box-sizing:border-box;border-radius:14px;border:1px solid var(--dsw-alias-border-l2,#555);background:var(--dsw-alias-bg-base,#151517);padding:14px 16px;width:min(520px,calc(100vw - 32px));max-height:min(80vh,640px);box-shadow:0 12px 44px rgba(0,0,0,.5);color:var(--dsw-alias-label-primary,#eee);font-size:13px;line-height:20px}
.dsh-rt-modal-title{display:flex;align-items:center;gap:8px;color:var(--dsw-alias-label-primary);font-size:13px;font-weight:600;line-height:20px}
.dsh-rt-modal-sub{color:var(--dsw-alias-label-tertiary);font-size:11px;font-weight:400}
.dsh-rt-modal-body{display:flex;flex-direction:column;gap:6px;overflow-y:auto;min-height:0}
.dsh-rt-modal-line{color:var(--dsw-alias-label-secondary);font-size:12px;line-height:18px}
.dsh-rt-modal-files{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:2px;max-height:160px;overflow-y:auto}
.dsh-rt-modal-files li{display:flex;gap:8px;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary)}
.dsh-rt-art-restore{color:var(--dsw-alias-state-success-primary);flex:none}
.dsh-rt-art-delete{color:var(--dsw-alias-state-error-primary);flex:none}
.dsh-rt-art-skip{color:var(--dsw-alias-label-caption);flex:none}
.dsh-rt-art-path{font-family:var(--dsw-font-mono);min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dsh-rt-modal-scope{display:flex;flex-direction:column;gap:4px}
.dsh-rt-modal-buttons{display:flex;justify-content:flex-end;gap:8px;flex:none}
.dsh-rt-confirm{background:var(--dsw-alias-state-error-primary)}
.dsh-rt-fork-badge-code{font-family:var(--dsw-font-mono);font-size:12px;font-weight:600;line-height:16px;color:var(--dsw-alias-state-info-primary);flex:none}
/* Close guard: running banner / A-detail modal / pass-through hint (independent of the session view) */
.dsh-rt-file-mark{flex:none;margin-left:6px;padding:0 6px;border-radius:999px;border:1px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-state-info-primary);font-size:11px;line-height:16px}
.dsh-rt-ck-more{display:flex;justify-content:center;padding:6px 0}
.dsh-rt-modal-risk{color:var(--dsw-alias-state-warning-primary)}
.dsh-rt-pending{flex:none;margin-left:6px;padding:0 6px;border-radius:999px;border:1px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-state-warning-primary);font-size:11px;line-height:16px}
/* ---------------------------------------------------------------------------
 * Delete confirmation + assistant-reply editing.
 * The dialog is mounted on the frame-wide shell.overlay slot, never inside the
 * hover-revealed action row (that row fades its subtree with opacity, which
 * would also fade a fixed-position descendant).
 * ------------------------------------------------------------------------- */
.dsh-rt-dialog-scrim{position:fixed;inset:0;z-index:2147483000;background:rgba(0,0,0,.45);display:flex;align-items:center;justify-content:center;padding:16px;pointer-events:auto}
.dsh-rt-dialog{background:var(--dsw-alias-bg-elevated,#202020);border:1px solid var(--dsw-alias-border-l2,#555);border-radius:14px;max-width:min(480px,calc(100vw - 32px));padding:16px 18px;font-size:13px;line-height:20px;color:var(--dsw-alias-label-primary,#eee);box-shadow:0 12px 44px rgba(0,0,0,.5);display:flex;flex-direction:column;gap:10px}
.dsh-rt-dialog-title{font-weight:700;font-size:14px}
.dsh-rt-dialog-body{color:var(--dsw-alias-label-secondary,#bbb)}
.dsh-rt-dialog-hint{color:var(--dsw-alias-label-tertiary,#999);font-size:11px;line-height:16px}
.dsh-rt-dialog-actions{display:flex;flex-wrap:wrap;justify-content:flex-end;gap:8px}
.dsh-rt-dialog-btn{height:32px;box-sizing:border-box;cursor:pointer;border-radius:999px;padding:0 16px;font:inherit;font-size:13px;line-height:30px;border:1px solid var(--dsw-alias-border-l2,#555);background:transparent;color:var(--dsw-alias-label-secondary,#bbb)}
.dsh-rt-dialog-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(255,255,255,.08))}
.dsh-rt-dialog-btn:disabled{opacity:.4;cursor:default}
.dsh-rt-dialog-btn:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:2px}
.dsh-rt-dialog-btn-danger{border-color:var(--dsw-alias-state-warning-primary,#c66);color:var(--dsw-alias-state-warning-primary,#c66)}
.dsh-rt-dialog-btn-danger:hover:not(:disabled){background:rgba(204,102,102,.12)}
.dsh-rt-dialog-btn-primary{border-color:transparent;background:var(--dsw-alias-button-info-fill);color:#fff}
.dsh-rt-dialog-btn-primary:hover:not(:disabled){background:var(--dsw-alias-button-info-hover,var(--dsw-alias-button-info-fill))}
/* Assistant-reply editor: one row per element, each with a keep checkbox. */
.dsh-rt-reply-editor{width:min(720px,92%);box-sizing:border-box;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-elevated);border-radius:14px;padding:12px 14px;display:flex;flex-direction:column;gap:10px;margin-left:auto}
.dsh-rt-reply-editor-head{display:flex;align-items:center;justify-content:space-between;gap:10px}
.dsh-rt-reply-editor-title{font-weight:600;font-size:13px;color:var(--dsw-alias-label-primary)}
.dsh-rt-reply-toggle{flex:none;height:24px;box-sizing:border-box;cursor:pointer;border-radius:999px;padding:0 10px;font:inherit;font-size:11px;line-height:22px;border:1px solid var(--dsw-alias-border-l2);background:transparent;color:var(--dsw-alias-label-secondary)}
.dsh-rt-reply-toggle:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(255,255,255,.08))}
.dsh-rt-reply-toggle:disabled{opacity:.4;cursor:default}
.dsh-rt-reply-editor-body{color:var(--dsw-alias-label-tertiary);font-size:11px;line-height:16px}
.dsh-rt-reply-blocks{display:flex;flex-direction:column;max-height:min(420px,60vh);overflow-y:auto}
.dsh-rt-reply-element{display:flex;flex-direction:column;gap:6px;margin-top:18px}
.dsh-rt-reply-element:first-child{margin-top:6px}
.dsh-rt-reply-element-head{display:flex;align-items:center;gap:8px;min-height:18px}
.dsh-rt-reply-element-label{flex:none;font-weight:600;color:var(--dsw-alias-label-secondary);font-size:12px;line-height:18px}
.dsh-rt-reply-leader{flex:1;height:1px;border-bottom:1px dotted var(--dsw-alias-border-l2);opacity:.7}
.dsh-rt-reply-check{flex:none;margin:0;width:14px;height:14px;accent-color:var(--dsw-alias-state-business-primary);cursor:pointer}
.dsh-rt-reply-textarea{resize:vertical;width:100%;box-sizing:border-box;color:var(--dsw-alias-label-primary);background:transparent;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;outline:none;padding:6px 8px;font:inherit;font-size:13px;line-height:20px;min-height:80px}
.dsh-rt-reply-textarea:focus{border-color:var(--dsw-alias-state-business-primary)}
.dsh-rt-reply-textarea[data-keep='0']{opacity:.45}
.dsh-rt-reply-preview{margin:0;padding:6px 8px;border:1px dashed var(--dsw-alias-border-l2);border-radius:8px;color:var(--dsw-alias-label-tertiary);font-size:11px;line-height:16px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dsh-rt-reply-preview[data-keep='0']{opacity:.45;text-decoration:line-through}
.dsh-rt-reply-thumb{max-width:100%;max-height:120px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;object-fit:contain}
.dsh-rt-reply-editor-actions{display:flex;justify-content:flex-end;align-items:center;gap:8px}
.dsh-rt-edited-reply{display:flex;flex-direction:column;gap:6px;padding:2px 0}
.dsh-rt-modal-card-wide{width:min(760px,calc(100vw - 32px));max-height:min(84vh,720px);min-height:min(440px,80vh)}
.dsh-rt-modal-head{display:flex;align-items:center;gap:8px;flex:none}
.dsh-rt-modal-head .dsh-rt-modal-title{flex:1}
.dsh-rt-modal-close{flex:none}
.dsh-rt-audit-body{display:flex;flex-direction:column;gap:12px;overflow-y:auto;min-height:0;flex:1 1 auto}
.dsh-rt-audit-stats{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:6px}
.dsh-rt-stat{border:1px solid var(--dsw-alias-border-l2);border-radius:10px;padding:6px 8px;background:var(--dsw-alias-bg-elevated);display:flex;flex-direction:column;gap:1px;min-width:0}
.dsh-rt-stat-value{font-size:15px;font-weight:600;color:var(--dsw-alias-label-primary);font-variant-numeric:tabular-nums}
.dsh-rt-stat-label{font-size:11px;color:var(--dsw-alias-label-tertiary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dsh-rt-audit-stats>.dsh-rt-stat:nth-child(4n+3):last-child{grid-column:span 2}
.dsh-rt-audit-section{display:flex;flex-direction:column;gap:6px;border-top:1px solid var(--dsw-alias-border-l2);padding-top:10px}
.dsh-rt-audit-section-title{font-size:12px;font-weight:600;color:var(--dsw-alias-label-secondary)}
.dsh-rt-command-row{display:flex;align-items:baseline;gap:8px;font-size:12px;line-height:18px}
.dsh-rt-command-text{font-family:var(--dsw-font-mono);color:var(--dsw-alias-label-primary);min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1}
.dsh-rt-command-count{color:var(--dsw-alias-label-tertiary);flex:none;font-variant-numeric:tabular-nums}
.dsh-rt-call-list{display:flex;flex-direction:column;gap:4px}
.dsh-rt-call{display:flex;flex-direction:column;gap:2px;border:1px solid var(--dsw-alias-border-l2);border-radius:10px;padding:6px 8px;min-width:0}
.dsh-rt-call-head{display:flex;align-items:baseline;gap:8px;font-size:12px;line-height:18px;min-width:0}
.dsh-rt-call-name{color:var(--dsw-alias-state-info-primary);flex:none}
.dsh-rt-call-command{font-family:var(--dsw-font-mono);color:var(--dsw-alias-label-primary);min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1}
.dsh-rt-call-size{color:var(--dsw-alias-label-tertiary);flex:none;font-variant-numeric:tabular-nums}
.dsh-rt-call-preview{font-family:var(--dsw-font-mono);font-size:11px;line-height:16px;color:var(--dsw-alias-label-secondary);white-space:pre-wrap;word-break:break-word;max-height:48px;overflow:hidden}
.dsh-rt-call-output{font-family:var(--dsw-font-mono);font-size:11px;line-height:16px;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-elevated);border-radius:8px;padding:6px 8px;max-height:220px;overflow:auto;white-space:pre-wrap;word-break:break-word}
.dsh-rt-call-toggle{align-self:flex-start}
.dsh-rt-audit-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.dsh-rt-min-size{width:88px}
.dsh-rt-audit-note{font-size:11px;color:var(--dsw-alias-label-tertiary)}
.dsh-rt-files-body{display:flex;gap:12px;min-height:0;flex:1 1 auto;overflow:hidden}
.dsh-rt-files-list{flex:0 0 230px;display:flex;flex-direction:column;gap:2px;overflow-y:auto;border-right:1px solid var(--dsw-alias-border-l2);padding-right:8px;min-height:0}
.dsh-rt-file-item{cursor:pointer;border:none;background:transparent;text-align:left;font:inherit;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary);padding:4px 6px;border-radius:8px;display:flex;flex-direction:column;gap:1px;min-width:0}
.dsh-rt-file-item:hover{background:var(--dsw-alias-interactive-bg-hover)}
.dsh-rt-file-item[data-active='1']{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.dsh-rt-file-path{font-family:var(--dsw-font-mono);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dsh-rt-file-meta{font-size:11px;color:var(--dsw-alias-label-tertiary)}
.dsh-rt-files-main{flex:1 1 auto;display:flex;flex-direction:column;gap:8px;min-width:0;min-height:0}
.dsh-rt-version-list{display:flex;flex-direction:column;gap:2px;max-height:200px;overflow-y:auto}
.dsh-rt-version-head,.dsh-rt-version-pick{display:grid;grid-template-columns:56px 56px minmax(0,1fr) auto;gap:8px;align-items:center;padding:2px 6px}
.dsh-rt-version-head{font-size:11px;color:var(--dsw-alias-label-tertiary);white-space:nowrap}
.dsh-rt-version-pick{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary);border-radius:8px}
.dsh-rt-version-pick:hover{background:var(--dsw-alias-interactive-bg-hover)}
.dsh-rt-version-radio{accent-color:var(--dsw-alias-state-business-primary);margin:0;flex:none}
.dsh-rt-version-label{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dsh-rt-version-meta{color:var(--dsw-alias-label-tertiary);font-size:11px;text-align:right}
.dsh-rt-diff{display:flex;flex-direction:column;font-family:var(--dsw-font-mono);font-size:11px;line-height:16px;border:1px solid var(--dsw-alias-border-l2);border-radius:10px;overflow:auto;max-height:320px;min-height:80px}
.dsh-rt-diff-line{display:flex;gap:8px;padding:0 8px;white-space:pre-wrap;word-break:break-word}
.dsh-rt-diff-line[data-op='add']{background:rgba(64,160,96,.16);color:var(--dsw-alias-state-success-primary)}
.dsh-rt-diff-line[data-op='del']{background:rgba(200,80,80,.16);color:var(--dsw-alias-state-error-primary)}
.dsh-rt-diff-sign{flex:none;width:10px;color:var(--dsw-alias-label-tertiary)}
.dsh-rt-diff-summary{display:flex;gap:10px;font-size:11px;color:var(--dsw-alias-label-tertiary)}
.dsh-rt-diff-add{color:var(--dsw-alias-state-success-primary)}
.dsh-rt-diff-del{color:var(--dsw-alias-state-error-primary)}
/* ---- Branch view (version ring): read-only banner + composer lock ----
   The banner renders from the frame-wide 'shell.overlay' slot (like the dialog
   scrim, which proves position:fixed works inside it) so the action row's
   opacity fade cannot hide it. pointer-events:auto is required because the
   overlay container may be pointer-events:none. */
.dsh-rt-branch-banner{position:fixed;top:10px;left:50%;transform:translateX(-50%);z-index:2147482999;display:flex;align-items:center;gap:10px;max-width:min(720px,calc(100vw - 32px));padding:7px 12px;border-radius:999px;border:1px solid var(--dsw-alias-border-l2,#555);background:var(--dsw-alias-bg-elevated,#202020);box-shadow:0 8px 28px rgba(0,0,0,.45);font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary,#bbb);pointer-events:auto}
.dsh-rt-branch-text{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dsh-rt-branch-back{flex:none;height:26px;box-sizing:border-box;cursor:pointer;border-radius:999px;padding:0 12px;font:inherit;font-size:12px;line-height:24px;border:1px solid var(--dsw-alias-border-l2,#555);background:transparent;color:var(--dsw-alias-label-secondary,#bbb)}
.dsh-rt-branch-back:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(255,255,255,.08))}
.dsh-rt-branch-back:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:2px}
/* Composer lock while a branch view is active: the host composer seat and the
   queue dock stop accepting clicks; BranchGuard blurs focus out of the seat so
   keyboard Enter cannot submit either. */
[data-dsh-rt-branch-readonly] [data-composer-seat],
[data-dsh-rt-branch-readonly] [data-queue-dock]{pointer-events:none;opacity:.55;filter:grayscale(.25)}
/* Hide the host chat composer while the Manage Edits view is active (issue: composer
   visible behind the Manage Edits tab is distracting; the view is for reviewing edits,
   not composing new messages). */
[data-dsh-rt-manage-edits] [data-composer-seat]{display:none}

/* ---- tree-branch structure view (TreeCanvas) --------------------------------
   Visual language of the reference Versions graph: dark dot-grid canvas, rounded
   node cards (icon square + bold title + 2-line clamped subtitle), curved bezier
   SVG edges (grey inactive, accent-blue 2px on the current path), current-path
   cards get a blue border + glow, deleted-operation cards dashed + faded,
   floating fit/reset tools top-right. All colors go through dsw alias tokens so
   BOTH light and dark themes resolve on their own. */
.dsh-rt-tree-switch{display:inline-flex;align-items:center;gap:2px;flex:none;padding:2px;border-radius:9px;border:1px solid color-mix(in srgb,var(--dsw-alias-label-tertiary,#888) 30%,transparent)}
.dsh-rt-tree-switch-btn{height:24px;padding:0 10px;border:0;border-radius:7px;background:transparent;font:inherit;font-size:12px;line-height:24px;color:var(--dsw-alias-label-tertiary);cursor:pointer}
.dsh-rt-tree-switch-btn:hover{color:var(--dsw-alias-label-primary);background:var(--dsw-alias-interactive-bg-hover,rgba(255,255,255,.08))}
.dsh-rt-tree-switch-btn:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:1px}
.dsh-rt-tree-switch-on{background:var(--dsw-alias-interactive-bg-hover,rgba(255,255,255,.08));color:var(--dsw-alias-label-primary);font-weight:600}
.dsh-rt-tree-canvas{position:relative;flex:1;min-height:0;overflow:hidden;cursor:grab;border-radius:12px;background-image:radial-gradient(color-mix(in srgb,var(--dsw-alias-label-tertiary,#888) 22%,transparent) 1px,transparent 1px);background-size:26px 26px;touch-action:none;user-select:none}
.dsh-rt-tree-canvas[data-panning]{cursor:grabbing}
.dsh-rt-tree-world{position:absolute;left:0;top:0;will-change:transform}
.dsh-rt-tree-edges{position:absolute;left:0;top:0;overflow:visible;pointer-events:none}
.dsh-rt-tree-edge{fill:none;stroke:color-mix(in srgb,var(--dsw-alias-label-tertiary,#888) 45%,transparent);stroke-width:1.5}
.dsh-rt-tree-edge[data-path]{stroke:var(--dsw-alias-accent-primary,#4b8dff);stroke-width:2}
.dsh-rt-tree-card{position:absolute;left:0;top:0;width:176px;box-sizing:border-box;display:flex;align-items:flex-start;gap:8px;padding:10px 12px;border-radius:13px;border:1px solid color-mix(in srgb,var(--dsw-alias-label-tertiary,#888) 30%,transparent);background:color-mix(in srgb,var(--dsw-alias-label-tertiary,#888) 10%,var(--dsw-alias-bg-base,Canvas));box-shadow:0 2px 10px rgba(0,0,0,.14);cursor:pointer;font:inherit;text-align:left;transition:box-shadow 180ms ease,border-color 180ms ease}
.dsh-rt-tree-card:hover{box-shadow:0 6px 22px rgba(0,0,0,.24);border-color:color-mix(in srgb,var(--dsw-alias-label-tertiary,#888) 55%,transparent)}
.dsh-rt-tree-card:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:2px}
.dsh-rt-tree-card[data-path]{border-color:var(--dsw-alias-accent-primary,#4b8dff);box-shadow:0 0 0 1px var(--dsw-alias-accent-primary,#4b8dff),0 6px 24px color-mix(in srgb,var(--dsw-alias-accent-primary,#4b8dff) 30%,transparent)}
.dsh-rt-tree-card[data-selected]{border-color:var(--dsw-alias-state-business-primary);box-shadow:0 0 0 1px var(--dsw-alias-state-business-primary)}
.dsh-rt-tree-card[data-deleted]{opacity:.55;border-style:dashed}
.dsh-rt-tree-icon{flex:none;width:24px;height:24px;display:flex;align-items:center;justify-content:center;border-radius:8px;font-size:12px;background:color-mix(in srgb,var(--dsw-alias-label-tertiary,#888) 18%,transparent);color:var(--dsw-alias-label-secondary,#bbb)}
.dsh-rt-tree-card[data-path] .dsh-rt-tree-icon{background:color-mix(in srgb,var(--dsw-alias-accent-primary,#4b8dff) 20%,transparent);color:var(--dsw-alias-accent-primary,#4b8dff)}
.dsh-rt-tree-main{min-width:0;flex:1}
.dsh-rt-tree-title{display:block;font-size:12.5px;font-weight:600;line-height:17px;color:var(--dsw-alias-label-primary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dsh-rt-tree-sub{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;margin-top:2px;font-size:11px;line-height:15px;color:var(--dsw-alias-label-tertiary)}
.dsh-rt-tree-tools{position:absolute;top:12px;right:14px;display:flex;gap:6px;z-index:4}
.dsh-rt-tree-tool{width:30px;height:30px;display:inline-flex;align-items:center;justify-content:center;border-radius:9px;border:1px solid color-mix(in srgb,var(--dsw-alias-label-tertiary,#888) 30%,transparent);background:var(--dsw-alias-bg-base,Canvas);color:var(--dsw-alias-label-secondary,#bbb);cursor:pointer;font:inherit;font-size:14px}
.dsh-rt-tree-tool:hover{color:var(--dsw-alias-label-primary);background:var(--dsw-alias-interactive-bg-hover,rgba(255,255,255,.08))}
.dsh-rt-tree-tool:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:2px}
.dsh-rt-tree-hint{position:absolute;left:14px;bottom:10px;z-index:4;font-size:11px;color:var(--dsw-alias-label-tertiary);pointer-events:none}
.dsh-rt-tree-empty{position:absolute;left:0;right:0;bottom:26px;z-index:4;text-align:center;color:var(--dsw-alias-label-tertiary);font-size:12.5px;pointer-events:none}
.dsh-rt-tree-detail{position:absolute;top:12px;right:12px;bottom:12px;z-index:5;display:flex;flex-direction:column;gap:8px;width:min(340px,62%);box-sizing:border-box;padding:12px;border-radius:13px;border:1px solid var(--dsw-alias-border-l2,#555);background:var(--dsw-alias-bg-elevated,#202020);box-shadow:0 10px 30px rgba(0,0,0,.25);overflow-y:auto;cursor:auto;user-select:text;-webkit-user-select:text}
.dsh-rt-tree-detail-head{display:flex;align-items:center;gap:8px;flex:none}
.dsh-rt-tree-detail-title{min-width:0;flex:1;font-size:13px;font-weight:600;color:var(--dsw-alias-label-primary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dsh-rt-tree-detail-time{flex:none;font-size:11px;color:var(--dsw-alias-label-tertiary)}
.dsh-rt-tree-detail-close{flex:none;width:24px;height:24px;display:inline-flex;align-items:center;justify-content:center;border:0;border-radius:7px;background:transparent;color:var(--dsw-alias-label-tertiary);cursor:pointer;font:inherit;font-size:14px}
.dsh-rt-tree-detail-close:hover{color:var(--dsw-alias-label-primary);background:var(--dsw-alias-interactive-bg-hover,rgba(255,255,255,.08))}
.dsh-rt-tree-detail-close:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:1px}
.dsh-rt-tree-detail-body{min-width:0;display:flex;flex-direction:column;gap:6px}
.dsh-rt-tree-detail-actions{display:flex;flex-wrap:wrap;gap:6px;flex:none;margin-top:auto;padding-top:8px;border-top:1px solid color-mix(in srgb,var(--dsw-alias-label-tertiary,#888) 22%,transparent)}
/* ---- Conversational node-detail thread (chat bubbles, A/B before/after) ---- */
.dsh-rt-thread-body{gap:8px}
.dsh-rt-thread-label{font-size:10px;font-weight:600;letter-spacing:.4px;text-transform:uppercase;color:var(--dsw-alias-label-tertiary)}
.dsh-rt-thread-label-after{color:var(--dsw-alias-state-success-primary)}
.dsh-rt-bubble{position:relative;max-width:94%;box-sizing:border-box;display:flex;flex-direction:column;gap:2px;padding:6px 10px;border-radius:12px}
.dsh-rt-bubble-before{align-self:flex-start;border-bottom-left-radius:4px;background:color-mix(in srgb,var(--dsw-alias-label-tertiary,#888) 13%,transparent);border:1px solid color-mix(in srgb,var(--dsw-alias-label-tertiary,#888) 22%,transparent);opacity:.9}
.dsh-rt-bubble-user{align-self:flex-end;border-bottom-right-radius:4px;background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#4a9eff) 15%,transparent);border:1px solid color-mix(in srgb,var(--dsw-alias-state-business-primary,#4a9eff) 30%,transparent)}
.dsh-rt-bubble-after{align-self:flex-start;border-bottom-left-radius:4px;background:color-mix(in srgb,var(--dsw-alias-state-success-primary,#3fb950) 12%,transparent);border:1px solid color-mix(in srgb,var(--dsw-alias-state-success-primary,#3fb950) 32%,transparent)}
.dsh-rt-bubble-after-none{align-self:flex-start;border-bottom-left-radius:4px;border:1px dashed color-mix(in srgb,var(--dsw-alias-label-tertiary,#888) 40%,transparent);background:transparent;opacity:.8}
.dsh-rt-bubble-after-none .dsh-rt-bubble-text{color:var(--dsw-alias-label-tertiary);font-style:italic}
.dsh-rt-bubble-tag{font-size:10px;font-weight:600;color:var(--dsw-alias-label-caption);opacity:.85}
.dsh-rt-bubble-text{font-size:12px;line-height:1.5;color:var(--dsw-alias-label-primary);white-space:pre-wrap;word-break:break-word}
.dsh-rt-thread-divider{display:flex;align-items:center;gap:8px;margin:2px 0}
.dsh-rt-thread-divider-line{flex:1;height:1px;background:color-mix(in srgb,var(--dsw-alias-label-tertiary,#888) 30%,transparent)}
.dsh-rt-thread-divider-tag{flex:none;font-size:10px;font-weight:600;letter-spacing:.3px;color:var(--dsw-alias-state-success-primary)}
`
